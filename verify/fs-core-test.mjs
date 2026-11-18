#!/usr/bin/env node
/**
 * src/core/fs-* 纯逻辑回归。
 *
 * 这些模块同时被宿主（lib/）和浏览器 chunk（src/fs-panel.js）使用，
 * 出错的表现是「面板点进去目录越走越歪」「分页漏项」「重试风暴」，
 * 必须在纯函数层逐条钉死，不依赖 SSH / 浏览器。
 *
 * 运行：node verify/fs-core-test.mjs
 */
import assert from 'node:assert'
import {
  normalizePosixPath,
  joinPosixPath,
  dirnamePosixPath,
  basenamePosixPath,
  relativePosixPath,
  isSubPath,
  parseRemotePath,
  makeRemotePath,
  safeUploadName,
  validateRelativePath,
  contentDisposition,
} from '../src/core/fs-path.js'
import { formatSize, formatCount, sortEntries, iconOf } from '../src/core/fs-format.js'
import { classifyFsError, classifyHttpStatus, isRetryableError } from '../src/core/fs-errors.js'
import {
  planUpload,
  backoffDelay,
  nextRetry,
  createRetryState,
  pageWindow,
  mergePage,
  summarizeBatch,
} from '../src/core/fs-transfer.js'
import { createSha256, isSha256Hex, shortHash, hashEquals } from '../src/core/fs-checksum.js'
import {
  tarFileHeader,
  tarDirectoryHeader,
  tarPadding,
  tarEnd,
  paxRecord,
  sanitizeTarEntryName,
} from '../src/core/fs-tar.js'

