#!/usr/bin/env node
/**
 * 本地假 SFTP 服务端：给 RemoteBackend.readStream / writeStream 做真实链路验证。
 * 不依赖 sshd / root：ssh2 的 Server + 最小 SFTP 子集，路径映射到临时目录。
 */
import assert from 'node:assert'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { Readable } from 'node:stream'
import ssh2 from 'ssh2'
import { ConnectionPool, RemoteBackend } from '../lib/remote-fs.js'
import { registerFsApi } from '../lib/fs-api.js'

const { Server, utils } = ssh2

const { STATUS_CODE: C, OPEN_MODE } = utils.sftp
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-sftp-'))
const hostKey = utils.generateKeyPairSync('ed25519').private

function mapPath(p) {
  const norm = path.posix.normalize(String(p || '/'))
  const rel = norm.replace(/^\/+/, '')
  const full = path.join(root, rel)
  if (!full.startsWith(root)) throw new Error('path escape: ' + p)
  return full
}
function attrsOf(st) {
  return {
    mode: st.mode,
    uid: st.uid,
    gid: st.gid,
    size: st.size,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000),
  }
}

let nextHandle = 1
const handles = new Map()

function serveSftp(sftp) {
  const reply = (reqID, fn) => {
    try {
      fn()
    } catch (error) {
      sftp.status(reqID, error?.code === 'ENOENT' ? C.NO_SUCH_FILE : C.FAILURE, String(error?.message ?? error))
    }
  }

  sftp.on('REALPATH', (reqID, p) => reply(reqID, () => {
    const norm = path.posix.normalize(String(p || '/'))
    const abs = norm.startsWith('/') ? norm : '/' + norm
    sftp.name(reqID, [{ filename: abs, longname: abs, attrs: attrsOf(fs.statSync(mapPath(abs))) }])
  }))

  const statHandler = (reqID, p) => reply(reqID, () => {
    const full = mapPath(p)
    sftp.attrs(reqID, attrsOf(fs.statSync(full)))
  })
  sftp.on('STAT', statHandler)
  sftp.on('LSTAT', statHandler)

  sftp.on('OPEN', (reqID, filename, pflags) => reply(reqID, () => {
    const flags = utils.sftp.flagsToString(pflags)
    const fd = fs.openSync(mapPath(filename), flags)
    const id = nextHandle++
    handles.set(id, { kind: 'file', fd })
    sftp.handle(reqID, Buffer.from(String(id)))
  }))

  sftp.on('READ', (reqID, handle, offset, len) => reply(reqID, () => {
    const h = handles.get(Number(handle.toString()))
    if (!h || h.kind !== 'file') throw new Error('bad handle')
    const buf = Buffer.alloc(len)
    const n = fs.readSync(h.fd, buf, 0, len, offset)
    if (n === 0) sftp.status(reqID, C.EOF)
    else sftp.data(reqID, n === len ? buf : buf.subarray(0, n))
  }))

  sftp.on('WRITE', (reqID, handle, offset, data) => reply(reqID, () => {
    const h = handles.get(Number(handle.toString()))
    if (!h || h.kind !== 'file') throw new Error('bad handle')
    fs.writeSync(h.fd, data, 0, data.length, offset)
    sftp.status(reqID, C.OK)
  }))

  sftp.on('CLOSE', (reqID, handle) => reply(reqID, () => {
    const id = Number(handle.toString())
    const h = handles.get(id)
    if (h?.kind === 'file') fs.closeSync(h.fd)
    handles.delete(id)
    sftp.status(reqID, C.OK)
  }))

  sftp.on('OPENDIR', (reqID, p) => reply(reqID, () => {
    const full = mapPath(p)
    const entries = fs.readdirSync(full).map((name) => {
      /* lstat：符号链接保持自己的 mode，planArchive 才能识别并跳过。 */
      const st = fs.lstatSync(path.join(full, name))
      return { filename: name, longname: name, attrs: attrsOf(st) }
    })
    const id = nextHandle++
    handles.set(id, { kind: 'dir', entries, index: 0 })
    sftp.handle(reqID, Buffer.from(String(id)))
  }))

  sftp.on('READDIR', (reqID, handle) => reply(reqID, () => {
    const h = handles.get(Number(handle.toString()))
    if (!h || h.kind !== 'dir') throw new Error('bad dir handle')
    if (h.index >= h.entries.length) {
      sftp.status(reqID, C.EOF)
      return
    }
    const batch = h.entries.slice(h.index, h.index + 100)
    h.index += batch.length
    sftp.name(reqID, batch)
  }))

  sftp.on('REMOVE', (reqID, p) => reply(reqID, () => {
    fs.unlinkSync(mapPath(p))
    sftp.status(reqID, C.OK)
  }))
  sftp.on('RENAME', (reqID, from, to) => reply(reqID, () => {
    fs.renameSync(mapPath(from), mapPath(to))
    sftp.status(reqID, C.OK)
  }))
  sftp.on('MKDIR', (reqID, p) => reply(reqID, () => {
    fs.mkdirSync(mapPath(p))
    sftp.status(reqID, C.OK)
  }))
  sftp.on('RMDIR', (reqID, p) => reply(reqID, () => {
    fs.rmdirSync(mapPath(p))
    sftp.status(reqID, C.OK)
  }))
  sftp.on('SETSTAT', (reqID) => sftp.status(reqID, C.OK))
  sftp.on('FSETSTAT', (reqID) => sftp.status(reqID, C.OK))
  sftp.on('EXTENDED', (reqID) => sftp.status(reqID, C.OP_UNSUPPORTED))
}

