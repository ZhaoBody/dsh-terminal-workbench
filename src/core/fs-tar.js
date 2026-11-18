/**
 * dsh-terminal-workbench — 纯 JS tar 编码（宿主侧目录下载用）。
 *
 * 为什么不用第三方库：只需要写 ustar，读路径已经由 SFTP 负责；
 * 引入 tar-stream 会增加一个运行时依赖和一条供应链。这里只实现
 * 「写」这一半，流式友好：调用方先写 header，再逐块写文件内容，
 * 最后写 padding，不需要把整个文件读进内存。
 *
 * 兼容性：ustar + pax 扩展头（长路径）。GNU tar / bsdtar / 7-Zip 都能解。
 *
 * @module dsh-terminal-workbench/core/fs-tar
 */

const BLOCK = 512
const encoder = new TextEncoder()

function invalid(message) {
  const error = new Error(message)
  error.code = 'FS_INVALID_ARGUMENT'
  return error
}

function byteLength(text) {
  return encoder.encode(text).length
}

/** 按 UTF-8 字节截断，回退到字符边界，避免把中文切成半个码点。 */
function truncateToBytes(text, maxBytes) {
  const bytes = encoder.encode(text)
  if (bytes.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1
  return new TextDecoder().decode(bytes.subarray(0, end))
}

function writeText(target, offset, length, value) {
  const bytes = encoder.encode(String(value))
  target.set(bytes.subarray(0, length), offset)
}

/** 八进制数值字段：width-1 位数字 + NUL。 */
function writeOctal(target, offset, length, value) {
  const width = length - 1
  const text = Math.max(0, Math.floor(Number(value) || 0)).toString(8)
  const padded = text.length >= width ? text.slice(-width) : '0'.repeat(width - text.length) + text
  writeText(target, offset, width, padded)
  target[offset + width] = 0
}

function toSeconds(value) {
  if (value instanceof Date) return Math.floor(value.getTime() / 1000)
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : Math.floor(Date.now() / 1000)
}

/**
 * 清理 tar 条目名：去掉前导 `/`，拒绝 `..`、反斜杠与控制字符。
 * 归档路径必须是相对路径，否则解压时可能写到目标目录之外。
 */
export function sanitizeTarEntryName(name) {
  let value = String(name ?? '')
  if (value === '') throw invalid('tar 条目名不能为空')
  if (value.includes('\0') || /[\u0000-\u001f\u007f]/.test(value)) {
    throw invalid('tar 条目名不能包含控制字符')
  }
  if (value.includes('\\')) throw invalid('tar 条目名不能包含反斜杠')
  value = value.replace(/^\/+/, '')
  const segments = value.split('/').filter((segment) => segment !== '')
  if (segments.length === 0) throw invalid('tar 条目名不能是根目录')
  for (const segment of segments) {
    if (segment === '.' || segment === '..') throw invalid(`tar 条目名不能包含 . 或 ..：${name}`)
  }
  return segments.join('/')
}

/**
 * 尝试拆成 ustar 的 name(100) + prefix(155)。
 * 拆不出来返回 null，调用方改走 pax。
 */
function splitUstarName(name) {
  if (byteLength(name) <= 100) return { name, prefix: '' }
  /* 从右往左找斜杠：优先保留更长的 basename。 */
  for (let index = name.length - 1; index > 0; index -= 1) {
    if (name[index] !== '/') continue
    const prefix = name.slice(0, index)
    const base = name.slice(index + 1)
    if (base === '') continue
    if (byteLength(base) <= 100 && byteLength(prefix) <= 155) return { name: base, prefix }
  }
  return null
}

/** 构造 512 字节头。name/prefix 必须已经符合长度限制。 */
function buildHeader({ name, prefix = '', size = 0, mtime, mode, type }) {
  const header = new Uint8Array(BLOCK)
  writeText(header, 0, 100, name)
  writeOctal(header, 100, 8, mode ?? (type === '5' ? 0o755 : 0o644))
  writeOctal(header, 108, 8, 0) // uid
  writeOctal(header, 116, 8, 0) // gid
  writeOctal(header, 124, 12, size)
  writeOctal(header, 136, 12, toSeconds(mtime))
  /* chksum 先填 8 个空格再累加，这是 tar 规范规定的算法。 */
  header.fill(0x20, 148, 156)
  header[156] = String(type ?? '0').charCodeAt(0)
  writeText(header, 257, 6, 'ustar')
  header[262] = 0
  writeText(header, 263, 2, '00')
  writeOctal(header, 329, 8, 0) // devmajor
  writeOctal(header, 337, 8, 0) // devminor
  if (prefix !== '') writeText(header, 345, 155, prefix)
  let sum = 0
  for (let i = 0; i < BLOCK; i += 1) sum += header[i]
  const text = sum.toString(8).padStart(6, '0')
  writeText(header, 148, 6, text)
  header[154] = 0
  header[155] = 0x20
  return header
}

/**
 * pax 扩展记录：`<len> <key>=<value>\n`，len 是整条记录的字节数（含自身）。
 * 长度会随位数变化，所以要迭代到收敛。
 */
export function paxRecord(key, value) {
  const body = ` ${key}=${String(value)}\n`
  let len = byteLength(body) + 1
  for (let i = 0; i < 8; i += 1) {
    const next = byteLength(String(len) + body)
    if (next === len) break
    len = next
  }
  return encoder.encode(String(len) + body)
}

function paddingFor(size) {
  const rem = Math.max(0, Math.floor(Number(size) || 0)) % BLOCK
  return new Uint8Array(rem === 0 ? 0 : BLOCK - rem)
}

function concat(parts) {
  let total = 0
  for (const part of parts) total += part.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** 长名字：pax 头（type x）+ 数据 + padding + 真实头。 */
function longNameHeader({ name, size, mtime, mode, type }) {
  const record = paxRecord('path', name)
  const paxName = `PaxHeader/${truncateToBytes(name.split('/').pop() ?? 'entry', 80)}`
  const paxHeader = buildHeader({
    name: truncateToBytes(paxName, 100),
    size: record.length,
    mtime,
    mode: 0o644,
    type: 'x',
  })
  const realName = truncateToBytes(name.split('/').pop() ?? 'entry', 100)
  const realHeader = buildHeader({ name: realName, size, mtime, mode, type })
  return concat([paxHeader, record, paddingFor(record.length), realHeader])
}

/** 文件条目头（含长路径的 pax 扩展）。返回 512 的整数倍。 */
export function tarFileHeader({ name, size = 0, mtime, mode }) {
  const clean = sanitizeTarEntryName(name)
  const split = splitUstarName(clean)
  if (split !== null) {
    return buildHeader({ name: split.name, prefix: split.prefix, size, mtime, mode: mode ?? 0o644, type: '0' })
  }
  return longNameHeader({ name: clean, size, mtime, mode: mode ?? 0o644, type: '0' })
}

/** 目录条目头。名字统一补尾斜杠，size 固定 0。 */
export function tarDirectoryHeader({ name, mtime, mode }) {
  const clean = sanitizeTarEntryName(name)
  const withSlash = `${clean}/`
  const split = splitUstarName(withSlash)
  if (split !== null) {
    return buildHeader({ name: split.name, prefix: split.prefix, size: 0, mtime, mode: mode ?? 0o755, type: '5' })
  }
  return longNameHeader({ name: withSlash, size: 0, mtime, mode: mode ?? 0o755, type: '5' })
}

/** 文件内容之后的补零；size 已是 512 的倍数时返回空数组。 */
export function tarPadding(size) {
  return paddingFor(size)
}

/** 归档结束：两个全零块。 */
export function tarEnd() {
  return new Uint8Array(BLOCK * 2)
}

/**
 * 便捷封装：调用方按 header → 内容 → padding 的顺序写流。
 * 单独导出纯函数是为了测试能逐段断言。
 */
export function createTarWriter() {
  return {
    fileHeader: tarFileHeader,
    directoryHeader: tarDirectoryHeader,
    padding: tarPadding,
    end: tarEnd,
  }
}