let passed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n    ${error?.message ?? error}`)
  }
}

function throwsCode(fn, code) {
  assert.throws(fn, (error) => error?.code === code)
}

console.log('\n[1] fs-path')

await test('normalizePosixPath 折叠 . / .. / 重复斜杠', () => {
  assert.strictEqual(normalizePosixPath('/a//b/./c/../d'), '/a/b/d')
  assert.strictEqual(normalizePosixPath('/a/b/'), '/a/b')
  assert.strictEqual(normalizePosixPath('a/../b'), 'b')
  assert.strictEqual(normalizePosixPath(''), '/')
  assert.strictEqual(normalizePosixPath('/'), '/')
})

await test('normalizePosixPath 的 .. 不越过根', () => {
  assert.strictEqual(normalizePosixPath('/../x'), '/x')
  assert.strictEqual(normalizePosixPath('../x'), 'x')
})

await test('join / dirname / basename 处理根目录不产生 //', () => {
  assert.strictEqual(joinPosixPath('/', 'a'), '/a')
  assert.strictEqual(joinPosixPath('/a', 'b'), '/a/b')
  assert.strictEqual(joinPosixPath('/a/', 'b'), '/a/b')
  assert.strictEqual(joinPosixPath('/a', ''), '/a')
  assert.strictEqual(dirnamePosixPath('/a/b'), '/a')
  assert.strictEqual(dirnamePosixPath('/a'), '/')
  assert.strictEqual(dirnamePosixPath('/'), '/')
  assert.strictEqual(basenamePosixPath('/a/b'), 'b')
  assert.strictEqual(basenamePosixPath('/'), '/')
})

await test('relativePosixPath / isSubPath 按路径段判断', () => {
  assert.strictEqual(relativePosixPath('/a', '/a/b/c'), 'b/c')
  assert.strictEqual(relativePosixPath('/a', '/a'), '')
  assert.strictEqual(relativePosixPath('/a', '/b/c'), null)
  assert.strictEqual(isSubPath('/a', '/a/b'), true)
  assert.strictEqual(isSubPath('/a', '/ab'), false)
  assert.strictEqual(isSubPath('/', '/anything'), true)
})

await test('parseRemotePath 接受中文别名，拒绝空路径与普通路径', () => {
  assert.deepStrictEqual(parseRemotePath('remote:车 A:/tmp/日志'), { alias: '车 A', path: '/tmp/日志' })
  assert.strictEqual(parseRemotePath('remote:boxa:'), null)
  assert.strictEqual(parseRemotePath('/tmp/a'), null)
  assert.strictEqual(parseRemotePath(null), null)
})

await test('makeRemotePath 补前导斜杠，空别名返回空串', () => {
  assert.strictEqual(makeRemotePath('boxa', 'tmp'), 'remote:boxa:/tmp')
  assert.strictEqual(makeRemotePath('boxa', ''), 'remote:boxa:/')
  assert.strictEqual(makeRemotePath('', '/tmp'), '')
})

await test('safeUploadName 拒绝路径分隔符与控制字符', () => {
  assert.strictEqual(safeUploadName('a.txt'), 'a.txt')
  assert.strictEqual(safeUploadName('中文 名.log'), '中文 名.log')
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a\u0000b', 'a\nb']) {
    throwsCode(() => safeUploadName(bad), 'FS_INVALID_ARGUMENT')
  }
})

await test('validateRelativePath 拒绝绝对路径 / .. / 空段 / 超长段', () => {
  assert.deepStrictEqual(validateRelativePath('photos/a.jpg'), { ok: true })
  assert.strictEqual(validateRelativePath('/etc/passwd').ok, false)
  assert.strictEqual(validateRelativePath('photos/../../etc').ok, false)
  assert.strictEqual(validateRelativePath('photos//a.jpg').ok, false)
  assert.strictEqual(validateRelativePath('photos\\a.jpg').ok, false)
  assert.strictEqual(validateRelativePath('a'.repeat(256)).ok, false)
})

await test('contentDisposition 中文走 RFC 5987，引号被转义', () => {
  const header = contentDisposition('日志 "1".txt')
  assert.match(header, /filename="[^"]*"/)
  assert.match(header, /filename\*=UTF-8''/)
  assert.match(header, /%E6%97%A5%E5%BF%97/)
})

console.log('\n[2] fs-format')

await test('formatSize 用 1024 进制并跨阈值进位', () => {
  assert.strictEqual(formatSize(0), '0 B')
  assert.strictEqual(formatSize(1023), '1023 B')
  assert.strictEqual(formatSize(1024), '1.0 KB')
  assert.strictEqual(formatSize(1536), '1.5 KB')
  assert.strictEqual(formatSize(1048576), '1.0 MB')
  assert.strictEqual(formatSize(undefined), '')
})

await test('formatCount 带千分位', () => {
  assert.strictEqual(formatCount(1234), '1,234')
  assert.strictEqual(formatCount('x'), '0')
})

await test('sortEntries 目录优先、数字自然序、不改原数组', () => {
  const input = [
    { name: 'file10.txt', type: 'file' },
    { name: 'file2.txt', type: 'file' },
    { name: 'zdir', type: 'directory' },
    { name: 'adir', type: 'directory' },
  ]
  const sorted = sortEntries(input)
  assert.deepStrictEqual(sorted.map((entry) => entry.name), ['adir', 'zdir', 'file2.txt', 'file10.txt'])
  assert.strictEqual(input[0].name, 'file10.txt')
})

await test('iconOf 按类型与扩展名区分', () => {
  assert.strictEqual(iconOf({ type: 'directory', name: 'a' }), '▸')
  assert.strictEqual(iconOf({ type: 'file', name: 'a.png' }), '▣')
  assert.strictEqual(iconOf({ type: 'file', name: 'a.zip' }), '▤')
  assert.strictEqual(iconOf({ type: 'file', name: 'a.js' }), '⌗')
  assert.strictEqual(iconOf({ type: 'file', name: 'a.json' }), '⚙')
  assert.strictEqual(iconOf({ type: 'file', name: 'a.md' }), '≡')
  assert.strictEqual(iconOf({ type: 'file', name: 'a.bin' }), '·')
})

console.log('\n[3] fs-errors')

await test('常见错误码的 category / httpStatus / retryable', () => {
  const cases = [
    ['FS_NOT_FOUND', 'notfound', 404, false],
    ['FS_PERMISSION_DENIED', 'permission', 403, false],
    ['FS_EXISTS', 'conflict', 409, false],
    ['FS_DIR_NOT_EMPTY', 'conflict', 409, false],
    ['FS_INVALID_ARGUMENT', 'invalid', 400, false],
    ['FS_IO_ERROR', 'io', 500, true],
    ['FS_TIMEOUT', 'timeout', 504, true],
    ['FS_NETWORK', 'network', 502, true],
    ['FS_CHECKSUM_MISMATCH', 'checksum', 500, true],
    ['FS_TOO_MANY_FILES', 'tooLarge', 400, false],
  ]
  for (const [code, category, httpStatus, retryable] of cases) {
    const info = classifyFsError({ code, message: 'x' })
    assert.strictEqual(info.code, code)
    assert.strictEqual(info.category, category)
    assert.strictEqual(info.httpStatus, httpStatus)
    assert.strictEqual(info.retryable, retryable)
  }
})

await test('AbortError 与 TimeoutError 分开归类', () => {
  const abort = new Error('cancelled')
  abort.name = 'AbortError'
  assert.strictEqual(classifyFsError(abort).code, 'FS_CANCELLED')
  assert.strictEqual(classifyFsError(abort).retryable, false)
  const timeout = new Error('timed out')
  timeout.name = 'TimeoutError'
  assert.strictEqual(classifyFsError(timeout).code, 'FS_TIMEOUT')
  assert.strictEqual(classifyFsError(timeout).retryable, true)
})

await test('fetch 网络错误与 socket 断开归为 FS_NETWORK', () => {
  assert.strictEqual(classifyFsError(new TypeError('Failed to fetch')).code, 'FS_NETWORK')
  assert.strictEqual(classifyFsError(new Error('read ECONNRESET')).code, 'FS_NETWORK')
  assert.strictEqual(isRetryableError(new Error('socket hang up')), true)
})

await test('未知错误按 FS_IO_ERROR 处理但不自动重试', () => {
  const info = classifyFsError(new Error('boom'))
  assert.strictEqual(info.code, 'FS_IO_ERROR')
  assert.strictEqual(info.retryable, false)
})

await test('classifyHttpStatus 覆盖网关与限流', () => {
  assert.strictEqual(classifyHttpStatus(404), 'FS_NOT_FOUND')
  assert.strictEqual(classifyHttpStatus(409), 'FS_EXISTS')
  assert.strictEqual(classifyHttpStatus(503), 'FS_NETWORK')
  assert.strictEqual(classifyHttpStatus(504), 'FS_TIMEOUT')
  assert.strictEqual(classifyHttpStatus(418), 'FS_INVALID_ARGUMENT')
})

console.log('\n[4] fs-transfer')

await test('planUpload 单文件：没有根目录，直接落在当前目录', () => {
  const plan = planUpload([{ name: 'a.txt', size: 3 }])
  assert.strictEqual(plan.rootName, '')
  assert.deepStrictEqual(plan.directories, [])
  assert.strictEqual(plan.items.length, 1)
  assert.strictEqual(plan.items[0].dirRelative, '')
  assert.strictEqual(plan.items[0].name, 'a.txt')
  assert.strictEqual(plan.totalBytes, 3)
})

await test('planUpload 目录：根目录 + 子目录按深度排序', () => {
  const plan = planUpload([
    { name: 'a.jpg', size: 1, webkitRelativePath: 'photos/a.jpg' },
    { name: 'b.jpg', size: 2, webkitRelativePath: 'photos/sub/deep/b.jpg' },
    { name: 'c.jpg', size: 4, webkitRelativePath: 'photos/sub/c.jpg' },
  ])
  assert.strictEqual(plan.rootName, 'photos')
  assert.deepStrictEqual(plan.directories, ['photos', 'photos/sub', 'photos/sub/deep'])
  assert.deepStrictEqual(
    plan.items.map((item) => [item.dirRelative, item.name]),
    [
      ['', 'a.jpg'],
      ['sub/deep', 'b.jpg'],
      ['sub', 'c.jpg'],
    ],
  )
  assert.strictEqual(plan.totalBytes, 7)
})

await test('planUpload 拒绝 ../ 逃逸并记入 skipped', () => {
  const plan = planUpload([{ name: 'evil.txt', size: 1, webkitRelativePath: 'photos/../../evil.txt' }])
  assert.strictEqual(plan.items.length, 0)
  assert.strictEqual(plan.skipped.length, 1)
  assert.match(plan.skipped[0].reason, /\.\./)
})

await test('backoffDelay 指数增长、封顶与抖动范围', () => {
  const fixed = { rng: () => 0.5 }
  assert.strictEqual(backoffDelay(0, fixed), 500)
  assert.strictEqual(backoffDelay(1, fixed), 1000)
  assert.strictEqual(backoffDelay(2, fixed), 2000)
  assert.strictEqual(backoffDelay(10, fixed), 8000)
  assert.strictEqual(backoffDelay(0, { rng: () => 0 }), 400)
  assert.strictEqual(backoffDelay(0, { rng: () => 1 }), 600)
})

await test('nextRetry：不可重试直接 fail，可重试按次数放行', () => {
  const state = createRetryState(2)
  const blocked = nextRetry(state, { code: 'FS_PERMISSION_DENIED', message: 'denied' })
  assert.strictEqual(blocked.action, 'fail')

  const first = nextRetry(state, { code: 'FS_IO_ERROR', message: 'io' }, { rng: () => 0.5 })
  assert.strictEqual(first.action, 'retry')
  assert.strictEqual(first.attempt, 1)
  assert.strictEqual(first.delayMs, 500)

  const second = nextRetry({ attempt: 2, maxAttempts: 2 }, { code: 'FS_IO_ERROR', message: 'io' })
  assert.strictEqual(second.action, 'fail')
  assert.match(second.reason, /重试次数/)
})

await test('pageWindow 边界：越界、limit=0、上限钳制', () => {
  assert.deepStrictEqual(pageWindow(10, 0, 3), { offset: 0, limit: 3, count: 3, hasMore: true, nextOffset: 3 })
  assert.deepStrictEqual(pageWindow(10, 10, 3), { offset: 10, limit: 3, count: 0, hasMore: false, nextOffset: 10 })
  assert.deepStrictEqual(pageWindow(10, 99, 3), { offset: 10, limit: 3, count: 0, hasMore: false, nextOffset: 10 })
  assert.strictEqual(pageWindow(10, 0, 0).count, 10)
  assert.strictEqual(pageWindow(5000, 0, 9999, { maxLimit: 1000 }).limit, 1000)
})

await test('mergePage 按 name 去重并保持顺序', () => {
  const merged = mergePage([{ name: 'a' }, { name: 'b' }], [{ name: 'b' }, { name: 'c' }])
  assert.deepStrictEqual(merged.map((entry) => entry.name), ['a', 'b', 'c'])
})

await test('summarizeBatch 统计各状态与已完成字节', () => {
  const summary = summarizeBatch([
    { status: 'done', size: 3 },
    { status: 'done', size: 4 },
    { status: 'failed', size: 5 },
    { status: 'skipped', size: 6 },
    { status: 'uploading', size: 7 },
  ])
  assert.deepStrictEqual(summary, { done: 2, failed: 1, skipped: 1, pending: 1, bytes: 7 })
})

console.log('\n[5] fs-checksum')

await test('SHA-256 标准向量', () => {
  const enc = new TextEncoder()
  const digest = (text) => {
    const hash = createSha256()
    hash.update(enc.encode(text))
    return hash.digest()
  }
  assert.strictEqual(digest(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  assert.strictEqual(digest('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

await test('SHA-256 分块与一次 update 结果一致', () => {
  const data = new Uint8Array(100000)
  for (let i = 0; i < data.length; i += 1) data[i] = i % 251
  const once = createSha256()
  once.update(data)
  const chunked = createSha256()
  for (let offset = 0; offset < data.length; offset += 777) {
    chunked.update(data.subarray(offset, Math.min(offset + 777, data.length)))
  }
  assert.strictEqual(chunked.digest(), once.digest())
})

await test('digest 之后拒绝 update，reset 可复用', () => {
  const hash = createSha256()
  hash.update(new TextEncoder().encode('abc'))
  const first = hash.digest()
  assert.throws(() => hash.update(new Uint8Array([1])), /已结束/)
  hash.reset()
  hash.update(new TextEncoder().encode('abc'))
  assert.strictEqual(hash.digest(), first)
})

await test('isSha256Hex / shortHash / hashEquals', () => {
  const hex = 'a'.repeat(64)
  assert.strictEqual(isSha256Hex(hex), true)
  assert.strictEqual(isSha256Hex('A'.repeat(64)), true)
  assert.strictEqual(isSha256Hex('a'.repeat(63)), false)
  assert.strictEqual(shortHash(hex, 12), 'a'.repeat(12))
  assert.strictEqual(hashEquals('ABC', 'abc'), true)
})

console.log('\n[6] fs-tar')

function parseOctal(header, offset, length) {
  let text = ''
  for (let i = offset; i < offset + length; i += 1) {
    const ch = header[i]
    if (ch === 0 || ch === 0x20) break
    text += String.fromCharCode(ch)
  }
  return text === '' ? 0 : parseInt(text, 8)
}

function headerChecksumValid(header) {
  const copy = header.slice()
  copy.fill(0x20, 148, 156)
  let sum = 0
  for (const byte of copy) sum += byte
  return parseOctal(header, 148, 8) === sum
}

await test('tar 文件头 512 字节，ustar 魔数与校验和正确', () => {
  const header = tarFileHeader({ name: 'a.txt', size: 5, mtime: 1700000000 })
  assert.strictEqual(header.length, 512)
  assert.strictEqual(String.fromCharCode(...header.subarray(257, 262)), 'ustar')
  assert.strictEqual(header[156], '0'.charCodeAt(0))
  assert.strictEqual(parseOctal(header, 124, 12), 5)
  assert.strictEqual(headerChecksumValid(header), true)
})

await test('tar 目录头 type=5 且名字补尾斜杠', () => {
  const header = tarDirectoryHeader({ name: 'photos', mtime: 1700000000 })
  assert.strictEqual(header[156], '5'.charCodeAt(0))
  assert.strictEqual(String.fromCharCode(...header.subarray(0, 7)), 'photos/')
  assert.strictEqual(parseOctal(header, 124, 12), 0)
})

await test('tar 长路径走 pax 扩展头', () => {
  /* 每段 8 个汉字（24 字节）+ 斜杠，12 段约 300 字节：
     既超过 name 的 100，也超过 prefix 的 155，必须走 pax。 */
  const long = `${'超长目录名称片段/'.repeat(12)}x.txt`
  const header = tarFileHeader({ name: long, size: 1, mtime: 1700000000 })
  assert.ok(header.length > 512)
  assert.strictEqual(header[156], 'x'.charCodeAt(0))
  const text = new TextDecoder().decode(header)
  assert.match(text, /PaxHeader\//)
  assert.match(text, /path=/)
})

await test('paxRecord 的 length 字段自洽', () => {
  const record = paxRecord('path', 'x'.repeat(300))
  const text = new TextDecoder().decode(record)
  const match = /^(\d+) /.exec(text)
  assert.ok(match)
  assert.strictEqual(Number(match[1]), record.length)
  assert.ok(text.endsWith('\n'))
})

await test('tarPadding / tarEnd 块对齐', () => {
  assert.strictEqual(tarPadding(0).length, 0)
  assert.strictEqual(tarPadding(1).length, 511)
  assert.strictEqual(tarPadding(512).length, 0)
  assert.strictEqual(tarEnd().length, 1024)
  assert.ok(tarEnd().every((byte) => byte === 0))
})

await test('sanitizeTarEntryName 去掉前导斜杠并拒绝 ..', () => {
  assert.strictEqual(sanitizeTarEntryName('/a/b'), 'a/b')
  assert.strictEqual(sanitizeTarEntryName('a//b/'), 'a/b')
  assert.throws(() => sanitizeTarEntryName('a/../b'), /\.\./)
  assert.throws(() => sanitizeTarEntryName('a\\b'), /反斜杠/)
  assert.throws(() => sanitizeTarEntryName('a\nb'), /控制字符/)
})

console.log(`\n通过 ${passed} / ${passed + failures.length}`)
if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`\n[FAIL] ${failure.name}\n${failure.error?.stack ?? failure.error}`)
  }
  process.exitCode = 1
}
