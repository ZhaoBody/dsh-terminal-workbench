import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'

const KEYS = ['protocol', 'host', 'port', 'username', 'password', 'loginPrompt', 'passwordPrompt', 'txLineEnding', 'timeout']
const MESSAGES = {
  INVALID_CONFIG: 'Invalid connection lease configuration',
  INVALID_OWNER: 'Invalid connection lease owner',
  INVALID_OPTIONS: 'Invalid Telnet connection options',
  UNAVAILABLE: 'Connection reference unavailable',
  CAPACITY: 'Connection lease capacity reached',
  DISPOSED: 'Connection lease store disposed',
  DEPENDENCY: 'Connection lease dependency failed',
}
function fail(code) { return Object.assign(new Error(MESSAGES[code]), { code }) }

// 普通 JSON 记录限定已知键，拒绝访问器、符号与污染原型，不运行输入 getter。
function record(input, keys, code) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail(code)
    const proto = Object.getPrototypeOf(input)
    if (proto !== null && proto !== Object.prototype) throw fail(code)
    const output = Object.create(null)
    for (const key of Reflect.ownKeys(input)) {
      if (typeof key !== 'string' || !keys.includes(key)) throw fail(code)
      const descriptor = Object.getOwnPropertyDescriptor(input, key)
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) throw fail(code)
      output[key] = descriptor.value
    }
    return output
  } catch { throw fail(code) }
}
function integer(value, low, high, code) {
  if (!Number.isSafeInteger(value) || value < low || value > high) throw fail(code)
  return value
}
function text(value, max, code, empty = true) {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.length) || /[\u0000-\u001f\u007f]/.test(value)) throw fail(code)
  return value
}
function identity(owner) {
  const data = record(owner, ['sessionId', 'principalId'], 'INVALID_OWNER')
  return { sessionId: text(data.sessionId, 256, 'INVALID_OWNER', false), principalId: text(data.principalId, 256, 'INVALID_OWNER', false) }
}

/** 严格 Telnet Schema：仅复制已验证 JSON 标量，异常不回显秘密和原正则。 */
export function validateTelnetOptions(input) {
  const data = record(input, KEYS, 'INVALID_OPTIONS')
  if (Object.hasOwn(data, 'protocol') && data.protocol !== 'telnet') throw fail('INVALID_OPTIONS')
  const host = text(data.host, 253, 'INVALID_OPTIONS', false)
  if (!isIP(host) && !host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))) throw fail('INVALID_OPTIONS')
  const result = { protocol: 'telnet', host, port: 23 }
  if (Object.hasOwn(data, 'port')) result.port = integer(data.port, 1, 65535, 'INVALID_OPTIONS')
  for (const key of ['username', 'password']) {
    if (Object.hasOwn(data, key)) result[key] = text(data[key], key === 'password' ? 4096 : 256, 'INVALID_OPTIONS')
  }
  for (const key of ['loginPrompt', 'passwordPrompt']) {
    if (!Object.hasOwn(data, key)) continue
    const pattern = text(data[key], 512, 'INVALID_OPTIONS')
    // 现有书签使用空提示符表示传输层默认值。
    if (pattern.trim() === '') continue
    // 两个内置默认表达式保持兼容；自定义仅接受纯字面量，防止合法但灾难回溯的正则。
    const defaults = ['(?:login|username)\\s*:\\s*$', 'password\\s*:\\s*$']
    if (!defaults.includes(pattern) && /[\\^$.*+?()[\]{}|]/.test(pattern)) throw fail('INVALID_OPTIONS')
    result[key] = pattern
  }
  if (Object.hasOwn(data, 'txLineEnding')) {
    if (!['cr', 'lf', 'crlf'].includes(data.txLineEnding)) throw fail('INVALID_OPTIONS')
    result.txLineEnding = data.txLineEnding
  }
  if (Object.hasOwn(data, 'timeout')) result.timeout = integer(data.timeout, 1, 300000, 'INVALID_OPTIONS')
  return result
}

/** 一次性凭据主模块；owner 只能来自可信认证 adapter，不能取请求体自报身份。 */
export class ConnectionLeases {
  #entries = new Map()
  #disposed = false
  #sequence = 0n
  #now
  #randomUUID
  #timers
  #timer = null
  #timerEpoch = 0
  #ttlMs
  #maxEntries
  #lastError = null
  #validateOptions

