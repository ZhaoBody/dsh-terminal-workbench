// 显式调用的 SSH/Telnet 迁移；不枚举浏览器存储、不记录凭据。
export const SETTINGS_V2_KEY = 'dsh-terminal-workbench.settings.v2'
export const CREDENTIAL_MIGRATION_JOURNAL_KEY = 'dsh-terminal-workbench.credential-migration.v2'
const NAMES = ['settings', 'bookmarks', 'sessions', 'recent']
const BOOKMARK_FIELDS = ['id', 'profileId', 'name', 'host', 'port', 'user', 'username', 'protocol', 'groupId', 'group', 'auth', 'keyPath', 'remoteDir', 'script', 'setEnv', 'lang', 'localDir', 'description', 'forwards', 'identityFile', 'jumpHost', 'cameraPrefixes', 'cameraPrefix', 'credentialPolicy', 'credentialRef', 'credentialRevision', 'loginPrompt', 'passwordPrompt', 'timeout', 'txLineEnding']
const ENTRY_FIELDS = ['at', 'contentId', 'cwd', 'manual', 'state']
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const ssh = bookmark => object(bookmark) && String(bookmark.protocol || 'ssh').toLowerCase() === 'ssh'
const credentialBookmark = bookmark => object(bookmark) && ['ssh', 'telnet'].includes(String(bookmark.protocol || 'ssh').toLowerCase())
const defaultPort = bookmark => String(bookmark.protocol || 'ssh').toLowerCase() === 'telnet' ? 23 : 22
const hasPassword = bookmark => credentialBookmark(bookmark) && typeof bookmark.password === 'string' && bookmark.password !== ''
const fail = code => { const error = new Error(code); error.code = code; throw error }
const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]))
function read(storage, key) { try { return storage.getItem(key) } catch { return fail('storage-read-failed') } }
function parse(raw, empty, shape) {
  if (raw === null) return empty
  let value
  try { value = JSON.parse(raw) } catch { return fail('storage-corrupt') }
  if (!shape(value)) fail('storage-corrupt')
  return value
}
function writeChecked(storage, key, value) {
  const raw = JSON.stringify(value)
  try { storage.setItem(key, raw) } catch { return fail('storage-write-failed') }
  if (read(storage, key) !== raw) fail('storage-verification-failed')
}
function snapshot(options) {
  const keys = options.sourceKeys
  if (options.journalKey !== undefined && (typeof options.journalKey !== 'string' || !options.journalKey || options.journalKey === SETTINGS_V2_KEY)) fail('invalid-journal-key')
  if (!object(keys) || typeof keys.settings !== 'string' || !keys.settings) fail('invalid-source-keys')
  const entries = NAMES.filter(name => keys[name] !== undefined).map(name => [name, keys[name]])
  const names = entries.map(([, key]) => key)
  if (names.some(key => typeof key !== 'string' || !key) || new Set(names).size !== names.length || names.includes(SETTINGS_V2_KEY) || names.includes(options.journalKey || CREDENTIAL_MIGRATION_JOURNAL_KEY)) fail('invalid-source-keys')
  const raw = Object.fromEntries(entries.map(([name, key]) => [name, read(options.storage, key)]))
  const data = {}
  for (const [name] of entries) data[name] = parse(raw[name], name === 'recent' ? [] : {}, name === 'recent' ? Array.isArray : object)
  if (data.settings.bookmarks !== undefined && !Array.isArray(data.settings.bookmarks)) fail('storage-corrupt')
  return { entries, raw, data }
}
// 稳定 ID 只由公开连接标识计算，不对密码做持久化哈希。
function idOf(bookmark) {
  const id = bookmark.profileId ?? bookmark.id
  if (typeof id === 'string' && id) return id
  const identity = JSON.stringify([bookmark.protocol || 'ssh', bookmark.host || '', bookmark.port || defaultPort(bookmark), bookmark.username || bookmark.user || '', bookmark.name || ''])
  let hash = 2166136261
  for (let index = 0; index < identity.length; index++) hash = Math.imul(hash ^ identity.charCodeAt(index), 16777619)
  return `bm-legacy-${(hash >>> 0).toString(16)}`
}
const endpoint = bookmark => JSON.stringify([String(bookmark.protocol || 'ssh').toLowerCase(), bookmark.host || '', String(bookmark.port || defaultPort(bookmark)), bookmark.username || bookmark.user || ''])
function base64(value) {
  const bytes = new TextEncoder().encode(value), alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let result = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const bits = (bytes[index] << 16) | ((bytes[index + 1] || 0) << 8) | (bytes[index + 2] || 0)
    result += alphabet[(bits >>> 18) & 63] + alphabet[(bits >>> 12) & 63]
    result += index + 1 < bytes.length ? alphabet[(bits >>> 6) & 63] : '='
    result += index + 2 < bytes.length ? alphabet[bits & 63] : '='
  }
  return result
}
function sensitive(value, secrets) {
  if (typeof value !== 'string') return false
  if (/askpass|sshpass|SSH_ASKPASS|umask\s+077\s*&&\s*printf/i.test(value)) return true
  if (/\bbase64\b/.test(value) && /(?:printf|echo|\bssh\b)/.test(value)) return true
  return secrets.some(secret => value.includes(secret) || value.includes(base64(secret)))
}
const safeManual = (command, secrets, bookmark) => typeof command === 'string' && (ssh(bookmark) ? /^ssh\s+[a-zA-Z0-9_@.\-:/ =]+$/ : /^telnet\s+[a-zA-Z0-9_.\-:/ ]+$/).test(command) && !sensitive(command, secrets)
// 与前端 manualSshArgs 的 SSH 选项语法保持一致；不接收远端命令或执行型选项。
function safeManualSshArgs(args, secrets) {
  if (!Array.isArray(args) || args.length === 0 || args.length > 128 || args.some(arg => typeof arg !== 'string' || !arg || arg.length > 2048 || /\s/.test(arg))) return false
  const command = 'ssh ' + args.join(' ')
  if (command.length > 8192 || sensitive(command, secrets) || /askpass|sshpass|base64|SSH_PW|SSH_ASKPASS|ProxyCommand|LocalCommand|RemoteCommand|KnownHostsCommand/i.test(command) || /(?:password|passwd|token|secret)\s*=/i.test(command)) return false
  const tokenPattern = /^[a-zA-Z0-9_@.\-:/ =~,+\[\]%]+$/
  const takesValue = 'bcDEeFIiJLlmOopQRSWw'
  let host = false
  for (let index = 0; index < args.length; index++) {
    const token = args[index]
    if (!tokenPattern.test(token)) return false
    if (token[0] === '-' && !host) {
      if (token.length >= 2 && takesValue.includes(token[1])) {
        if (token.length === 2) { index++; if (!args[index] || !tokenPattern.test(args[index])) return false }
      } else if (!/^-[1246AaBCfGgKkMNnqsTtVvXxYy]+$/.test(token)) return false
    } else {
      if (host || token[0] === '-') return false
      host = true
    }
  }
  return host
}
function collect(snapshotState, fileBookmarks = [], importFileCredentials = false) {
  if (!Array.isArray(fileBookmarks)) fail('invalid-file-bookmarks')
  const local = [...(snapshotState.data.settings.bookmarks || [])]
  // file 原件只读；仅显式导入模式把其凭据纳入本次确认范围。
  if (importFileCredentials === true) local.push(...fileBookmarks)
  for (const name of ['bookmarks', 'sessions']) for (const entry of Object.values(snapshotState.data[name] || {})) if (object(entry) && object(entry.bookmark)) local.push(entry.bookmark)
  const byId = new Map(), conflicts = new Set(), secrets = []
  let duplicates = 0
  for (const bookmark of local) {
    if (!object(bookmark)) fail('storage-corrupt')
    if (hasPassword(bookmark)) secrets.push(bookmark.password)
    const id = idOf(bookmark), previous = byId.get(id)
    if (previous) {
      duplicates++
      if (endpoint(previous) !== endpoint(bookmark) || (hasPassword(previous) && hasPassword(bookmark) && previous.password !== bookmark.password)) conflicts.add(id)
      else if (!hasPassword(previous) && hasPassword(bookmark)) byId.set(id, { ...previous, password: bookmark.password })
    } else byId.set(id, bookmark)
  }
  for (const bookmark of fileBookmarks) { if (!object(bookmark)) fail('invalid-file-bookmarks'); if (hasPassword(bookmark)) secrets.push(bookmark.password) }
  let pendingManualCount = conflicts.size
  for (const name of ['bookmarks', 'sessions']) for (const entry of Object.values(snapshotState.data[name] || {})) {
    if (object(entry) && ssh(entry.bookmark) && Object.hasOwn(entry, 'manualSshArgs') && (entry.manual !== true || !safeManualSshArgs(entry.manualSshArgs, secrets))) pendingManualCount++
  }
  for (const name of ['bookmarks', 'sessions']) for (const entry of Object.values(snapshotState.data[name] || {})) if (object(entry) && credentialBookmark(entry.bookmark) && entry.manual === true && entry.rawCommand && !safeManual(entry.rawCommand, secrets, entry.bookmark)) pendingManualCount++
  return { byId, secrets: [...new Set(secrets)], duplicates, pendingManualCount, fileBookmarks, importFileCredentials: importFileCredentials === true, filePasswordIds: new Set(importFileCredentials === true ? fileBookmarks.filter(hasPassword).map(idOf) : []) }
}
function summary(collected, snapshotState) {
  const marks = [...collected.byId.values()]
  return { counts: { bookmarks: marks.length, passwords: marks.filter(hasPassword).length, duplicates: collected.duplicates, pendingManual: collected.pendingManualCount, pendingFileImport: collected.importFileCredentials ? 0 : collected.fileBookmarks.filter(hasPassword).length, filePasswords: collected.fileBookmarks.filter(hasPassword).length, cacheEntries: ['bookmarks', 'sessions'].reduce((count, name) => count + Object.keys(snapshotState.data[name] || {}).length, 0), recent: (snapshotState.data.recent || []).length }, ids: marks.map(idOf), protocol: [...new Set(marks.map(bookmark => String(bookmark.protocol || 'ssh').toLowerCase()))], pendingManualCount: collected.pendingManualCount }
}
/** 预览不写存储，只返回数量、ID、协议。 */
export function previewCredentialMigration(options) { const snapshotState = snapshot(options); return summary(collect(snapshotState, options.fileBookmarks, options.importFileCredentials), snapshotState) }
function assertSnapshot(storage, snapshotState) { for (const [name, key] of snapshotState.entries) if (read(storage, key) !== snapshotState.raw[name]) fail('source-conflict') }
function stripBookmark(bookmark, metadata, secrets, cache = false) {
  if (!credentialBookmark(bookmark)) return bookmark
  const next = cache ? pick(bookmark, BOOKMARK_FIELDS) : { ...bookmark }
  delete next.password
  if (!next.id && !next.profileId) next.profileId = idOf(bookmark)
  if (ssh(bookmark) && sensitive(next.rawCommand, secrets)) delete next.rawCommand
  const saved = metadata.get(idOf(bookmark))
  if (saved) Object.assign(next, saved)
  return next
}
function sanitize(name, value, metadata, secrets) {
  if (name === 'settings') return { ...value, ...(Array.isArray(value.bookmarks) ? { bookmarks: value.bookmarks.map(bookmark => stripBookmark(bookmark, metadata, secrets)) } : {}) }
  if (name === 'recent') return value.filter(entry => !sensitive(typeof entry === 'string' ? entry : entry?.command, secrets))
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    if (!object(entry) || !credentialBookmark(entry.bookmark)) return [key, entry]
    const next = { ...pick(entry, ENTRY_FIELDS), bookmark: stripBookmark(entry.bookmark, metadata, secrets, true) }
    if (ssh(entry.bookmark) && entry.manual === true && safeManualSshArgs(entry.manualSshArgs, secrets)) next.manualSshArgs = [...entry.manualSshArgs]
    if ((entry.manual === true || !ssh(entry.bookmark)) && safeManual(entry.rawCommand, secrets, entry.bookmark)) next.rawCommand = entry.rawCommand
    return [key, next]
  }))
}
const cleanSaved = saved => ({ profileId: saved.profileId, credentialRef: saved.credentialRef, credentialRevision: saved.credentialRevision })
function readJournal(storage, key) {
  const value = parse(read(storage, key), null, object)
  if (value === null) return null
  if (value.version !== 2 || typeof value.phase !== 'string' || !Array.isArray(value.saved) || !Array.isArray(value.orphanRefs)) fail('journal-corrupt')
  for (const saved of [...value.saved, ...value.orphanRefs]) if (!object(saved) || typeof saved.profileId !== 'string' || typeof saved.credentialRef !== 'string' || !Number.isInteger(saved.credentialRevision) || saved.credentialRevision < 1) fail('journal-corrupt')
  if (value.pendingProfileIds !== undefined && (!Array.isArray(value.pendingProfileIds) || value.pendingProfileIds.some(id => typeof id !== 'string'))) fail('journal-corrupt')
  return { ...pick(value, ['version', 'phase', 'transactionId', 'leaseUntil']), pendingProfileIds: value.pendingProfileIds || [], saved: value.saved.map(cleanSaved), orphanRefs: value.orphanRefs.map(cleanSaved) }
}
function unknownPending(journal) {
  if (!journal) return []
  // pending 指当前未获结果的写操作；旧 orphan revision 不能证明该次操作未成功。
  return [...new Set(journal.pendingProfileIds || [])]
}
function recoveryIds(journal, collected) {
  const ids = new Set(unknownPending(journal))
  // 跨调用无法证明 file 密码未变；任何既有引用都要求重新确认，禁止借 orphan revision 覆盖。
  for (const entry of [...(journal?.saved || []), ...(journal?.orphanRefs || [])]) {
    if (collected.filePasswordIds.has(entry.profileId)) ids.add(entry.profileId)
  }
  return [...ids]
}
function validateRecoveryPlan(plan, unknownIds) {
  if (!Array.isArray(plan) || plan.length !== unknownIds.length) fail('invalid-recovery-plan')
  const ids = new Set()
  for (const entry of plan) {
    if (!object(entry) || Object.keys(entry).some(key => !['profileId', 'credentialRef', 'revision'].includes(key)) || typeof entry.profileId !== 'string' || !unknownIds.includes(entry.profileId) || ids.has(entry.profileId) || typeof entry.credentialRef !== 'string' || !entry.credentialRef || !Number.isSafeInteger(entry.revision) || entry.revision < 0) fail('invalid-recovery-plan')
    ids.add(entry.profileId)
  }
  return plan
}
async function describeCurrent(options, profileId) {
  if (typeof options.credentialClient?.describe !== 'function') fail('recovery-describe-unavailable')
  const timeoutMs = options.timeoutMs ?? 15000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300000) fail('invalid-timeout')
  let current
  try { current = await callWithTimeout(() => options.credentialClient.describe(options.ownerSession, profileId), timeoutMs, () => undefined) }
  catch { return fail('host-describe-failed') }
  if (!object(current) || current.ok === false || typeof current.credentialRef !== 'string' || !current.credentialRef || !Number.isSafeInteger(current.revision) || current.revision < 0 || typeof current.configured !== 'boolean') fail('host-describe-invalid')
  return { profileId, credentialRef: current.credentialRef, revision: current.revision, configured: current.configured }
}
/** 不确定结果只提供元数据预览；describe 不能证明密码相同，不自动覆盖。 */
export async function previewCredentialMigrationRecovery(options) {
  try {
    const snapshotState = snapshot(options), collected = collect(snapshotState, options.fileBookmarks, options.importFileCredentials)
    const journalKey = options.journalKey || CREDENTIAL_MIGRATION_JOURNAL_KEY
    const raw = read(options.storage, journalKey), journal = readJournal(options.storage, journalKey)
    if (journal && ['saving', 'prepared'].includes(journal.phase) && journal.leaseUntil > Date.now()) fail('migration-in-progress')
    const ids = recoveryIds(journal, collected)
    const profiles = []
    for (const id of ids) profiles.push(await describeCurrent(options, id))
    if (read(options.storage, journalKey) !== raw) fail('recovery-conflict')
    return { status: ids.length ? 'recovery-required' : 'not-required', profiles }
  } catch (error) { return { status: 'error', code: typeof error?.code === 'string' ? error.code : 'recovery-preview-failed', profiles: [] } }
}
function metadataOf(result) {
  if (!object(result) || result.ok === false) fail('host-save-failed')
  const credentialRef = result.credentialRef, credentialRevision = result.credentialRevision ?? result.revision
  if (typeof credentialRef !== 'string' || !credentialRef || !Number.isInteger(credentialRevision) || credentialRevision < 1) fail('host-result-invalid')
  return { credentialPolicy: 'remember', credentialRef, credentialRevision }
}
async function callWithTimeout(operation, timeoutMs, late) {
  let timer, timedOut = false
  const host = Promise.resolve().then(operation)
  host.then(result => { if (timedOut) late(result) }, () => {})
  try { return await Promise.race([host, new Promise((resolve, reject) => { timer = setTimeout(() => { timedOut = true; const error = new Error('host-timeout'); error.code = 'host-timeout'; reject(error) }, timeoutMs) })]) }
  finally { clearTimeout(timer) }
}
/**
 * confirmed:true 才执行；plan 可传预览 ids 校验确认范围。
 * importFileCredentials:true 显式把 fileBookmarks 密码纳入本轮，不修改 file 原件。
 * save(ownerSession,{profileId,policy:'remember',password,revision?}) 返回 credentialRef/revision。
 * 每次写前检查原字符串；localStorage 无原子 CAS；不会回滚/删除宿主凭据。
 * 错误只返回稳定 code，不透传可能携带密码的异常。
 */
