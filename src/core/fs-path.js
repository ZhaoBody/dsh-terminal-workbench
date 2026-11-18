/**
 * dsh-terminal-workbench — 文件面板纯路径逻辑（宿主 + 浏览器共用）。
 *
 * 硬约束：零依赖。不 import `node:path`、不 import react、不用 Buffer。
 * 宿主侧（lib/）与浏览器 chunk（src/fs-panel.js）都直接 import 本文件，
 * 保证「前端拼路径、宿主解析路径」只有一份实现，不会两处漂移。
 *
 * @module dsh-terminal-workbench/core/fs-path
 */

/** path 形参上的远端前缀：`remote:别名:/远端/路径`。 */
export const REMOTE_PREFIX = 'remote:'

/** 构造带错误码的 Error：宿主 sendError 与前端 callApi 都按 code 分支。 */
function invalidArg(message) {
  const error = new Error(message)
  error.code = 'FS_INVALID_ARGUMENT'
  return error
}

/**
 * POSIX 路径字符串归一化：折叠 `.` / `..` / 重复斜杠，去掉尾斜杠。
 *
 * 只做字符串层面的事，不碰远端真实路径（realpath 由后端负责）。
 * 相对路径保留相对语义；`..` 越过起点时停在起点，不产生 `/..`。
 *
 * @param {unknown} input
 * @returns {string}
 */
export function normalizePosixPath(input) {
  const raw = String(input ?? '')
  if (raw.includes('\0')) throw invalidArg('路径不能包含 NUL')
  if (raw === '') return '/'
  const absolute = raw.startsWith('/')
  const out = []
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (out.length > 0) out.pop()
      continue
    }
    out.push(part)
  }
  const joined = out.join('/')
  if (absolute) return joined === '' ? '/' : `/${joined}`
  return joined === '' ? '.' : joined
}

/**
 * 目录 + 条目名 → 新路径。
 *
 * 单独写而不是 `dir + '/' + name`：根目录 `/` 拼接会变成 `//name`，
 * 虽然后端能容忍，但显示出来很脏，而且会让「同一目录两种字符串」传到
 * 前端比较逻辑里（比如判断当前目录是否高亮）。
 *
 * @param {unknown} dir
 * @param {unknown} name
 * @returns {string}
 */
export function joinPosixPath(dir, name) {
  const base = String(dir ?? '/')
  const leaf = String(name ?? '')
  if (leaf === '') return base
  return base.endsWith('/') ? base + leaf : `${base}/${leaf}`
}

/** 取父目录；已经在根上返回 `/`（不返回空串，否则上层要额外判空）。 */
export function dirnamePosixPath(path) {
  const p = String(path ?? '/')
  if (p === '' || p === '/') return '/'
  const trimmed = p.endsWith('/') ? p.slice(0, -1) : p
  const cut = trimmed.lastIndexOf('/')
  if (cut <= 0) return '/'
  return trimmed.slice(0, cut)
}

/** 取路径最后一段（用于标题、重命名初始值）。根目录返回 `/`。 */
export function basenamePosixPath(path) {
  const p = String(path ?? '')
  if (p === '' || p === '/') return '/'
  const trimmed = p.endsWith('/') ? p.slice(0, -1) : p
  const cut = trimmed.lastIndexOf('/')
  return cut === -1 ? trimmed : trimmed.slice(cut + 1)
}

/**
 * `to` 相对 `from` 的路径；不在 `from` 之下返回 null。
 * 用于目录上传时把 `webkitRelativePath` 映射到远端目标。
 */
export function relativePosixPath(from, to) {
  const base = normalizePosixPath(from)
  const target = normalizePosixPath(to)
  if (!isSubPath(base, target)) return null
  if (base === target) return ''
  const prefix = base === '/' ? '/' : `${base}/`
  return target.slice(prefix.length)
}

/** `child` 是否等于 `parent` 或位于其下（按路径段，不做字符串前缀匹配）。 */
export function isSubPath(parent, child) {
  const base = normalizePosixPath(parent)
  const target = normalizePosixPath(child)
  if (base === target) return true
  if (base === '/') return target.startsWith('/')
  return target.startsWith(`${base}/`)
}

/**
 * 解析 `remote:别名:/绝对路径`。
 *
 * 只做形状校验，不做归一化（`..`、`//` 交给宿主）。返回 null 表示不是远端路径。
 * 允许别名含 `_`/`.`/`-`/中文/`+`/空格等书签名常见字符，只排除 `:` 与 `/`。
 *
 * @param {unknown} raw
 * @returns {{alias: string, path: string} | null}
 */
export function parseRemotePath(raw) {
  if (typeof raw !== 'string') return null
  const match = /^remote:([^:/]+):(\/.*)$/.exec(raw)
  if (match === null) return null
  return { alias: match[1], path: match[2] }
}

/** 组装 `remote:别名:/路径`；路径不以 `/` 开头时补上。 */
export function makeRemotePath(alias, path) {
  const name = String(alias ?? '').trim()
  if (name === '') return ''
  /* 路径不做 trim：Unix 允许文件名/目录名首尾带空格，裁掉会让
     「看到的条目」与「实际操作的路径」不是同一个（重命名/删除会打空）。
     只补前导斜杠；空路径归到根。 */
  let p = String(path ?? '')
  if (p === '') p = '/'
  if (p.charAt(0) !== '/') p = `/${p}`
  return `${REMOTE_PREFIX}${name}:${p}`
}

/**
 * 上传文件名只允许单段：拒绝 `/`、`\`、NUL、控制字符与 `.`/`..`。
 *
 * 前端把文件名放在 query 里，宿主侧必须再校验一次——不能假设浏览器
 * 传来的名字一定是干净的（XSS / 手工请求都可能绕过）。
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function safeUploadName(raw) {
  const name = String(raw ?? '')
  if (name === '' || name === '.' || name === '..') {
    throw invalidArg(`上传文件名不合法：${JSON.stringify(name)}`)
  }
  if (name.includes('/') || name.includes('\\') || /[\u0000-\u001f\u007f]/.test(name)) {
    throw invalidArg(`上传文件名不能包含路径分隔符或控制字符：${JSON.stringify(name)}`)
  }
  return name
}

/**
 * 校验上传时的相对路径（`webkitRelativePath`）。
 *
 * 这是目录上传的安全闸：浏览器给的值不能直接拼到远端路径上，
 * 否则一个 `../../etc` 就能把文件写到目标目录之外。
 *
 * @param {unknown} rel
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function validateRelativePath(rel) {
  const value = String(rel ?? '')
  if (value === '') return { ok: false, reason: '相对路径为空' }
  if (value.startsWith('/')) return { ok: false, reason: '不允许绝对路径' }
  if (value.includes('\\')) return { ok: false, reason: '不允许反斜杠' }
  if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, reason: '包含控制字符' }
  const encoder = new TextEncoder()
  if (encoder.encode(value).length > 4096) return { ok: false, reason: '路径超过 4096 字节' }
  const segments = value.split('/')
  for (const segment of segments) {
    if (segment === '') return { ok: false, reason: '包含空路径段' }
    if (segment === '.' || segment === '..') return { ok: false, reason: '不允许 . 或 .. 路径段' }
    if (encoder.encode(segment).length > 255) return { ok: false, reason: `路径段超过 255 字节：${segment}` }
  }
  return { ok: true }
}

/**
 * `Content-Disposition`：ASCII 回退 + RFC 5987 的 UTF-8 文件名。
 * 远端日志/中文文件名很常见，只给 ASCII 会把名字弄丢。
 */
export function contentDisposition(name) {
  const ascii = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(String(name)).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}