const server = new Server({ hostKeys: [hostKey] }, (client) => {
  client.on('authentication', (ctx) => ctx.accept())
  client.on('ready', () => {
    client.on('session', (accept) => {
      const session = accept()
      session.on('sftp', (acceptSftp) => serveSftp(acceptSftp()))
    })
  })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const remotesFile = path.join(root, 'remotes.json')
fs.writeFileSync(remotesFile, JSON.stringify({
  boxa: { host: '127.0.0.1', port, username: 'u', auth: 'password', password: 'p' },
}))
const pool = new ConnectionPool(remotesFile)
const backend = new RemoteBackend('boxa', pool)

fs.mkdirSync(mapPath('/tmp'), { recursive: true })
fs.writeFileSync(mapPath('/tmp/日志 1.txt'), 'download me 你好')

/* 归档测试用目录树：两个文件 + 一个子目录 + 一个符号链接（必须跳过）。 */
fs.mkdirSync(mapPath('/tmp/tree/sub'), { recursive: true })
fs.writeFileSync(mapPath('/tmp/tree/a.txt'), 'hello')
fs.writeFileSync(mapPath('/tmp/tree/sub/b.txt'), '世界')
fs.symlinkSync(mapPath('/tmp/tree/a.txt'), mapPath('/tmp/tree/link'))

/** 读 tar 头里的 NUL 结尾字符串。 */
function readCString(buffer, offset, length) {
  const slice = buffer.subarray(offset, offset + length)
  const end = slice.indexOf(0)
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8')
}

/** 极简 tar 解析：type 0/5/x，够验证自己写出的归档。 */
function parseTar(buffer) {
  const entries = []
  let offset = 0
  let pendingPath = null
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const type = String.fromCharCode(header[156])
    const rawName = readCString(header, 0, 100)
    const prefix = readCString(header, 345, 155)
    const name = prefix === '' ? rawName : `${prefix}/${rawName}`
    const size = parseInt(readCString(header, 124, 12).trim() || '0', 8)
    offset += 512
    const data = buffer.subarray(offset, offset + size)
    offset += Math.ceil(size / 512) * 512
    if (type === 'x') {
      const match = /(?:^|\n)\d+ path=([^\n]+)\n/.exec(data.toString('utf8'))
      pendingPath = match === null ? null : match[1]
      continue
    }
    entries.push({ name: pendingPath ?? name, type, content: type === '0' ? data.toString('utf8') : '' })
    pendingPath = null
  }
  return entries
}

let failed = 0
async function check(name, fn) {
  try {
    await fn()
    console.log('  ✓ ' + name)
  } catch (error) {
    failed += 1
    console.log('  ✗ ' + name + '\n    ' + (error?.stack ?? error))
  }
}

await check('readStream 流式读回远端文件', async () => {
  const { stream, info } = await backend.readStream('/tmp/日志 1.txt')
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  assert.strictEqual(Buffer.concat(chunks).toString('utf8'), 'download me 你好')
  assert.strictEqual(info.type, 'file')
  assert.strictEqual(info.size, Buffer.byteLength('download me 你好'))
})

await check('writeStream 上传新文件并原子发布', async () => {
  const result = await backend.writeStream('/tmp/上传 2.bin', Readable.from([Buffer.from('hello '), Buffer.from('upload')]))
  assert.strictEqual(result.operation, 'create')
  assert.strictEqual(result.size, 12)
  assert.strictEqual(fs.readFileSync(mapPath('/tmp/上传 2.bin'), 'utf8'), 'hello upload')
})

await check('writeStream 默认不覆盖已有文件（FS_EXISTS）', async () => {
  let caught = null
  try {
    await backend.writeStream('/tmp/上传 2.bin', Readable.from([Buffer.from('x')]))
  } catch (error) {
    caught = error
  }
  assert.strictEqual(caught?.code, 'FS_EXISTS')
  assert.strictEqual(fs.readFileSync(mapPath('/tmp/上传 2.bin'), 'utf8'), 'hello upload')
})

await check('writeStream overwrite 覆盖后内容正确', async () => {
  const result = await backend.writeStream('/tmp/上传 2.bin', Readable.from([Buffer.from('new')]), { overwrite: true })
  assert.strictEqual(result.operation, 'update')
  assert.strictEqual(fs.readFileSync(mapPath('/tmp/上传 2.bin'), 'utf8'), 'new')
})

await check('目录不能当文件覆盖（FS_IS_DIRECTORY）', async () => {
  let caught = null
  try {
    await backend.writeStream('/tmp', Readable.from([Buffer.from('x')]), { overwrite: true })
  } catch (error) {
    caught = error
  }
  assert.strictEqual(caught?.code, 'FS_IS_DIRECTORY')
})

await check('上传源流中断：临时文件不残留、目标不被截断', async () => {
  const tmpBefore = fs.readdirSync(mapPath('/tmp')).filter((name) => name.includes('.dsh-twb-'))
  const source = new Readable({
    read() {
      this.destroy(new Error('client aborted'))
    },
  })
  let caught = null
  try {
    await backend.writeStream('/tmp/中断.bin', source, { overwrite: true })
  } catch (error) {
    caught = error
  }
  assert.ok(caught, '源流中断必须抛错')
  /* 清理是 fire-and-forget（不能让 unlink 卡住错误上报），这里等它落地。 */
  const deadline = Date.now() + 1000
  let tmpAfter = fs.readdirSync(mapPath('/tmp')).filter((name) => name.includes('.dsh-twb-'))
  while (tmpAfter.length > tmpBefore.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    tmpAfter = fs.readdirSync(mapPath('/tmp')).filter((name) => name.includes('.dsh-twb-'))
  }
  assert.deepStrictEqual(tmpAfter, tmpBefore, '临时文件必须被清掉')
  assert.strictEqual(fs.existsSync(mapPath('/tmp/中断.bin')), false)
})

await check('writeStream 带 expectSha256：一致时返回实际摘要', async () => {
  const body = Buffer.from('checksum payload')
  const expected = crypto.createHash('sha256').update(body).digest('hex')
  const result = await backend.writeStream('/tmp/校验.txt', Readable.from([body]), {
    overwrite: true,
    expectSha256: expected,
  })
  assert.strictEqual(result.sha256, expected)
  assert.strictEqual(result.receivedBytes, body.length)
  assert.strictEqual(fs.readFileSync(mapPath('/tmp/校验.txt'), 'utf8'), 'checksum payload')
})

await check('writeStream 摘要不一致：FS_CHECKSUM_MISMATCH 且不发布', async () => {
  let caught = null
  try {
    await backend.writeStream('/tmp/校验失败.txt', Readable.from([Buffer.from('bad')]), {
      overwrite: true,
      expectSha256: 'f'.repeat(64),
    })
  } catch (error) {
    caught = error
  }
  assert.strictEqual(caught?.code, 'FS_CHECKSUM_MISMATCH')
  assert.strictEqual(fs.existsSync(mapPath('/tmp/校验失败.txt')), false)
  /* 临时文件必须清掉，不能在远端留垃圾（unlink 是 fire-and-forget，稍等它落地）。 */
  const deadline = Date.now() + 1000
  let leftovers = fs.readdirSync(mapPath('/tmp')).filter((name) => name.includes('.dsh-twb-'))
  while (leftovers.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    leftovers = fs.readdirSync(mapPath('/tmp')).filter((name) => name.includes('.dsh-twb-'))
  }
  assert.deepStrictEqual(leftovers, [])
})

await check('hashFile 与 node:crypto 结果一致', async () => {
  const result = await backend.hashFile('/tmp/校验.txt')
  const expected = crypto.createHash('sha256').update('checksum payload').digest('hex')
  assert.strictEqual(result.sha256, expected)
  assert.strictEqual(result.size, 16)
})

await check('planArchive：目录在前、符号链接跳过、总字节正确', async () => {
  const plan = await backend.planArchive('/tmp/tree')
  assert.strictEqual(plan.root, 'tree')
  assert.strictEqual(plan.fileCount, 2)
  assert.strictEqual(plan.skipped, 1)
  assert.strictEqual(plan.totalBytes, 11)
  assert.deepStrictEqual(
    plan.entries.map((entry) => [entry.relPath, entry.type]),
    [
      ['a.txt', 'file'],
      ['sub', 'directory'],
      ['sub/b.txt', 'file'],
    ],
  )
})

await check('planArchive：文件数与总大小上限', async () => {
  let tooMany = null
  try {
    await backend.planArchive('/tmp/tree', { maxFiles: 1 })
  } catch (error) {
    tooMany = error
  }
  assert.strictEqual(tooMany?.code, 'FS_TOO_MANY_FILES')

  let tooLarge = null
  try {
    await backend.planArchive('/tmp/tree', { maxBytes: 1 })
  } catch (error) {
    tooLarge = error
  }
  assert.strictEqual(tooLarge?.code, 'FS_ARCHIVE_TOO_LARGE')
})

/* ---------- 宿主路由层：HTTP 请求 ↔ 真实 SFTP 流 ---------- */
const routes = new Map()
registerFsApi(
  {
    effect(factory) {
      factory()
    },
    webServer: {
      register(spec) {
        routes.set(spec.path, spec.handler)
        return () => routes.delete(spec.path)
      },
    },
  },
  { remoteFs: { aliases: () => ['boxa'], backendOf: () => backend }, remotesFile },
)
const httpServer = http.createServer((req, res) => {
  const hit = routes.get(new URL(req.url, 'http://x').pathname)
  if (hit === undefined) {
    res.writeHead(404)
    res.end()
    return
  }
  hit(req, res)
})
await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${httpServer.address().port}/__dsh-terminal-workbench/fs`
const q = (value) => encodeURIComponent(value)

await check('HTTP 下载：流式回传 + RFC 5987 文件名', async () => {
  const response = await fetch(`${base}/download?path=${q('remote:boxa:/tmp/日志 1.txt')}`)
  assert.strictEqual(response.status, 200)
  assert.match(response.headers.get('content-disposition'), /filename\*=UTF-8''/)
  assert.strictEqual(await response.text(), 'download me 你好')
})

await check('HTTP 上传：原始二进制直达远端', async () => {
  const response = await fetch(`${base}/upload?path=${q('remote:boxa:/tmp')}&name=${q('http 上传.txt')}`, {
    method: 'POST',
    body: Buffer.from('via http'),
  })
  assert.strictEqual(response.status, 200)
  const json = await response.json()
  assert.strictEqual(json.ok, true)
  assert.strictEqual(json.size, 8)
  assert.strictEqual(fs.readFileSync(mapPath('/tmp/http 上传.txt'), 'utf8'), 'via http')
})

await check('HTTP 上传同名：409 FS_EXISTS，overwrite=1 才覆盖', async () => {
  const target = `${base}/upload?path=${q('remote:boxa:/tmp')}&name=${q('http 上传.txt')}`
  const first = await fetch(target, { method: 'POST', body: Buffer.from('nope') })
  assert.strictEqual(first.status, 409)
  assert.strictEqual((await first.json()).code, 'FS_EXISTS')
  assert.strictEqual(fs.readFileSync(mapPath('/tmp/http 上传.txt'), 'utf8'), 'via http')

  const second = await fetch(target + '&overwrite=1', { method: 'POST', body: Buffer.from('overwritten') })
  assert.strictEqual(second.status, 200)
  assert.strictEqual(fs.readFileSync(mapPath('/tmp/http 上传.txt'), 'utf8'), 'overwritten')
})

await check('HTTP 上传 ../ 文件名：400 且不落盘', async () => {
  const response = await fetch(`${base}/upload?path=${q('remote:boxa:/tmp')}&name=${q('../evil.sh')}`, {
    method: 'POST',
    body: Buffer.from('x'),
  })
  assert.strictEqual(response.status, 400)
  assert.strictEqual((await response.json()).code, 'FS_INVALID_ARGUMENT')
  assert.strictEqual(fs.existsSync(mapPath('/evil.sh')), false)
})

await check('HTTP 上传 sha256 不一致：500 且目标不存在', async () => {
  const response = await fetch(
    `${base}/upload?path=${q('remote:boxa:/tmp')}&name=${q('校验失败-http.txt')}&sha256=${'0'.repeat(64)}`,
    { method: 'POST', body: Buffer.from('mismatch') },
  )
  assert.strictEqual(response.status, 500)
  assert.strictEqual((await response.json()).code, 'FS_CHECKSUM_MISMATCH')
  assert.strictEqual(fs.existsSync(mapPath('/tmp/校验失败-http.txt')), false)
})

await check('HTTP /hash 返回与 node:crypto 一致的摘要', async () => {
  const response = await fetch(`${base}/hash?path=${q('remote:boxa:/tmp/校验.txt')}`)
  assert.strictEqual(response.status, 200)
  const json = await response.json()
  const expected = crypto.createHash('sha256').update('checksum payload').digest('hex')
  assert.strictEqual(json.sha256, expected)
  assert.strictEqual(json.cacheHit, false)

  const again = await fetch(`${base}/hash?path=${q('remote:boxa:/tmp/校验.txt')}`)
  assert.strictEqual((await again.json()).cacheHit, true)
})

await check('HTTP 目录打包：tar.gz 可解包，符号链接被跳过', async () => {
  const response = await fetch(`${base}/download?path=${q('remote:boxa:/tmp/tree')}&archive=1`)
  assert.strictEqual(response.status, 200)
  assert.strictEqual(response.headers.get('content-type'), 'application/gzip')
  assert.strictEqual(response.headers.get('x-archive-files'), '2')
  assert.strictEqual(response.headers.get('x-archive-skipped'), '1')
  const buffer = Buffer.from(await response.arrayBuffer())
  const entries = parseTar(zlib.gunzipSync(buffer))
  assert.deepStrictEqual(entries.map((entry) => entry.name), ['tree/', 'tree/a.txt', 'tree/sub/', 'tree/sub/b.txt'])
  assert.deepStrictEqual(
    entries.filter((entry) => entry.type === '0').map((entry) => entry.content),
    ['hello', '世界'],
  )
})

await new Promise((resolve) => httpServer.close(resolve))
pool.dispose()
server.close()
fs.rmSync(root, { recursive: true, force: true })
console.log(`\n== 假 SFTP 真实链路：${failed === 0 ? '全部通过' : failed + ' 项失败'}`)
if (failed > 0) process.exitCode = 1
