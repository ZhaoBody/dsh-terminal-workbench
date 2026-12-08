import { createHash } from 'node:crypto'

const errors = new WeakSet()
function fail(code) {
  const error = Object.assign(new Error(`Connection credentials: ${code}`), { code })
  errors.add(error)
  return error
}
function fields(input, allowed, code) {
  try {
    if (!input || typeof input !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(input))) throw fail(code)
    const output = Object.create(null)
    for (const key of Reflect.ownKeys(input)) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key)
      if (typeof key !== 'string' || !allowed.includes(key) || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw fail(code)
      output[key] = descriptor.value
    }
    return output
  } catch { throw fail(code) }
}
function identity(input) {
  const owner = fields(input, ['sessionId', 'principalId'], 'INVALID_OWNER')
  if (owner.principalId !== 'owner' || typeof owner.sessionId !== 'string' || !owner.sessionId.length || owner.sessionId.length > 256 || /[\u0000-\u001f\u007f]/.test(owner.sessionId)) throw fail('INVALID_OWNER')
  return JSON.stringify([owner.sessionId, owner.principalId])
}
function profile(value) {
  if (typeof value !== 'string' || !(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value) || /^bm-[\w.-]{1,128}$/.test(value))) throw fail('INVALID_OPTIONS')
  return value
}
function revision(value, code) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) throw fail(code)
  return value
}
function password(value, code) {
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000\r\n]/.test(value)) throw fail(code)
  return value
}
function digest(id) { return createHash('sha256').update(id).digest('hex') }
function key(id) { return `terminal-workbench/profile-${digest(id)}` }
function view(profileId, policy, configured, value) {
  return { profileId, credentialRef: `twb:${digest(profileId)}`, policy, configured, revision: value }
}
function stored(record, id) {
  if (record === undefined) return undefined
  const data = fields(record, ['kind', 'payload'], 'INVALID_RECORD')
  const payload = fields(data.payload, ['version', 'profileId', 'revision', 'principalId', 'password', 'policy'], 'INVALID_RECORD')
  if (data.kind !== 'grant' || payload.version !== 2 || payload.profileId !== id || payload.principalId !== 'owner') throw fail('INVALID_RECORD')
  revision(payload.revision, 'INVALID_RECORD')
  if (!payload.revision) throw fail('INVALID_RECORD')
  password(payload.password, 'INVALID_RECORD')
  if (payload.policy !== undefined && payload.policy !== 'revoked') throw fail('INVALID_RECORD')
  if (payload.policy === 'revoked' && payload.password !== '') throw fail('INVALID_RECORD')
  return payload
}
function grant(profileId, value, secret) {
  return { kind: 'grant', payload: { version: 2, profileId, revision: value, principalId: 'owner', password: secret, ...(secret === '' ? { policy: 'revoked' } : {}) } }
}

/** host 专用密码主模块：owner 必须由认证层提供，引用仅作展示，绝不作为授权。 */
export class ConnectionCredentials {
  #provider
  #now
  #sessions = new Map()
  #disposed = false
  #epoch = 0
  #pending = new Map()
  #queue = Promise.resolve()

