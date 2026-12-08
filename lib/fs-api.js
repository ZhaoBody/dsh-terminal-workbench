/**
 * dsh-terminal-workbench — 文件面板的宿主侧 HTTP API。
 *
 * 为什么需要这一层：前端拿不到 `ctx.fs`（那是宿主侧服务，浏览器里没有对应的
 * 对象）。面板要列目录、读文件、拖拽复制，只能走 HTTP 回到宿主执行。
 *
 * 安全边界（这几条是硬要求，不能省）：
 * 1. **只在宿主侧拼路径**。前端传的是 `remote:别名:/路径` 这种完整地址，
 *    宿主用 `resolve` 拿 realpath 再操作，避免浏览器侧 `../..` 逃逸。
 * 2. **写操作一律走这里**，前端只发意图。前端直接操作文件系统意味着
 *    任何 XSS 都能读写远端——把权限留在宿主侧是唯一可靠的做法。
 * 3. **删除必须带 confirm 字段**。防的是"前端 bug 误发请求"，
 *    不是防用户（用户那边有二次确认）。
 * 4. 请求体限制大小，避免超大 JSON 打满内存。
 *
 * 路径约定：
 *   GET  /__dsh-terminal-workbench/fs/list?path=remote:boxa:/etc
 *   GET  /__dsh-terminal-workbench/fs/read?path=…
 *   GET  /__dsh-terminal-workbench/fs/download?path=…   流式下载
 *   GET  /__dsh-terminal-workbench/fs/download?path=…&archive=1  目录打包 tar.gz
 *   GET  /__dsh-terminal-workbench/fs/hash?path=…      单文件 SHA-256
 *   POST /__dsh-terminal-workbench/fs/upload?path=…&name=…&overwrite=1&sha256=…  流式上传
 *   POST /__dsh-terminal-workbench/fs/write   { path, content, version }
 *   POST /__dsh-terminal-workbench/fs/mkdir   { path }
 *   POST /__dsh-terminal-workbench/fs/move    { from, to }
 *   POST /__dsh-terminal-workbench/fs/copy    { from, to }
 *   POST /__dsh-terminal-workbench/fs/remove  { path, recursive, confirm }
 *   POST /__dsh-terminal-workbench/fs/preview { path }   落到宿主缓存，供 DSH 查看器打开
 *   GET  /__dsh-terminal-workbench/fs/remotes         已配置的远端别名
 *   POST /__dsh-terminal-workbench/fs/connect         登记书签连接（仅内存）
 *   POST /__dsh-terminal-workbench/fs/disconnect      注销书签连接（仅内存）
 *
 * @module dsh-terminal-workbench/fs-api
 */

import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import fsPromises from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { contentDisposition, safeUploadName } from '../src/core/fs-path.js'
import { classifyFsError } from '../src/core/fs-errors.js'
import { sortEntries } from '../src/core/fs-format.js'
import { pageWindow } from '../src/core/fs-transfer.js'
import { createTarWriter } from '../src/core/fs-tar.js'

/* safeUploadName 的实现在 src/core/fs-path.js（前端也用同一份），
   这里 re-export 保持既有测试与调用方的导入路径不变。 */
export { safeUploadName }

/** 请求体上限：写文件的内容也走 JSON，8MB 够用（再大应该走专门的传输通道）。 */
const MAX_BODY_BYTES = 8 * 1024 * 1024

/** 分页单页上限：前端默认 300，服务端最多给 1000。 */
const LIST_PAGE_LIMIT = 1000

/** 不带 limit 的旧前端仍按 2000 截断，避免一次渲染两万行。 */
const LEGACY_LIST_LIMIT = 2000

/** 服务端最多扫描/缓存的条目数；超过仍截断并标 truncated。 */
const MAX_LIST_ENTRIES = 20000

/** 目录清单短 TTL 缓存：翻页/刷新间隔内复用，省一次 SFTP readdir。 */
const LIST_CACHE_TTL_MS = 5000
const LIST_CACHE_MAX = 8
/* 大目录不进缓存：两万项 × 8 个目录会把宿主内存顶上去。 */
const LIST_CACHE_MAX_ENTRIES = 5000

/** 目录清单缓存：key = 别名 + realpath。只放内存，进程重启即清。 */
const listCache = new Map()

