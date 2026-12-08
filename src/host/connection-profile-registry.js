/**
 * SSH profile 的宿主元数据主模块。
 * owner 只能由 Gateway/controller 的认证链提供；本服务不读取凭据服务，
 * 也不接受浏览器自报的 owner、密码或连接引用作为授权。
 */
import { validateSshOptions } from './ssh-launch.js'

const MESSAGES = {
  INVALID_CONFIG: 'Connection profile registry configuration invalid',
  INVALID_OWNER: 'Connection profile owner invalid',
  INVALID_OPTIONS: 'Connection profile options invalid',
  UNAVAILABLE: 'Connection profile unavailable; prepare SSH again',
  CONFLICT: 'Connection profile revision or alias conflict',
  UNSUPPORTED_ROUTE: 'SFTP does not support this SSH jump route',
  CAPACITY: 'Connection profile registry capacity reached',
  DEPENDENCY: 'Connection profile remote pool failed',
  DISPOSED: 'Connection profile registry disposed',
}
const PUBLIC_OPTIONS = ['protocol', 'host', 'port', 'user', 'auth', 'keyPath', 'jumpHost', 'forwards', 'remoteDir', 'localDir', 'script', 'lang', 'setEnv']
const MAX_PROFILES_PER_OWNER = 256
const MAX_PROFILES = 4096
const MAX_ALIASES = 4096

function fail(code) { return Object.assign(new Error(MESSAGES[code]), { code }) }

/** 严格 JSON 记录：不运行 getter，不接受符号、未知键或自定义原型。 */
function record(input, keys, code) {
  try {
    if (!input || typeof input !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(input))) throw fail(code)
    const result = Object.create(null)
    for (const key of Reflect.ownKeys(input)) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key)
      if (typeof key !== 'string' || !keys.includes(key) || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw fail(code)
      result[key] = descriptor.value
    }
    return result
  } catch { throw fail(code) }
}
function identity(input) {
  const owner = record(input, ['sessionId', 'principalId'], 'INVALID_OWNER')
  if (owner.principalId !== 'owner' || typeof owner.sessionId !== 'string' || !owner.sessionId.length || owner.sessionId.length > 256 || /[\u0000-\u001f\u007f]/.test(owner.sessionId)) throw fail('INVALID_OWNER')
  return JSON.stringify([owner.sessionId, owner.principalId])
}
function profile(value) {
  if (typeof value !== 'string' || !(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value) || /^bm-[\w.-]{1,128}$/.test(value))) throw fail('INVALID_OPTIONS')
  return value
}
function revision(value) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER)) throw fail('INVALID_OPTIONS')
  return value
}
function aliasOf(value) {
  if (typeof value !== 'string' || value.length > 256) throw fail('INVALID_OPTIONS')
  const alias = value.trim()
  if (!alias || /[:/\u0000-\u001f\u007f]/.test(alias)) throw fail('INVALID_OPTIONS')
  return alias
}
function snapshot(input) {
  const data = record(input, PUBLIC_OPTIONS, 'INVALID_OPTIONS')
  let options
  try {
    // 沿用 SSH 的唯一 Schema。固定占位值只满足密码模式的必填校验，不保存也不传给 pool。
    options = validateSshOptions({ ...data, ...(data.auth === 'password' ? { password: 'profile-schema-check' } : {}) })
  } catch { throw fail('INVALID_OPTIONS') }
  // 启动脚本、环境变量、转发和目录不属于 SFTP 的连接身份，不能进入 registry。
  const { protocol, host, port, user, auth, keyPath, jumpHost } = options
  return Object.freeze({ protocol, host, port, user, auth, keyPath, jumpHost })
}
function metadata(entry) {
  return { profileId: entry.profileId, ...(entry.revision === undefined ? {} : { revision: entry.revision }) }
}
function sameOptions(a, b) { return Object.keys(a).every(key => a[key] === b[key]) }
function credentials(input, auth) {
  const data = record(input, ['password'], 'INVALID_OPTIONS')
  if (auth !== 'password') {
    if (data.password !== undefined) throw fail('INVALID_OPTIONS')
    return undefined
  }
  if (typeof data.password !== 'string' || !data.password || Buffer.byteLength(data.password) > 4096 || /[\r\n\0]/.test(data.password)) throw fail('INVALID_OPTIONS')
  return data.password
}

/**
 * 纯依赖注入：register/unregister 指向同一个真实 SFTP pool，第三参令牌仅限宿主。
 * 元数据按 owner 存活，不设落盘或定时续租；controller 会话销毁时调用 disposeOwner。
 * 所有方法同步，describe 与 register 之间的凭据异步获取须带回同一 revision。
 */