  get lastError() { return this.#lastError }
  constructor(config = {}, dependencies = {}) {
    const settings = record(config, ['ttlMs', 'maxEntries'], 'INVALID_CONFIG')
    this.#ttlMs = integer(Object.hasOwn(settings, 'ttlMs') ? settings.ttlMs : 60000, 1, 86400000, 'INVALID_CONFIG')
    this.#maxEntries = integer(Object.hasOwn(settings, 'maxEntries') ? settings.maxEntries : 128, 1, 65536, 'INVALID_CONFIG')
    const deps = record(dependencies, ['now', 'randomUUID', 'timers', 'validateOptions'], 'INVALID_CONFIG')
    if (Object.hasOwn(deps, 'validateOptions') && typeof deps.validateOptions !== 'function') throw fail('INVALID_CONFIG')
    this.#validateOptions = deps.validateOptions ?? validateTelnetOptions
    for (const key of ['now', 'randomUUID']) {
      if (Object.hasOwn(deps, key) && typeof deps[key] !== 'function') throw fail('INVALID_CONFIG')
    }
    const timers = Object.hasOwn(deps, 'timers') ? record(deps.timers, ['setTimeout', 'clearTimeout'], 'INVALID_CONFIG') : { setTimeout, clearTimeout }
    if (typeof timers.setTimeout !== 'function' || typeof timers.clearTimeout !== 'function') throw fail('INVALID_CONFIG')
    this.#timers = timers
    this.#now = deps.now ?? Date.now
    this.#randomUUID = deps.randomUUID ?? randomUUID
  }
  #time() {
    try { return integer(this.#now(), 0, Number.MAX_SAFE_INTEGER - this.#ttlMs, 'DEPENDENCY') }
    catch { throw fail('DEPENDENCY') }
  }
  #clearTimer() {
    this.#timerEpoch++
    if (this.#timer === null) return true
    const timer = this.#timer
    this.#timer = null
    try { this.#timers.clearTimeout(timer); return true }
    catch { return false }
  }
  #shutdown() {
    this.#entries.clear()
    this.#disposed = true
    this.#now = null
    this.#randomUUID = null
    return this.#clearTimer()
  }
  #sweep(now) {
    for (const [ref, entry] of this.#entries) if (entry.expiresAt <= now) this.#entries.delete(ref)
  }
  #schedule(now) {
    if (!this.#clearTimer()) {
      this.#lastError = fail('DEPENDENCY')
      this.#shutdown()
      throw this.#lastError
    }
    if (!this.#entries.size || this.#disposed) return
    let next = Infinity
    for (const entry of this.#entries.values()) next = Math.min(next, entry.expiresAt)
    const epoch = this.#timerEpoch
    try {
      // 全库仅一个到期 timer，空库或卸载时清理；避免静置后秘密无限常驻。
      this.#timer = this.#timers.setTimeout(() => {
        // 清理前已排队的回调不能改写后来注册的 timer。
        if (this.#disposed || epoch !== this.#timerEpoch) return
        this.#timer = null
        try {
          const time = this.#time()
          this.#sweep(time)
          this.#schedule(time)
        } catch {
          // 异步依赖失效则关闭兑换并清秘密，不向日志传播输入或异常。
          this.#lastError = fail('DEPENDENCY')
          this.#shutdown()
        }
      }, Math.max(1, next - now))
      this.#timer?.unref?.()
    } catch {
      this.#lastError = fail('DEPENDENCY')
      this.#shutdown()
      throw this.#lastError
    }
  }
  #ready() {
    if (this.#disposed) throw fail('DISPOSED')
    const now = this.#time()
    this.#sweep(now)
    return now
  }
  #matches(entry, owner) {
    return entry !== undefined && entry.owner.sessionId === owner.sessionId && entry.owner.principalId === owner.principalId
  }
  create(owner, options) {
    const now = this.#ready()
    const ownerKey = identity(owner)
    let validated
    try { validated = this.#validateOptions(options) }
    catch { throw fail('INVALID_OPTIONS') }
    if (!validated || !['telnet', 'ssh'].includes(validated.protocol) || typeof validated.host !== 'string' || !Number.isSafeInteger(validated.port)) throw fail('INVALID_OPTIONS')
    if (this.#entries.size >= this.#maxEntries) throw fail('CAPACITY')
    let uuid
    try { uuid = this.#randomUUID() } catch { throw fail('DEPENDENCY') }
    if (typeof uuid !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid)) throw fail('DEPENDENCY')
    // 后缀使测试注入的重复 UUID 也无法恢复已经消费的引用。
    const connectionRef = `${uuid}.${++this.#sequence}`
    const expiresAt = now + this.#ttlMs
    this.#entries.set(connectionRef, { owner: ownerKey, options: validated, expiresAt })
    this.#schedule(now)
    return { connectionRef, expiresAt, protocol: validated.protocol, host: validated.host, port: validated.port }
  }
  consume(owner, ref) {
    const now = this.#ready()
    const ownerKey = identity(owner)
    if (typeof ref !== 'string' || ref.length > 128) throw fail('UNAVAILABLE')
    const entry = this.#entries.get(ref)
    if (!this.#matches(entry, ownerKey)) throw fail('UNAVAILABLE')
    this.#entries.delete(ref)
    this.#schedule(now)
    return entry.options
  }
  revoke(owner, ref) {
    const now = this.#ready()
    const ownerKey = identity(owner)
    if (typeof ref !== 'string' || ref.length > 128) return false
    if (!this.#matches(this.#entries.get(ref), ownerKey)) return false
    this.#entries.delete(ref)
    this.#schedule(now)
    return true
  }
  disposeOwner(owner) {
    const now = this.#ready()
    const ownerKey = identity(owner)
    let removed = 0
    for (const [ref, entry] of this.#entries) {
      if (this.#matches(entry, ownerKey)) { this.#entries.delete(ref); removed++ }
    }
    this.#schedule(now)
    return removed
  }
  disposeProfile(owner, profileId, { allSessions = false } = {}) {
    const now = this.#ready()
    const ownerKey = identity(owner)
    if (typeof profileId !== 'string' || !profileId || profileId.length > 128 || typeof allSessions !== 'boolean') throw fail('INVALID_OPTIONS')
    let removed = 0
    for (const [ref, entry] of this.#entries) {
      const matchesOwner = allSessions ? entry.owner.principalId === ownerKey.principalId : this.#matches(entry, ownerKey)
      if (matchesOwner && entry.options.profileId === profileId) { this.#entries.delete(ref); removed++ }
    }
    this.#schedule(now)
    return removed
  }
  dispose() {
    if (this.#disposed) return
    if (!this.#shutdown()) {
      this.#lastError = fail('DEPENDENCY')
      throw this.#lastError
    }
  }
}
export function createConnectionLeases(config, dependencies) { return new ConnectionLeases(config, dependencies) }