/** 哈希缓存：同一文件反复点"校验"不必重读远端。key 含版本，文件一变即失效。 */
const HASH_CACHE_TTL_MS = 30000
const HASH_CACHE_MAX = 16
const hashCache = new Map()

/** 只把前端需要的字段发出去，避免泄漏宿主内部的 targetKey 格式。 */
function toPublicEntry(entry) {
  return { name: entry.name, type: entry.type, size: entry.size }
}

/**
 * 读目录并排序，带短 TTL 缓存。
 *
 * 排序必须在切片之前：SFTP readdir 的顺序不保证稳定，直接分页会漏项/重复。
 */
async function readListEntries(backend, alias, resolved, refresh) {
  const key = `${alias}\u0000${resolved}`
  const now = Date.now()
  if (!refresh) {
    const hit = listCache.get(key)
    if (hit !== undefined && now - hit.at < LIST_CACHE_TTL_MS) {
      /* 命中后重新插入，维持 LRU 顺序。 */
      listCache.delete(key)
      listCache.set(key, hit)
      return { entries: hit.entries, cacheHit: true }
    }
  }
  const entries = sortEntries(await backend.listDir(resolved))
  if (entries.length <= LIST_CACHE_MAX_ENTRIES) {
    listCache.set(key, { entries, at: now })
    while (listCache.size > LIST_CACHE_MAX) {
      const oldest = listCache.keys().next().value
      listCache.delete(oldest)
    }
  }
  return { entries, cacheHit: false }
}

const PREFIX = '/__dsh-terminal-workbench/fs'

