/**
 * dsh-terminal-workbench — 增量 SHA-256（浏览器端用，宿主用 node:crypto）。
 *
 * 为什么自己写：WebCrypto 的 `crypto.subtle.digest` 只支持一次性传完整
 * buffer，大文件要么整读进内存、要么不能算。上传校验需要边读边算，
 * 所以这里实现一个纯 JS 的增量版本，零依赖、可在 Node 里单测。
 *
 * 性能约 50–100 MB/s；调用方对超过 MAX_VERIFY_BYTES 的文件跳过本地哈希。
 *
 * @module dsh-terminal-workbench/core/fs-checksum
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

const INIT = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]

function rotr(value, bits) {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0
}

/** 32 字节摘要 → 64 位小写 hex。 */
export function toHex(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

/** 是否形如 SHA-256 hex（大小写都收，比较前统一小写）。 */
export function isSha256Hex(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)
}

/** 摘要前 n 位，给状态栏显示；不用于安全比较。 */
export function shortHash(hex, n = 12) {
  const text = String(hex ?? '')
  const take = Number.isFinite(Number(n)) ? Math.max(0, Math.floor(Number(n))) : 12
  return text.slice(0, take)
}

/** 常量时间比较没必要（这里不是密码学场景），但统一大小写能少一类误报。 */
export function hashEquals(a, b) {
  return String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase()
}

/**
 * 创建增量 SHA-256。
 *
 * @returns {{update: (chunk: Uint8Array|ArrayBuffer|number[]) => void, digest: () => string, reset: () => void}}
 */
export function createSha256() {
  const buffer = new Uint8Array(64)
  const words = new Uint32Array(64)
  let h0 = INIT[0]
  let h1 = INIT[1]
  let h2 = INIT[2]
  let h3 = INIT[3]
  let h4 = INIT[4]
  let h5 = INIT[5]
  let h6 = INIT[6]
  let h7 = INIT[7]
  let bufferLen = 0
  let totalLen = 0
  let finished = false
  let cached = ''

  function processBlock(block) {
    for (let i = 0; i < 16; i += 1) {
      const j = i * 4
      words[i] = ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0
    }
    for (let i = 16; i < 64; i += 1) {
      const x = words[i - 15]
      const y = words[i - 2]
      const s0 = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0
      const s1 = (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) >>> 0
      words[i] = (words[i - 16] + s0 + words[i - 7] + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0
      const ch = ((e & f) ^ (~e & g)) >>> 0
      const temp1 = (h + s1 + ch + K[i] + words[i]) >>> 0
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0
      const temp2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  function update(chunk) {
    if (finished) throw new Error('SHA-256 摘要已结束，不能再 update')
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
    if (bytes.length === 0) return
    totalLen += bytes.length
    let offset = 0
    if (bufferLen > 0) {
      const take = Math.min(64 - bufferLen, bytes.length)
      buffer.set(bytes.subarray(0, take), bufferLen)
      bufferLen += take
      offset += take
      if (bufferLen === 64) {
        processBlock(buffer)
        bufferLen = 0
      }
    }
    while (offset + 64 <= bytes.length) {
      processBlock(bytes.subarray(offset, offset + 64))
      offset += 64
    }
    if (offset < bytes.length) {
      buffer.set(bytes.subarray(offset), 0)
      bufferLen = bytes.length - offset
    }
  }

  function digest() {
    if (finished) return cached
    /* 64 位大端 bit 长度：totalLen*8 的高 32 位 = totalLen / 2^29。 */
    const bitLenHi = Math.floor(totalLen / 0x20000000)
    const bitLenLo = (totalLen * 8) >>> 0
    const padLen = bufferLen < 56 ? 56 - bufferLen : 120 - bufferLen
    const tail = new Uint8Array(padLen + 8)
    tail[0] = 0x80
    for (let i = 0; i < 4; i += 1) {
      tail[padLen + i] = (bitLenHi >>> (24 - i * 8)) & 0xff
      tail[padLen + 4 + i] = (bitLenLo >>> (24 - i * 8)) & 0xff
    }
    update(tail)
    finished = true
    const out = new Uint8Array(32)
    const state = [h0, h1, h2, h3, h4, h5, h6, h7]
    for (let i = 0; i < 8; i += 1) {
      out[i * 4] = (state[i] >>> 24) & 0xff
      out[i * 4 + 1] = (state[i] >>> 16) & 0xff
      out[i * 4 + 2] = (state[i] >>> 8) & 0xff
      out[i * 4 + 3] = state[i] & 0xff
    }
    cached = toHex(out)
    return cached
  }

  function reset() {
    h0 = INIT[0]
    h1 = INIT[1]
    h2 = INIT[2]
    h3 = INIT[3]
    h4 = INIT[4]
    h5 = INIT[5]
    h6 = INIT[6]
    h7 = INIT[7]
    bufferLen = 0
    totalLen = 0
    finished = false
    cached = ''
  }

  return { update, digest, reset }
}
