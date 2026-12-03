#!/usr/bin/env node
/**
 * 文件面板「预览」宿主侧契约回归（不需要真实 SSH / 浏览器）。
 *
 * 校验：
 *   - POST /preview 把远端字节落到工作区缓存并返回 hostPath
 *   - 缓存文件名带短哈希、非法字符被替换（防目录穿越）
 *   - 目录 / 不存在 / 超限三种拒绝路径返回正确错误码
 *
 * 运行：node verify/fs-preview-test.mjs
 */
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { registerFsApi } from '../lib/fs-api.js'

let passed = 0
const failures = []

async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n    ${error?.message ?? error}`)
  }
}

function makeRemoteFs(options = {}) {
  const calls = []
  const backend = {
    async resolve(p) {
      return { targetKey: `remote+boxa://${p}`, displayPath: `remote:boxa:${p}` }
    },
    async stat() {
      if (options.statMissing === true) return undefined
      return {
        type: options.type ?? 'file',
        version: 'v1',
        size: options.size ?? 15,
      }
    },
    async readBytes(p) {
      calls.push(['readBytes', p])
      return options.bytes ?? Buffer.from('hello preview')
    },
  }
  return {
    calls,
    aliases: () => ['boxa'],
    backendOf: (alias) => {
      assert.equal(alias, 'boxa')
      return backend
    },
    copyBetween: async () => {},
    probe: async () => 'ok',
    registerRemote() {},
    unregisterRemote() {},
    dispose() {},
  }
}

/** 假的 webCtx：收集路由处理函数。 */
function makeServer(remoteFs) {
  const routes = new Map()
  const disposers = []
  const webCtx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    webServer: {
      register({ path, handler }) {
        routes.set(path, handler)
        return () => routes.delete(path)
      },
    },
  }
  registerFsApi(webCtx, { remoteFs, remotesFile: '/tmp/remotes.json' })
  return { routes }
}

/** 调用路由，等 res.end 后返回 { status, body }。 */
function call(handler, method, url, body) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter()
    req.method = method
    req.url = url
    const res = {
      status: 0,
      headers: {},
      chunks: [],
      writeHead(status, headers) {
        this.status = status
        this.headers = headers ?? {}
      },
      end(chunk) {
        if (chunk !== undefined) this.chunks.push(Buffer.from(chunk))
        let parsed
        try {
          parsed = JSON.parse(Buffer.concat(this.chunks).toString('utf8'))
        } catch {
          parsed = undefined
        }
        resolve({ status: this.status, body: parsed })
      },
    }
    try {
      handler(req, res)
    } catch (error) {
      reject(error)
      return
    }
    queueMicrotask(() => {
      if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
    })
  })
}

const PREFIX = '/__dsh-terminal-workbench/fs'

/* 预览缓存固定在 ~/.dsh/cache/twb-preview（不随进程 cwd 变）。 */
const PREVIEW_ROOT = path.join(os.homedir(), '.dsh', 'cache', 'twb-preview')

console.log('\n文件预览（宿主侧）')

await check('POST /preview 落盘到工作区缓存并返回 hostPath', async () => {
  const fake = makeRemoteFs()
  const { routes } = makeServer(fake)
  const result = await call(routes.get(`${PREFIX}/preview`), 'POST', `${PREFIX}/preview`, {
    path: 'remote:boxa:/srv/notes.md',
  })
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.ok(result.body.hostPath.startsWith(PREVIEW_ROOT), result.body.hostPath)
  assert.equal(fs.readFileSync(result.body.hostPath, 'utf8'), 'hello preview')
  assert.equal(result.body.size, 13)
})

await check('缓存文件名保留原名并带短哈希前缀', async () => {
  const fake = makeRemoteFs()
  const { routes } = makeServer(fake)
  const result = await call(routes.get(`${PREFIX}/preview`), 'POST', `${PREFIX}/preview`, {
    path: 'remote:boxa:/srv/notes.md',
  })
  const base = path.basename(result.body.hostPath)
  assert.ok(/^[0-9a-f]{10}-notes\.md$/.test(base), base)
})

await check('文件名里的路径分隔与非法字符被替换', async () => {
  const fake = makeRemoteFs()
  const { routes } = makeServer(fake)
  const result = await call(routes.get(`${PREFIX}/preview`), 'POST', `${PREFIX}/preview`, {
    path: 'remote:boxa:/srv/a;b$c.txt',
  })
  const base = path.basename(result.body.hostPath)
  assert.ok(!base.includes(';') && !base.includes('$'), base)
  assert.ok(base.endsWith('.txt'), base)
})

await check('目录不是文件：400 FS_NOT_REGULAR_FILE', async () => {
  const fake = makeRemoteFs({ type: 'directory' })
  const { routes } = makeServer(fake)
  const result = await call(routes.get(`${PREFIX}/preview`), 'POST', `${PREFIX}/preview`, {
    path: 'remote:boxa:/srv',
  })
  assert.equal(result.status, 400)
  assert.equal(result.body.code, 'FS_NOT_REGULAR_FILE')
})

await check('文件不存在：404 FS_NOT_FOUND', async () => {
  const fake = makeRemoteFs({ statMissing: true })
  const { routes } = makeServer(fake)
  const result = await call(routes.get(`${PREFIX}/preview`), 'POST', `${PREFIX}/preview`, {
    path: 'remote:boxa:/srv/nope.md',
  })
  assert.equal(result.status, 404)
  assert.equal(result.body.code, 'FS_NOT_FOUND')
})

await check('超过 64MB：413 FS_TOO_LARGE', async () => {
  const fake = makeRemoteFs({ size: 65 * 1024 * 1024 })
  const { routes } = makeServer(fake)
  const result = await call(routes.get(`${PREFIX}/preview`), 'POST', `${PREFIX}/preview`, {
    path: 'remote:boxa:/srv/big.bin',
  })
  assert.equal(result.status, 413)
  assert.equal(result.body.code, 'FS_TOO_LARGE')
})

await check('路径写法不合法：400 FS_INVALID_ARGUMENT', async () => {
  const fake = makeRemoteFs()
  const { routes } = makeServer(fake)
  const result = await call(routes.get(`${PREFIX}/preview`), 'POST', `${PREFIX}/preview`, {
    path: '/srv/notes.md',
  })
  assert.equal(result.status, 400)
  assert.equal(result.body.code, 'FS_INVALID_ARGUMENT')
})

/* 清理：缓存目录可随时重建，测试产物直接删掉。 */
fs.rmSync(PREVIEW_ROOT, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  for (const { name, error } of failures) {
    console.error(error?.stack ?? error)
  }
  process.exitCode = 1
}