/**
 * 读取并解析 JSON 请求体。
 * @returns {Promise<any>}
 */
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error(`请求体过大（超过 ${Math.round(MAX_BODY_BYTES / 1024 / 1024)}MB）`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch (error) {
        reject(new Error(`请求体不是合法 JSON：${error?.message ?? error}`))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, payload) {
  /* 上传被用户取消时客户端会先断开，宿主随后才走到错误分支；
     往已销毁的响应写 JSON 会抛二次异常，掩盖真正的取消原因。 */
  if (res.destroyed === true || res.writableEnded === true) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** 错误统一成 `{ ok:false, error, code }`：前端只按 code 分支，不解析文字。 */
function sendError(res, error) {
  const info = classifyFsError(error)
  sendJson(res, info.httpStatus, { ok: false, error: info.message, code: info.code })
}

/** 从 query 里取单值参数（`?path=…`）。 */
function queryOf(url, key) {
  const value = url.searchParams.get(key)
  return value === null ? undefined : value
}

/** 造一个带错误码的 Error（宿主内部用，前端只认 code）。 */
function codedError(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * 目录打包下载：tar.gz 流式输出。
 *
 * 先 planArchive 把「文件数 / 总大小 / 层级」查完，超限时还能回 4xx JSON；
 * 响应头一旦发出就只能靠断流报错，所以检查必须前置。
 *
 * 规划与读取之间文件可能被改：按规划时的 size 截断/补零，保证 tar 结构
 * 完整——宁可给出稍旧的内容，也不产出一个解不开的归档。
 */
async function sendArchive(res, backend, resolved) {
  const plan = await backend.planArchive(resolved, {})
  const rootName = plan.root || 'archive'
  const writer = createTarWriter()
  res.writeHead(200, {
    'content-type': 'application/gzip',
    'content-disposition': contentDisposition(`${rootName}.tar.gz`),
    'cache-control': 'no-store',
    'x-archive-files': String(plan.fileCount),
    'x-archive-bytes': String(plan.totalBytes),
    'x-archive-skipped': String(plan.skipped),
  })

  async function* parts() {
    yield writer.directoryHeader({ name: rootName, mtime: Math.floor(Date.now() / 1000) })
    for (const entry of plan.entries) {
      const name = `${rootName}/${entry.relPath}`
      if (entry.type === 'directory') {
        yield writer.directoryHeader({ name, mtime: entry.mtime })
        continue
      }
      yield writer.fileHeader({ name, size: entry.size, mtime: entry.mtime })
      const { stream } = await backend.readStream(entry.absPath)
      let remaining = entry.size
      try {
        for await (const chunk of stream) {
          if (remaining <= 0) break
          const piece = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
          remaining -= piece.length
          yield piece
        }
      } finally {
        stream.destroy?.()
      }
      if (remaining > 0) yield new Uint8Array(remaining)
      yield writer.padding(entry.size)
    }
    yield writer.end()
  }

  try {
    await pipeline(Readable.from(parts(), { objectMode: false }), zlib.createGzip({ level: 6 }), res)
  } catch (error) {
    /* 头已发出，回不了 JSON；断流让浏览器明确显示下载失败。 */
    if (res.destroyed !== true) res.destroy(error)
  }
}

/**
 * 注册全部路由。
 *
 * @param {any} webCtx 含 webServer 的上下文
 * @param {{ remoteFs: { backendOf: Function, copyBetween: Function, aliases: Function }, remotesFile: string }} opts
 */
export function registerFsApi(webCtx, opts) {
  const { remoteFs } = opts

  /**
   * `remote:别名:/路径` → 后端。
   * 不做归一化：`RemoteBackend` 内部已经做了，这里重复做只会让两处逻辑漂移。
   */
  const backendOfRoute = (raw) => {
    const match = /^remote:([^:/]+):(\/.*)$/.exec(String(raw ?? ''))
    if (match === null) {
      const error = new Error(`路径要写成 remote:别名:/绝对/路径，收到：${raw}`)
      error.code = 'FS_INVALID_ARGUMENT'
      throw error
    }
    return { backend: remoteFs.backendOf(match[1]), path: match[2], alias: match[1] }
  }

  /**
   * 取远端 realpath。
   *
   * 注意 `backend.resolve()` 返回的是 FsTarget 对象 `{targetKey, displayPath}`，
   * **不是字符串**——直接拿它去 stat 会得到"文件不存在"。真实路径从 targetKey
   * 里取（`remote+别名:///abs/path`），这也是模块内 pathOf 的同一逻辑。
   */
  const realpathOf = async (backend, path, opts) => {
    const target = await backend.resolve(path, opts)
    const key = String(target?.targetKey ?? '')
    const match = /^remote\+[^:/]+:\/\/(.*)$/.exec(key)
    return match === null ? path : match[1]
  }

  const route = (method, path, handler) =>
    webCtx.effect(
      () =>
        webCtx.webServer.register({
          kind: 'exact',
          path,
          handler(req, res) {
            if (req.method !== method) {
              sendJson(res, 405, { ok: false, error: `只支持 ${method}`, code: 'METHOD_NOT_ALLOWED' })
              return
            }
            Promise.resolve(handler(req, res)).catch((error) => {
              /* 上传在读完请求体之前就可能失败（FS_EXISTS / 参数不合法）。
                 先把剩余请求体排空再回错误，避免浏览器还在发送时收到响应
                 被连接重置盖掉，前端只剩 network error 看不到 409。 */
              if (req.readableEnded !== true && typeof req.resume === 'function') req.resume()
              sendError(res, error)
            })
          },
        }),
      `terminal-workbench: fs api ${method} ${path}`,
    )

  /* ---------- 远端清单：面板的连接选择器用它 ---------- */
  route('GET', `${PREFIX}/remotes`, async (_req, res) => {
    sendJson(res, 200, { ok: true, aliases: remoteFs.aliases() })
  })

  /* ---------- 旧版字面连接登记 ----------
     新 SSH profile 必须由可信 typed Remote 注册。这里没有 owner/credential 服务，
     仅兼容旧页面提交完整连接参数；拒绝任何新授权字段，不能按请求体取凭据。 */
  route('POST', `${PREFIX}/connect`, async (req, res) => {
    const body = await readJson(req)
    const legacyKeys = ['alias', 'host', 'port', 'username', 'user', 'auth', 'password', 'keyPath']
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !legacyKeys.includes(key))) {
      throw codedError('旧连接接口仅接受完整连接参数；SSH profile 请使用可信连接服务', 'FS_INVALID_ARGUMENT')
    }
    if (typeof remoteFs.registerRemote !== 'function') {
      const error = new Error('当前版本不支持从书签登记远端连接')
      error.code = 'FS_IO_ERROR'
      throw error
    }
    const alias = remoteFs.registerRemote(body?.alias, body)
    sendJson(res, 200, { ok: true, alias })
  })

  /* ---------- 注销动态登记 ----------
     只删宿主内存里的书签连接，不碰 remotes.json。测试注入的别名、或面板
     切走后的临时连接用它收尾，避免动态表越积越多、串到别的窗口。 */
  route('POST', `${PREFIX}/disconnect`, async (req, res) => {
    const body = await readJson(req)
    if (typeof remoteFs.unregisterRemote !== 'function') {
      const error = new Error('当前版本不支持注销远端连接')
      error.code = 'FS_IO_ERROR'
      throw error
    }
    const alias = String(body?.alias ?? '')
    const removed = remoteFs.unregisterRemote(alias)
    sendJson(res, 200, { ok: true, alias, removed: removed === true })
  })

  /* ---------- 列目录（支持 offset/limit 分页） ---------- */
  route('GET', `${PREFIX}/list`, async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const raw = queryOf(url, 'path')
    const { backend, path, alias } = backendOfRoute(raw)
    const resolved = await realpathOf(backend, path, {})
    const refresh = queryOf(url, 'refresh') === '1'
    const { entries, cacheHit } = await readListEntries(backend, alias, resolved, refresh)
    const total = entries.length
    /* 超过硬上限只截断、不报错：用户仍能看到前两万项，比"目录太大不给看"有用。 */
    const truncated = total > MAX_LIST_ENTRIES
    const capped = truncated ? entries.slice(0, MAX_LIST_ENTRIES) : entries
    const paged = queryOf(url, 'offset') !== undefined || queryOf(url, 'limit') !== undefined

    if (!paged) {
      /* 旧前端（浏览器缓存里的旧 chunk）不带 limit：保持原来的 2000 条截断行为。 */
      const visible = capped.length > LEGACY_LIST_LIMIT ? capped.slice(0, LEGACY_LIST_LIMIT) : capped
      sendJson(res, 200, {
        ok: true,
        path: resolved,
        count: total,
        total,
        truncated: truncated || capped.length > LEGACY_LIST_LIMIT,
        cacheHit,
        entries: visible.map(toPublicEntry),
      })
      return
    }

    const window = pageWindow(capped.length, Number(queryOf(url, 'offset') ?? 0), Number(queryOf(url, 'limit') ?? 0), {
      maxLimit: LIST_PAGE_LIMIT,
    })
    sendJson(res, 200, {
      ok: true,
      path: resolved,
      total,
      offset: window.offset,
      limit: window.limit,
      count: window.count,
      hasMore: window.hasMore,
      nextOffset: window.nextOffset,
      truncated,
      cacheHit,
      entries: capped.slice(window.offset, window.nextOffset).map(toPublicEntry),
    })
  })

  /* ---------- 读文件 ---------- */
  route('GET', `${PREFIX}/read`, async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const raw = queryOf(url, 'path')
    const { backend, path } = backendOfRoute(raw)
    const resolved = await realpathOf(backend, path, {})
    const info = await backend.stat(resolved)
    if (info === undefined) {
      const error = new Error(`远端文件不存在：${raw}`)
      error.code = 'FS_NOT_FOUND'
      throw error
    }
    if (info.type !== 'file') {
      const error = new Error(`不是普通文件：${raw}`)
      error.code = 'FS_NOT_REGULAR_FILE'
      throw error
    }
    const content = await backend.readText(resolved)
    sendJson(res, 200, { ok: true, path: resolved, content, version: info.version })
  })

  /* ---------- 下载文件（流式，不占宿主内存） ---------- */
  route('GET', `${PREFIX}/download`, async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const raw = queryOf(url, 'path')
    const { backend, path: remotePath } = backendOfRoute(raw)
    const resolved = await realpathOf(backend, remotePath, {})
    if (queryOf(url, 'archive') === '1') {
      await sendArchive(res, backend, resolved)
      return
    }
    const { stream, info } = await backend.readStream(resolved)
    const name = path.posix.basename(resolved) || 'download'
    const headers = {
      'content-type': 'application/octet-stream',
      'content-disposition': contentDisposition(name),
      'cache-control': 'no-store',
    }
    if (typeof info?.size === 'number') headers['content-length'] = info.size
    res.writeHead(200, headers)
    /* 客户端断开时把 SFTP 读流一起关掉，别让远端句柄挂着。 */
    res.on('close', () => stream.destroy())
    stream.on('error', () => res.destroy())
    stream.pipe(res)
  })

  /* ---------- 上传文件（流式，边收边写远端） ---------- */
  route('POST', `${PREFIX}/upload`, async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const raw = queryOf(url, 'path')
    const name = safeUploadName(queryOf(url, 'name'))
    const overwrite = queryOf(url, 'overwrite') === '1'
    /* sha256 是客户端声明的源文件摘要；给了就必须匹配，否则 500 + 不发布。 */
    const expectSha256 = queryOf(url, 'sha256')
    const { backend, path: dir } = backendOfRoute(raw)
    const resolvedDir = await realpathOf(backend, dir, {})
    const target = path.posix.join(resolvedDir, name)
    const writeOpts = { overwrite }
    if (expectSha256 !== undefined) writeOpts.expectSha256 = expectSha256
    const result = await backend.writeStream(target, req, writeOpts)
    sendJson(res, 200, {
      ok: true,
      path: target,
      name,
      size: result?.size,
      version: result?.version,
      sha256: result?.sha256,
      receivedBytes: result?.receivedBytes,
    })
  })

  /* ---------- 单文件 SHA-256 ---------- */
  route('GET', `${PREFIX}/hash`, async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const raw = queryOf(url, 'path')
    const { backend, path: remotePath, alias } = backendOfRoute(raw)
    const resolved = await realpathOf(backend, remotePath, {})
    const info = await backend.stat(resolved)
    if (info === undefined) throw codedError(`远端文件不存在：remote:${alias}:${resolved}`, 'FS_NOT_FOUND')
    if (info.type !== 'file') throw codedError(`不是普通文件：remote:${alias}:${resolved}`, 'FS_NOT_REGULAR_FILE')
    const key = `${alias}\u0000${resolved}\u0000${info.version ?? ''}\u0000${info.size ?? ''}`
    const now = Date.now()
    const hit = hashCache.get(key)
    if (hit !== undefined && now - hit.at < HASH_CACHE_TTL_MS) {
      hashCache.delete(key)
      hashCache.set(key, hit)
      sendJson(res, 200, {
        ok: true,
        path: resolved,
        sha256: hit.sha256,
        size: info.size,
        version: info.version,
        cacheHit: true,
      })
      return
    }
    const result = await backend.hashFile(resolved)
    hashCache.set(key, { sha256: result.sha256, at: now })
    while (hashCache.size > HASH_CACHE_MAX) hashCache.delete(hashCache.keys().next().value)
    sendJson(res, 200, {
      ok: true,
      path: resolved,
      sha256: result.sha256,
      size: result.size ?? info.size,
      version: result.version ?? info.version,
      cacheHit: false,
    })
  })

  /* ---------- 写文件 ---------- */
  route('POST', `${PREFIX}/write`, async (req, res) => {
    const body = await readJson(req)
    const { backend, path } = backendOfRoute(body?.path)
    const resolved = await realpathOf(backend, path, {})
    const content = String(body?.content ?? '')
    /* 带版本守卫：面板打开后文件被别人改过，直接覆盖会静默丢改动。
       version 为空时按"无条件写"处理（新建文件场景）。 */
    const expected =
      typeof body?.version === 'string' && body.version !== '' ? { kind: 'replaceIfVersion', version: body.version } : undefined
    const outcome = await backend.writeText(resolved, content, expected)
    sendJson(res, 200, { ok: true, path: resolved, version: outcome?.version })
  })

  /* ---------- 建目录 ---------- */
  route('POST', `${PREFIX}/mkdir`, async (req, res) => {
    const body = await readJson(req)
    const { backend, path } = backendOfRoute(body?.path)
    const resolved = await realpathOf(backend, path, {})
    await backend.mkdir(resolved, { recursive: true })
    sendJson(res, 200, { ok: true, path: resolved })
  })

  /* ---------- 移动 / 改名 ---------- */
  route('POST', `${PREFIX}/move`, async (req, res) => {
    const body = await readJson(req)
    const from = backendOfRoute(body?.from)
    const to = backendOfRoute(body?.to)
    if (from.alias !== to.alias) {
      const error = new Error('跨远端不能移动，请改用复制（再删除源）')
      error.code = 'FS_INVALID_ARGUMENT'
      throw error
    }
    const fromPath = await realpathOf(from.backend, from.path, {})
    const toPath = await realpathOf(to.backend, to.path)
    await from.backend.rename(fromPath, toPath)
    sendJson(res, 200, { ok: true, from: fromPath, to: toPath })
  })

  /* ---------- 复制（含跨机直传） ---------- */
  route('POST', `${PREFIX}/copy`, async (req, res) => {
    const body = await readJson(req)
    const fromRaw = String(body?.from ?? '')
    const toRaw = String(body?.to ?? '')
    backendOfRoute(fromRaw) // 仅用于校验写法
    backendOfRoute(toRaw)
    await remoteFs.copyBetween(fromRaw, toRaw)
    sendJson(res, 200, { ok: true, from: fromRaw, to: toRaw })
  })

  /* ---------- 删除 ---------- */
  route('POST', `${PREFIX}/remove`, async (req, res) => {
    const body = await readJson(req)
    /* confirm 不是防用户的（用户那边有二次确认），是防"前端 bug 误发请求"。
       少了它，一个循环里拼错参数就能把目录删光。 */
    if (body?.confirm !== true) {
      const error = new Error('删除必须在请求体里带 confirm: true')
      error.code = 'FS_INVALID_ARGUMENT'
      throw error
    }
    const { backend, path } = backendOfRoute(body?.path)
    const resolved = await realpathOf(backend, path, {})
    await backend.remove(resolved, { recursive: body?.recursive === true })
    sendJson(res, 200, { ok: true, path: resolved })
  })

  /* ---------- 预览：把远端文件落到宿主缓存，交给 DSH 查看器 ----------
     DSH 的 documentpreview 只认 Session 文件地址（宿主本地路径），读不了
     remote: 地址。**远端不落任何文件**是硬要求，所以先把内容取到宿主侧
     缓存目录，前端再经 sidebarRight.openResource 打开——渲染、滚动、重载
     全部交给 DSH 自带查看器。
     缓存放在 ~/.dsh/cache 下（宿主固定路径，不随进程 cwd 变化；
     Session 文件系统支持绝对路径，DSH 查看器能直接读）。启动时清一次 24h 过期件。 */
  const PREVIEW_DIR = path.join(os.homedir(), '.dsh', 'cache', 'twb-preview')
  const PREVIEW_TTL_MS = 24 * 60 * 60 * 1000
  const PREVIEW_MAX_BYTES = 64 * 1024 * 1024

  const sweepPreviewCache = async () => {
    let names = []
    try {
      names = await fsPromises.readdir(PREVIEW_DIR)
    } catch {
      return /* 目录不存在＝首次使用，无需清理 */
    }
    const now = Date.now()
    for (const name of names) {
      const full = path.join(PREVIEW_DIR, name)
      try {
        const stats = await fsPromises.stat(full)
        if (now - stats.mtimeMs <= PREVIEW_TTL_MS) continue
        await fsPromises.rm(full, { recursive: stats.isDirectory(), force: true })
      } catch {
        /* 并发清理/权限问题不阻断启动，下次再试 */
      }
    }
  }
  void sweepPreviewCache()

  route('POST', `${PREFIX}/preview`, async (req, res) => {
    const body = await readJson(req)
    const parsed = backendOfRoute(body?.path)
    const resolved = await realpathOf(parsed.backend, parsed.path, {})
    const info = await parsed.backend.stat(resolved)
    if (info === undefined) throw codedError(`远端文件不存在：${resolved}`, 'FS_NOT_FOUND')
    if (info.type !== 'file') throw codedError(`不是普通文件：${resolved}`, 'FS_NOT_REGULAR_FILE')
    if (Number(info.size) > PREVIEW_MAX_BYTES) {
      throw codedError(
        `文件超过预览上限（${Math.round(PREVIEW_MAX_BYTES / 1024 / 1024)}MB）`,
        'FS_TOO_LARGE',
      )
    }
    const bytes = await parsed.backend.readBytes(resolved)
    /* 文件名保留原名（便于识别），短哈希区分同名的不同路径；非法字符换成
       下划线，杜绝拼出目录穿越。 */
    const baseName = path.basename(resolved).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_') || 'file'
    const digest = crypto.createHash('sha1').update(`${parsed.alias}:${resolved}`).digest('hex').slice(0, 10)
    const dir = path.join(PREVIEW_DIR, parsed.alias)
    await fsPromises.mkdir(dir, { recursive: true })
    const hostPath = path.join(dir, `${digest}-${baseName}`)
    await fsPromises.writeFile(hostPath, bytes)
    sendJson(res, 200, { ok: true, hostPath, size: bytes.length })
  })

  console.log(`[terminal-workbench] 文件面板 API 已注册（前缀 ${PREFIX}）`)
}