export function createConnectionProfileRegistry(dependencies) {
  const config = record(dependencies, ['registerRemote', 'unregisterRemote'], 'INVALID_CONFIG')
  if (typeof config.registerRemote !== 'function' || typeof config.unregisterRemote !== 'function') throw fail('INVALID_CONFIG')
  const owners = new Map()
  const aliases = new Map()
  let count = 0
  let disposed = false
  const ready = () => { if (disposed) throw fail('DISPOSED') }
  const lookup = (ownerKey, id) => {
    const entry = owners.get(ownerKey)?.get(id)
    if (!entry || entry.revoked) throw fail('UNAVAILABLE')
    return entry
  }
  const release = (entry) => {
    let failed = false
    // 后注册先释放；失败保留令牌以便重试，其他别名仍继续清理。
    for (const alias of [...entry.aliases].reverse()) {
      const binding = aliases.get(alias)
      if (!binding) { failed = true; continue }
      try { config.unregisterRemote(alias, { registrationKey: binding.registrationKey }) }
      catch { failed = true; continue }
      aliases.delete(alias)
      entry.aliases.delete(alias)
    }
    if (failed) throw fail('DEPENDENCY')
  }
  const service = {
    remember(owner, request) {
      ready()
      const ownerKey = identity(owner)
      const data = record(request, ['profileId', 'revision', 'options'], 'INVALID_OPTIONS')
      const id = profile(data.profileId)
      const value = revision(data.revision)
      const options = snapshot(data.options)
      let profiles = owners.get(ownerKey)
      const previous = profiles?.get(id)
      if (previous) {
        if (previous.revision !== undefined && (value === undefined || value < previous.revision)) throw fail('CONFLICT')
        // 同一凭据版本的传输身份不可改变，防止 await acquire 期间把秘密送到另一个目标。
        if (!previous.revoked && previous.revision === value && !sameOptions(previous.options, options)) throw fail('CONFLICT')
        if (!previous.revoked && previous.revision === value) return metadata(previous)
        previous.revoked = true
        release(previous)
      } else if ((profiles?.size ?? 0) >= MAX_PROFILES_PER_OWNER || count >= MAX_PROFILES) throw fail('CAPACITY')
      const entry = { profileId: id, revision: value, options, aliases: new Set() }
      if (!profiles) owners.set(ownerKey, profiles = new Map())
      profiles.set(id, entry)
      if (!previous) count++
      return metadata(entry)
    },
    describe(owner, profileId) {
      ready()
      const entry = lookup(identity(owner), profile(profileId))
      return { ...metadata(entry), options: { ...entry.options } }
    },
    register(owner, request, secret = {}) {
      ready()
      const ownerKey = identity(owner)
      const data = record(request, ['profileId', 'alias', 'revision'], 'INVALID_OPTIONS')
      const id = profile(data.profileId)
      const value = revision(data.revision)
      const alias = aliasOf(data.alias)
      const entry = lookup(ownerKey, id)
      if (value !== entry.revision) throw fail('CONFLICT')
      if (entry.options.jumpHost) throw fail('UNSUPPORTED_ROUTE')
      // OpenSSH 可从本机配置推导用户名，ssh2 没有该能力，不能猜另一个身份。
      if (!entry.options.user) throw Object.assign(new Error('SFTP 需要显式填写 SSH 用户名，请重新准备连接'), { code: 'INVALID_OPTIONS' })
      const password = credentials(secret, entry.options.auth)
      const previous = aliases.get(alias)
      if (previous && (previous.ownerKey !== ownerKey || previous.profileId !== id)) throw fail('CONFLICT')
      if (!previous && aliases.size >= MAX_ALIASES) throw fail('CAPACITY')
      const binding = previous ?? { ownerKey, profileId: id, registrationKey: Object.freeze({}) }
      const { host, port, user, auth, keyPath } = entry.options
      try {
        const result = config.registerRemote(alias, { host, port, username: user, auth, keyPath, ...(password === undefined ? {} : { password }) }, { registrationKey: binding.registrationKey })
        if (result !== alias) throw fail('DEPENDENCY')
      } catch (error) {
        // pool/外部依赖可能把秘密带进错误；只透出稳定错误码，不回传其 message/cause。
        let code
        try { code = error?.code } catch { throw fail('DEPENDENCY') }
        if (code === 'FS_EXISTS' || code === 'FS_PERMISSION_DENIED') throw fail('CONFLICT')
        throw fail('DEPENDENCY')
      }
      aliases.set(alias, binding)
      entry.aliases.add(alias)
      return { alias, ...metadata(entry) }
    },
    invalidateProfile(owner, profileId, options = {}) {
      ready()
      const ownerKey = identity(owner)
      const id = profile(profileId)
      const data = record(options, ['allSessions'], 'INVALID_OPTIONS')
      if (data.allSessions !== undefined && typeof data.allSessions !== 'boolean') throw fail('INVALID_OPTIONS')
      const targets = []
      for (const [key, profiles] of owners) {
        if (key !== ownerKey && data.allSessions !== true) continue
        const entry = profiles.get(id)
        if (entry) targets.push({ key, profiles, entry })
      }
      // 持久凭据撤销时所有会话先一起失效，部分 unregister 失败也不能留下可用快照。
      for (const { entry } of targets) entry.revoked = true
      let removed = 0
      let failed = false
      for (const { key, profiles, entry } of targets.reverse()) {
        try { release(entry) } catch { failed = true; continue }
        profiles.delete(id)
        count--
        removed++
        if (!profiles.size) owners.delete(key)
      }
      if (failed) throw fail('DEPENDENCY')
      return removed
    },
    disposeOwner(owner) {
      const ownerKey = identity(owner)
      const profiles = owners.get(ownerKey)
      if (!profiles) return 0
      let removed = 0
      let failed = false
      for (const entry of profiles.values()) entry.revoked = true
      for (const [id, entry] of [...profiles].reverse()) {
        try { release(entry) } catch { failed = true; continue }
        profiles.delete(id)
        count--
        removed++
      }
      if (!profiles.size) owners.delete(ownerKey)
      if (failed) throw fail('DEPENDENCY')
      return removed
    },
    dispose() {
      disposed = true
      let failed = false
      for (const [alias, binding] of [...aliases].reverse()) {
        try { config.unregisterRemote(alias, { registrationKey: binding.registrationKey }) }
        catch { failed = true }
      }
      // 卸载后不能重新使用。pool 随后销毁，失败时保留明确的脱敏错误。
      owners.clear()
      aliases.clear()
      count = 0
      if (failed) throw fail('DEPENDENCY')
    },
  }
  return Object.freeze(service)
}