  constructor(options = {}) {
    const config = fields(options, ['provider', 'now'], 'INVALID_CONFIG')
    this.#now = Object.hasOwn(config, 'now') ? config.now : Date.now
    if (typeof this.#now !== 'function') throw fail('INVALID_CONFIG')
    if (config.provider !== undefined && typeof config.provider !== 'function') this.#validateProvider(config.provider, 'INVALID_CONFIG')
    this.#provider = config.provider
  }
  #validateProvider(value, code) {
    try {
      if (!value || !['readRecord', 'modifyRecord', 'deleteRecord'].every(name => typeof value[name] === 'function')) throw fail(code)
      return value
    } catch { throw fail(code) }
  }
  #resolveProvider() {
    let value
    try { value = typeof this.#provider === 'function' ? this.#provider() : this.#provider }
    catch { throw fail('PROVIDER_FAILED') }
    return value === undefined ? undefined : this.#validateProvider(value, 'PROVIDER_FAILED')
  }
  #ready(epoch) {
    if (this.#disposed) throw fail('DISPOSED')
    if (epoch !== this.#epoch) throw fail('UNAVAILABLE')
  }
  #run(owner, action) {
    const epoch = this.#epoch
    let cancel
    const cancellation = new Promise((resolve, reject) => { cancel = reject })
    // 排队期间取消也必须立即被观察，防止未处理的拒绝。
    cancellation.catch(() => undefined)
    const token = { error: null, cancel(code) {
      if (this.error) return
      this.error = fail(code)
      cancel(this.error)
    } }
    let pending = this.#pending.get(owner)
    if (!pending) this.#pending.set(owner, pending = new Set())
    pending.add(token)
    const check = () => {
      this.#ready(epoch)
      if (token.error) throw token.error
    }
    const work = this.#queue.then(async () => {
      check()
      try {
        const time = this.#now()
        if (!Number.isSafeInteger(time) || time < 0) throw fail('DEPENDENCY')
      } catch { throw fail('DEPENDENCY') }
      return action(check, () => this.#resolveProvider())
    })
    // 超时包括排队等待；迟到的拒绝由 race 观察，迟到的回调由 check 拦截。
    const timer = setTimeout(() => token.cancel('PROVIDER_TIMEOUT'), 10000)
    const result = Promise.race([work, cancellation]).finally(() => {
      clearTimeout(timer)
      pending.delete(token)
      if (!pending.size && this.#pending.get(owner) === pending) this.#pending.delete(owner)
    })
    this.#queue = result.then(() => undefined, () => undefined)
    return result
  }
  async #call(provider, name, ...args) {
    if (!provider) throw fail('PROVIDER_UNAVAILABLE')
    try { return await provider[name](...args) }
    catch (error) { throw errors.has(error) ? error : fail('PROVIDER_FAILED') }
  }
  async #read(provider, id, check) {
    if (!provider) return undefined
    const result = await this.#call(provider, 'readRecord', key(id))
    check()
    return stored(result, id)
  }
  #local(owner, id) { return this.#sessions.get(owner)?.get(id) }
  #reserve(owner, id) {
    const entries = this.#sessions.get(owner)
    if (entries?.has(id)) return
    let count = 0
    for (const values of this.#sessions.values()) count += values.size
    if ((entries?.size ?? 0) >= 256 || count >= 4096) throw fail('CAPACITY')
  }
  #put(owner, id, entry) {
    let entries = this.#sessions.get(owner)
    if (!entries) this.#sessions.set(owner, entries = new Map())
    entries.set(id, entry)
  }
  #remove(owner, id) {
    const entries = this.#sessions.get(owner)
    entries?.delete(id)
    if (!entries?.size) this.#sessions.delete(owner)
  }
  async #replace(provider, id, previous, value, secret, check) {
    let invoked = false
    const result = await this.#call(provider, 'modifyRecord', key(id), async current => {
      check()
      const actual = stored(current, id)
      if ((actual?.revision ?? 0) !== (previous?.revision ?? 0)) throw fail('CONFLICT')
      invoked = true
      return grant(id, value, secret)
    })
    check()
    const committed = stored(result, id)
    if (!invoked || committed?.revision !== value || committed.password !== secret) throw fail('PROVIDER_FAILED')
  }
  async save(owner, options) {
    const ownerKey = identity(owner)
    const input = fields(options, ['profileId', 'policy', 'password', 'revision'], 'INVALID_OPTIONS')
    const id = profile(input.profileId)
    if (!['session', 'remember'].includes(input.policy)) throw fail('INVALID_OPTIONS')
    const secret = password(input.password, 'INVALID_OPTIONS')
    if (Object.hasOwn(input, 'revision')) revision(input.revision, 'INVALID_OPTIONS')
    return this.#run(ownerKey, async (check, resolveProvider) => {
      const provider = resolveProvider()
      if (input.policy === 'remember' && !provider) throw fail('PROVIDER_UNAVAILABLE')
      if (input.policy === 'session') this.#reserve(ownerKey, id)
      const previous = await this.#read(provider, id, check)
      const local = this.#local(ownerKey, id)
      const current = local?.revision ?? previous?.revision ?? 0
      if (local && (local.persistentRevision !== (previous?.revision ?? 0) || local.persistentExists !== (previous !== undefined))) throw fail('CONFLICT')
      if (Object.hasOwn(input, 'revision') && input.revision !== current) throw fail('CONFLICT')
      const next = revision(Math.max(current, previous?.revision ?? 0) + 1, 'CAPACITY')
      // 撤销标记也走 provider 锁内 CAS；无条件删除会误删其他进程的新值。
      if (input.policy === 'remember' || previous?.password) await this.#replace(provider, id, previous, next, input.policy === 'remember' ? secret : '', check)
      check()
      if (input.policy === 'session') this.#put(ownerKey, id, {
        password: secret,
        revision: next,
        persistentRevision: previous?.password ? next : previous?.revision ?? 0,
        persistentExists: previous !== undefined,
      })
      else this.#remove(ownerKey, id)
      return view(id, input.policy, secret.length > 0, next)
    })
  }
  async describe(owner, profileId) {
    const ownerKey = identity(owner)
    const id = profile(profileId)
    return this.#run(ownerKey, async (check, resolveProvider) => {
      const local = this.#local(ownerKey, id)
      if (local) return view(id, 'session', local.password.length > 0, local.revision)
      const persistent = await this.#read(resolveProvider(), id, check)
      return view(id, 'remember', Boolean(persistent?.password), persistent?.revision ?? 0)
    })
  }
  async acquire(owner, profileId, expectedRevision) {
    const ownerKey = identity(owner)
    const id = profile(profileId)
    if (expectedRevision !== undefined) revision(expectedRevision, 'INVALID_OPTIONS')
    return this.#run(ownerKey, async (check, resolveProvider) => {
      const local = this.#local(ownerKey, id)
      const entry = local ?? await this.#read(resolveProvider(), id, check)
      if (expectedRevision !== undefined && expectedRevision !== (entry?.revision ?? 0)) throw fail('CONFLICT')
      if (!entry?.password) throw fail('UNAVAILABLE')
      return { password: entry.password }
    })
  }
  async clear(owner, profileId, expectedRevision) {
    const ownerKey = identity(owner)
    const id = profile(profileId)
    if (expectedRevision !== undefined) revision(expectedRevision, 'INVALID_OPTIONS')
    return this.#run(ownerKey, async (check, resolveProvider) => {
      const provider = resolveProvider()
      const local = this.#local(ownerKey, id)
      const previous = await this.#read(provider, id, check)
      if (expectedRevision !== undefined && expectedRevision !== (local?.revision ?? previous?.revision ?? 0)) throw fail('CONFLICT')
      if (local && (local.persistentRevision !== (previous?.revision ?? 0) || local.persistentExists !== (previous !== undefined))) throw fail('CONFLICT')
      const existed = Boolean(local?.password || previous?.password)
      if (previous?.password) await this.#replace(provider, id, previous, revision(Math.max(local?.revision ?? 0, previous.revision) + 1, 'CAPACITY'), '', check)
      check()
      this.#remove(ownerKey, id)
      return existed
    })
  }
  disposeOwner(owner) {
    const ownerKey = identity(owner)
    // 失效等待中的操作，阻止 await 之后重新填充已经清理的内存。
    for (const token of this.#pending.get(ownerKey) ?? []) token.cancel('UNAVAILABLE')
    this.#pending.delete(ownerKey)
    const count = this.#sessions.get(ownerKey)?.size ?? 0
    this.#sessions.delete(ownerKey)
    return count
  }
  dispose() {
    this.#epoch++
    this.#disposed = true
    this.#sessions.clear()
    for (const pending of this.#pending.values()) for (const token of pending) token.cancel('DISPOSED')
    this.#pending.clear()
    this.#provider = undefined
    this.#now = undefined
  }
}