export async function migrateCredentials(options) {
  let journal, preview, journalRaw, committed = false
  const storage = options.storage, journalKey = options.journalKey || CREDENTIAL_MIGRATION_JOURNAL_KEY
  const persist = () => {
    if (journalRaw !== undefined && read(storage, journalKey) !== journalRaw) fail('journal-conflict')
    writeChecked(storage, journalKey, journal); journalRaw = JSON.stringify(journal)
  }
  try {
    const snapshotState = snapshot(options), collected = collect(snapshotState, options.fileBookmarks, options.importFileCredentials)
    preview = summary(collected, snapshotState)
    if (options.confirmed !== true) return { status: 'preview', ...preview }
    if (collected.pendingManualCount) return { status: 'pending-manual', ...preview }
    if (options.plan && (!Array.isArray(options.plan.ids) || JSON.stringify([...options.plan.ids].sort()) !== JSON.stringify([...preview.ids].sort()))) fail('plan-conflict')
    if (!options.credentialClient || typeof options.credentialClient.save !== 'function' || (!object(options.ownerSession) && (typeof options.ownerSession !== 'string' || !options.ownerSession))) fail('invalid-client')
    const timeoutMs = options.timeoutMs ?? 15000
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300000) fail('invalid-timeout')
    const v2Raw = read(storage, SETTINGS_V2_KEY), v2 = parse(v2Raw, {}, object)
    if (v2Raw !== null && v2.version !== 2) fail('unsupported-v2-version')
    if (v2.bookmarks !== undefined && !Array.isArray(v2.bookmarks)) fail('storage-corrupt')
    // 非预期的 v2 明文不能直接 strip：拒绝执行并保留唯一副本供显式恢复。
    if ((v2.bookmarks || []).some(hasPassword)) fail('v2-plaintext-conflict')
    journalRaw = read(storage, journalKey)
    const previous = readJournal(storage, journalKey)
    if (previous && ['saving', 'prepared'].includes(previous.phase) && previous.leaseUntil > Date.now()) fail('migration-in-progress')
    const unknownIds = recoveryIds(previous, collected)
    if (unknownIds.length && options.recoveryPlan === undefined) return { status: 'recovery-required', code: 'host-outcome-unknown', recoveryProfileIds: unknownIds, committed: false, ...preview }
    const recoveryRevisions = new Map()
    if (options.recoveryPlan !== undefined) {
      const recoveryPlan = validateRecoveryPlan(options.recoveryPlan, unknownIds)
      for (const entry of recoveryPlan) {
        if (!hasPassword(collected.byId.get(entry.profileId))) fail('recovery-source-missing')
        const current = await describeCurrent(options, entry.profileId)
        if (current.credentialRef !== entry.credentialRef || current.revision !== entry.revision) fail('recovery-conflict')
        recoveryRevisions.set(entry.profileId, entry.revision)
      }
    }
    const retryRevisions = new Map([...(previous?.orphanRefs || []), ...(previous?.saved || [])].map(saved => [saved.profileId, saved.credentialRevision]))
    const metadata = new Map()
    for (const bookmark of v2.bookmarks || []) if (object(bookmark) && typeof bookmark.credentialRef === 'string' && Number.isInteger(bookmark.credentialRevision)) metadata.set(idOf(bookmark), pick(bookmark, ['credentialPolicy', 'credentialRef', 'credentialRevision']))
    journal = { version: 2, phase: 'saving', transactionId: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`, leaseUntil: Date.now() + timeoutMs * (preview.counts.passwords + 1) + 5000, pendingProfileIds: previous?.pendingProfileIds || [], saved: [], orphanRefs: [...(previous?.orphanRefs || []), ...(previous && previous.phase !== 'complete' && previous.phase !== 'cleanup-pending' ? previous.saved : [])].map(cleanSaved) }
    assertSnapshot(storage, snapshotState)
    if (read(storage, SETTINGS_V2_KEY) !== v2Raw) fail('target-conflict')
    persist()
    for (const [profileId, bookmark] of collected.byId) {
      if (!hasPassword(bookmark)) continue
      // 新 file 导入不能用旧 v2 或 file 自带 revision 自动覆盖现有宿主。
      const revision = recoveryRevisions.get(profileId) ?? (collected.filePasswordIds.has(profileId) ? 0 : metadata.get(profileId)?.credentialRevision ?? retryRevisions.get(profileId) ?? bookmark.credentialRevision ?? 0)
      const request = { profileId, policy: 'remember', password: bookmark.password, ...(revision === undefined ? {} : { revision }) }
      journal.pendingProfileIds = [...new Set([...journal.pendingProfileIds, profileId])]; persist()
      let result
      try {
        result = await callWithTimeout(() => options.credentialClient.save(options.ownerSession, request), timeoutMs, late => {
          // 超时不等于未保存：仍占有本 journal 才补录迟到引用，不改 v1/v2。
          try { const saved = metadataOf(late); if (read(storage, journalKey) === journalRaw) { journal.orphanRefs.push(cleanSaved({ profileId, ...saved })); journal.pendingProfileIds = journal.pendingProfileIds.filter(id => id !== profileId); persist() } }
          catch { /* 迟到引用不可确认时维持超时，不重试、不删除宿主。 */ }
        })
      } catch (error) { fail(error?.code === 'host-timeout' ? 'host-timeout' : 'host-save-failed') }
      const saved = metadataOf(result)
      journal.pendingProfileIds = journal.pendingProfileIds.filter(id => id !== profileId)
      metadata.set(profileId, saved); journal.saved.push(cleanSaved({ profileId, ...saved })); persist()
      assertSnapshot(storage, snapshotState)
      if (read(storage, SETTINGS_V2_KEY) !== v2Raw) fail('target-conflict')
    }
    const merged = new Map()
    for (const bookmark of [...(v2.bookmarks || []), ...collected.byId.values()]) { if (!object(bookmark)) fail('storage-corrupt'); merged.set(idOf(bookmark), stripBookmark(bookmark, metadata, collected.secrets)) }
    for (const bookmark of collected.fileBookmarks) if (!merged.has(idOf(bookmark))) {
      const clean = stripBookmark(bookmark, metadata, collected.secrets)
      if (credentialBookmark(bookmark) && !metadata.has(idOf(bookmark))) { delete clean.credentialRef; delete clean.credentialRevision; clean.credentialPolicy = 'session' }
      merged.set(idOf(bookmark), clean)
    }
    const next = { ...snapshotState.data.settings, ...v2, version: 2, bookmarks: [...merged.values()] }
    journal.phase = 'prepared'; persist(); assertSnapshot(storage, snapshotState)
    if (read(storage, SETTINGS_V2_KEY) !== v2Raw) fail('target-conflict')
    writeChecked(storage, SETTINGS_V2_KEY, next); committed = true
    journal.phase = 'cleanup-pending'; persist()
    for (const [name, key] of [...snapshotState.entries].reverse()) {
      if (snapshotState.raw[name] === null) continue
      if (read(storage, snapshotState.entries.find(([name]) => name === 'settings')[1]) !== snapshotState.raw.settings) fail('source-conflict')
      if (read(storage, SETTINGS_V2_KEY) !== JSON.stringify(next)) fail('target-conflict')
      if (read(storage, key) !== snapshotState.raw[name]) fail('source-conflict')
      const clean = sanitize(name, snapshotState.data[name], metadata, collected.secrets)
      if (JSON.stringify(clean) !== snapshotState.raw[name]) writeChecked(storage, key, clean)
    }
    journal.phase = 'complete'; persist()
    return { status: 'complete', committed: true, ...preview }
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'migration-failed'
    if (journal) {
      journal.phase = committed ? 'cleanup-pending' : code.includes('conflict') ? 'conflict' : 'host-failed'
      if (!committed) journal.orphanRefs = [...journal.orphanRefs, ...journal.saved].map(cleanSaved)
      try { persist() } catch { /* 存储不可写时返回失败，绝不继续清理旧副本。 */ }
    }
    return { status: committed ? 'cleanup-pending' : 'error', code, committed, ...(preview || {}) }
  }
}
/** 清除入口只处理显式旧副本，不删除键，不操作宿主/file 原件。 */
export function previewCredentialSourcesClear(options) { return previewCredentialMigration(options) }
export function clearCredentialSources(options) {
  try {
    const snapshotState = snapshot(options), collected = collect(snapshotState, options.fileBookmarks, options.importFileCredentials), preview = summary(collected, snapshotState)
    if (options.confirmed !== true) return { status: 'preview', ...preview }
    if (collected.pendingManualCount) return { status: 'pending-manual', ...preview }
    assertSnapshot(options.storage, snapshotState)
    for (const [name, key] of [...snapshotState.entries].reverse()) {
      if (snapshotState.raw[name] === null) continue
      if (read(options.storage, key) !== snapshotState.raw[name]) fail('source-conflict')
      writeChecked(options.storage, key, sanitize(name, snapshotState.data[name], new Map(), collected.secrets))
    }
    return { status: 'complete', ...preview }
  } catch (error) { return { status: 'error', code: typeof error?.code === 'string' ? error.code : 'clear-failed' } }
}
