import nodeFs from 'node:fs/promises'
import { createServer as nodeCreateServer, isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { remoteBootstrap } from '../core/ssh-bootstrap.js'
export { remoteBootstrap } from '../core/ssh-bootstrap.js'

const MAX_FRAME_BYTES = 4096
const DEFAULT_TTL_MS = 120_000
const DEFAULT_CONNECTION_TIMEOUT_MS = 5_000
const DEFAULT_MAX_REQUESTS = 16
const MAX_CONNECTIONS = 8
const CONTROL = /[\x00-\x1f\x7f]/
const SYSTEM_CODES = new Set(['EACCES', 'EPERM', 'ENOENT', 'EIO', 'ENOSPC', 'EMFILE', 'ENFILE', 'EADDRINUSE', 'ENAMETOOLONG', 'ECONNRESET', 'ERR_SERVER_NOT_RUNNING'])
const MESSAGES = {
  SSH_OPTIONS_INVALID: 'Invalid SSH launch options',
  SSH_PLATFORM_UNSUPPORTED: 'SSH launch is supported on Linux only; Windows is unsupported',
  SSH_PASSWORD_JUMP_AMBIGUOUS: 'SSH password target cannot share a jump host identity',
  SSH_LAUNCH_START_FAILED: 'SSH launch preparation failed',
  SSH_ASKPASS_RUNTIME_FAILED: 'SSH askpass service failed',
  SSH_LAUNCH_CLEANUP_FAILED: 'SSH launch cleanup failed',
  ABORT_ERR: 'SSH launch aborted',
}

function safeError(code, source) {
  const error = new Error(MESSAGES[code])
  error.code = code
  // 不带原始 message/stack/cause；外部错误可能包含秘密、路径或整份 options。
  if (SYSTEM_CODES.has(source?.code)) error.systemCode = source.code
  return error
}

function invalid(field) {
  const error = safeError('SSH_OPTIONS_INVALID')
  error.field = field
  throw error
}

function optionalText(value, field, max = 4096) {
  if (value === undefined || value === '') return ''
  if (typeof value !== 'string' || CONTROL.test(value) || Buffer.byteLength(value) > max) invalid(field)
  return value.trim()
}

function hostOf(value, field = 'host') {
  let host = optionalText(value, field, 253)
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (!host || host.startsWith('-') || /[%\s/@\\]/.test(host)) invalid(field)
  if (isIP(host)) return host
  const labels = host.replace(/\.$/, '').split('.')
  if (!labels.every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) invalid(field)
  return host
}

function canonicalHost(value) {
  // IPv6 同一地址的压缩/展开写法统一；不做 DNS，也不把未知别名当作目标。
  if (isIP(value) === 6) return new URL('http://[' + value + ']/').hostname.toLowerCase()
  return value.replace(/\.$/, '').toLowerCase()
}

function userOf(value, field = 'user') {
  const user = optionalText(value, field, 64)
  if (user && !/^[a-z\d_][a-z\d_.-]*\$?$/i.test(user)) invalid(field)
  return user
}

function portOf(value, field = 'port', allowZero = false) {
  if (typeof value === 'string') {
    if (!/^\d{1,5}$/.test(value)) invalid(field)
    value = Number(value)
  }
  if (!Number.isInteger(value) || value < (allowZero ? 0 : 1) || value > 65535) invalid(field)
  return value
}

function endpoint(value, field, bind = false) {
  const text = optionalText(value, field, 512)
  if (bind && /^\d{1,5}$/.test(text)) return String(portOf(text, field, true))
  const match = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(text)
  if (!match) invalid(field)
  const host = bind && match[1] === '*' ? '*' : hostOf(match[1], field)
  const port = portOf(match[2], field, bind)
  return (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + port
}

function jumpOf(value) {
  const text = optionalText(value, 'jumpHost', 2048)
  if (!text) return { spec: '', hosts: [] }
  const parts = text.split(',')
  if (parts.length > 4) invalid('jumpHost')
  const hosts = []
  const specs = parts.map((part) => {
    // 只接受已解析的地址；书签别名由拥有 profile 的父模块解析。
    if (!part || /\s/.test(part)) invalid('jumpHost')
    const pieces = part.split('@')
    if (pieces.length > 2) invalid('jumpHost')
    const user = pieces.length === 2 ? userOf(pieces[0], 'jumpHost') : ''
    if (pieces.length === 2 && !user) invalid('jumpHost')
    const address = pieces.at(-1)
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(address)
    if (!match) invalid('jumpHost')
    const host = hostOf(match[1], 'jumpHost')
    const port = match[2] === undefined ? 22 : portOf(match[2], 'jumpHost')
    hosts.push(canonicalHost(host))
    return (user ? user + '@' : '') + (isIP(host) === 6 ? '[' + host + ']' : host) + (port === 22 ? '' : ':' + port)
  })
  return { spec: specs.join(','), hosts }
}

const OPTION_KEYS = ['protocol', 'host', 'port', 'user', 'auth', 'password', 'keyPath', 'jumpHost', 'forwards', 'remoteDir', 'localDir', 'script', 'lang', 'setEnv']

function record(input, keys, field) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) invalid(field)
    const prototype = Object.getPrototypeOf(input)
    if (prototype !== null && prototype !== Object.prototype) invalid(field)
    const output = Object.create(null)
    for (const key of Reflect.ownKeys(input)) {
      if (typeof key !== 'string' || !keys.includes(key)) invalid(field)
      const descriptor = Object.getOwnPropertyDescriptor(input, key)
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) invalid(field)
      output[key] = descriptor.value
    }
    return output
  } catch {
    invalid(field)
  }
}

/** 纯 Schema；返回值仅供私有 lease 保存，禁止把含 password 的规范结果放进公开 info。 */
export function validateSshOptions(input) {
  const options = record(input, OPTION_KEYS, 'options')
  if (options.protocol !== undefined && options.protocol !== 'ssh') invalid('protocol')
  const host = hostOf(options.host)
  const port = portOf(options.port === undefined ? 22 : options.port)
  const user = userOf(options.user)
  const auth = options.auth === undefined ? 'agent' : options.auth
  if (!['agent', 'key', 'password'].includes(auth)) invalid('auth')
  const keyPath = optionalText(options.keyPath, 'keyPath')
  if (auth === 'key' && (!keyPath || keyPath.startsWith('-'))) invalid('keyPath')
  const localDir = optionalText(options.localDir, 'localDir')
  const remoteDir = optionalText(options.remoteDir, 'remoteDir')
  // script 是用户显式要求在远端执行的程序；从不交给本地 shell。
  if (options.script !== undefined && typeof options.script !== 'string') invalid('script')
  const script = options.script?.trim() ?? ''
  if (script.includes('\0') || Buffer.byteLength(script) > 262144) invalid('script')
  const lang = optionalText(options.lang, 'lang', 128)
  if (lang && !/^[a-z\d][a-z\d_.@-]*$/i.test(lang)) invalid('lang')
  const setEnv = optionalText(options.setEnv, 'setEnv', 8192)
  const jump = jumpOf(options.jumpHost)
  const normalizedForwards = []
  try {
    const forwards = options.forwards === undefined ? [] : options.forwards
    if (!Array.isArray(forwards) || forwards.length > 32 || Object.getPrototypeOf(forwards) !== Array.prototype) invalid('forwards')
    if (Reflect.ownKeys(forwards).some((key) => key !== 'length' && (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key)))) invalid('forwards')
    for (let index = 0; index < forwards.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(forwards, String(index))
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid('forwards')
      const forward = record(descriptor.value, ['type', 'bind', 'dest'], 'forwards')
      if (!['L', 'R', 'D'].includes(forward.type)) invalid('forwards')
      const bind = endpoint(forward.bind, 'forwards', true)
      if (forward.type === 'D') {
        if (forward.dest !== undefined && forward.dest !== '') invalid('forwards')
        normalizedForwards.push({ type: 'D', bind })
      } else {
        normalizedForwards.push({ type: forward.type, bind, dest: endpoint(forward.dest, 'forwards') })
      }
    }
  } catch {
    invalid('forwards')
  }
  if (options.password !== undefined && (typeof options.password !== 'string' || /[\r\n\0]/.test(options.password) || Buffer.byteLength(options.password) > 4096)) invalid('password')
  if (auth === 'password') {
    if (!options.password) invalid('password')
    // OpenSSH 的 password prompt 不含端口，不能区分同主机不同跳板端口。
    if (jump.hosts.includes(canonicalHost(host))) throw safeError('SSH_PASSWORD_JUMP_AMBIGUOUS')
  }
  return { protocol: 'ssh', host, port, user, auth, keyPath, localDir, remoteDir, script, lang, setEnv,
    jumpHost: jump.spec, forwards: normalizedForwards, ...(auth === 'password' ? { password: options.password } : {}) }
}

function shellQuote(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

function targetPasswordPrompt(prompt, host, user) {
  if (typeof prompt !== 'string' || CONTROL.test(prompt)) return false
  const match = /^([a-z\d_][a-z\d_.-]*\$?)@([^\s]+)'s password:[ ]*$/i.exec(prompt)
  if (!match || (user && match[1] !== user)) return false
  try {
    return canonicalHost(hostOf(match[2])) === canonicalHost(host)
  } catch {
    // 未知身份是明确拒绝，不把失败的 prompt 当作下一种认证方式。
    return false
  }
}

function bounded(value, fallback, max, field) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1 || value > max) invalid(field)
  return value
}

/**
 * 只准备系统 ssh 的 argv/env/cwd；调用者直接 spawn(argv[0], argv.slice(1))，不得 shell:true。
 * env 为需合并到宿主基础环境的非秘密 patch。dispose 须在 ssh 退出/启动失败/关闭时调用。
 * password 只支持目标身份；跳板须 agent/无口令 key，OTP、确认和 key passphrase 不自动回答。
 * fs 为 node:fs/promises 形状；计时器/网络注入用于独立验证。仅支持 Linux。
 */
export async function prepareSshLaunch(options, dependencies = {}) {
  const {
    signal,
    fs = nodeFs,
    createServer = nodeCreateServer,
    runtimeDir = tmpdir(),
    helperClientPath = fileURLToPath(new URL('./ssh-askpass-client.cjs', import.meta.url)),
    platform = process.platform,
    setTimeout: schedule = globalThis.setTimeout,
    clearTimeout: cancel = globalThis.clearTimeout,
  } = dependencies
  if (platform !== 'linux') throw safeError('SSH_PLATFORM_UNSUPPORTED')
  if (signal?.aborted) throw safeError('ABORT_ERR')
  let { password, ...publicConfig } = validateSshOptions(options)
  options = undefined
  const ttlMs = bounded(dependencies.ttlMs, DEFAULT_TTL_MS, DEFAULT_TTL_MS, 'ttlMs')
  const connectionTimeoutMs = bounded(dependencies.connectionTimeoutMs, DEFAULT_CONNECTION_TIMEOUT_MS, DEFAULT_CONNECTION_TIMEOUT_MS, 'connectionTimeoutMs')
  const maxRequests = bounded(dependencies.maxRequests, DEFAULT_MAX_REQUESTS, 32, 'maxRequests')
  if (typeof runtimeDir !== 'string' || !isAbsolute(runtimeDir) || CONTROL.test(runtimeDir)) invalid('runtimeDir')
  const root = resolve(runtimeDir)
  if (Buffer.byteLength(join(root, '.dsh-ssh-XXXXXX', 'askpass.sock')) > 107) invalid('runtimeDir')
  if (typeof helperClientPath !== 'string' || !isAbsolute(helperClientPath) || CONTROL.test(helperClientPath)) invalid('helperClientPath')

  const argv = ['ssh', '-t', '-p', String(publicConfig.port),
    '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=10',
    '-o', 'TCPKeepAlive=yes', '-o', 'ConnectTimeout=15',
    '-o', 'StrictHostKeyChecking=accept-new']
  if (publicConfig.auth === 'key') argv.push('-i', publicConfig.keyPath)
  if (publicConfig.setEnv) argv.push('-o', 'SetEnv=' + publicConfig.setEnv)
  if (publicConfig.jumpHost) argv.push('-J', publicConfig.jumpHost)
  const forwardArgs = publicConfig.forwards.flatMap((forward) => ['-' + forward.type, forward.bind + (forward.type === 'D' ? '' : ':' + forward.dest)])
  if (forwardArgs.length) argv.push('-o', 'ExitOnForwardFailure=yes', ...forwardArgs)
  if (publicConfig.auth === 'password') {
    // 仅目标的标准 password 认证；禁止 PAM/OTP 模仿提示来索取同一秘密。
    argv.push('-o', 'PreferredAuthentications=password', '-o', 'KbdInteractiveAuthentication=no')
  }
  if (publicConfig.user) argv.push('-l', publicConfig.user)
  argv.push('--', publicConfig.host)
  if (publicConfig.script) {
    argv.push((publicConfig.remoteDir ? 'cd ' + shellQuote(publicConfig.remoteDir) + ' && ' : '') + publicConfig.script)
  } else {
    const script64 = Buffer.from(remoteBootstrap(publicConfig.remoteDir), 'utf8').toString('base64')
    argv.push('bash -c "$(printf %s ' + script64 + ' | base64 -d)"')
  }
  const env = publicConfig.lang ? { LANG: publicConfig.lang } : {}
  // 此私有 Buffer 不进入返回对象；关闭时先清零再释放其他资源。
  let secret = password === undefined ? undefined : Buffer.from(password, 'utf8')
  password = undefined
  const result = { argv, env, ...(publicConfig.localDir ? { cwd: resolve(publicConfig.localDir) } : {}), dispose }
  const resources = []
  const connections = new Set()
  let closed = false
  let lifecycleFailure
  let disposePromise
  let finishSetup
  const setupDone = new Promise((resolveSetup) => { finishSetup = resolveSetup })
  const assertActive = () => { if (closed || signal?.aborted) throw safeError('ABORT_ERR') }
  const backgroundDispose = () => {
    void dispose().catch((error) => { lifecycleFailure ??= error })
  }
  const abort = () => backgroundDispose()

  function dispose() {
    if (disposePromise) return disposePromise
    closed = true
    secret?.fill(0)
    secret = undefined
    for (const connection of connections) connection.destroy()
    disposePromise = (async () => {
      await setupDone
      const errors = []
      // 注册顺序：abort listener → tempdir → server → TTL；严格逆序回收。
      for (const release of resources.reverse()) {
        try { await release() } catch (error) { errors.push(error) }
      }
      if (lifecycleFailure) throw lifecycleFailure
      if (errors.length) throw safeError('SSH_LAUNCH_CLEANUP_FAILED', errors[0])
    })()
    return disposePromise
  }

  let startupFailure
  try {
    if (signal) {
      signal.addEventListener('abort', abort, { once: true })
      resources.push(() => signal.removeEventListener('abort', abort))
      assertActive()
    }
    if (publicConfig.auth === 'password') {
      const tempPath = await fs.mkdtemp(join(root, '.dsh-ssh-'))
      // 删除仅限本次 mkdtemp 返回的直属目录；绝不对未核对的计算路径递归删除。
      if (!isAbsolute(tempPath) || dirname(tempPath) !== root || !/^\.dsh-ssh-[a-z\d_-]+$/i.test(basename(tempPath))) throw safeError('SSH_LAUNCH_START_FAILED')
      resources.push(() => fs.rm(tempPath, { recursive: true, force: true }))
      assertActive()
      await fs.chmod(tempPath, 0o700)
      assertActive()
      const directory = await fs.lstat(tempPath)
      if (!directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o777) !== 0o700) throw safeError('SSH_LAUNCH_START_FAILED')
      const socketPath = join(tempPath, 'askpass.sock')
      const clientPath = join(tempPath, 'client.cjs')
      const launcherPath = join(tempPath, 'askpass')
      const helper = await fs.readFile(helperClientPath)
      assertActive()
      await fs.writeFile(clientPath, helper, { mode: 0o600, flag: 'wx' })
      assertActive()
      // shell 仅作固定 exec 适配层；其正文只有非秘密 node/helper/socket 路径。
      const launcher = '#!/bin/sh\nexec ' + shellQuote(process.execPath) + ' ' + shellQuote(clientPath) + ' ' + shellQuote(socketPath) + ' "$@"\n'
      await fs.writeFile(launcherPath, launcher, { mode: 0o700, flag: 'wx' })
      assertActive()
      let requests = 0
      const server = createServer((socket) => {
        if (closed || requests >= maxRequests || connections.size >= MAX_CONNECTIONS) {
          socket.on('error', () => socket.destroy())
          socket.destroy()
          return
        }
        requests += 1
        connections.add(socket)
        let frame = Buffer.alloc(0)
        let replied = false
        let timer
        socket.on('error', () => socket.destroy())
        socket.once('close', () => {
          connections.delete(socket)
          if (timer !== undefined) {
            try { cancel(timer) } catch (error) { onRuntimeError(error) }
          }
        })
        try {
          timer = schedule(() => socket.destroy(), connectionTimeoutMs)
          timer?.unref?.()
        } catch (error) {
          socket.destroy()
          onRuntimeError(error)
          return
        }
        socket.on('data', (chunk) => {
          if (replied || closed) return
          if (frame.length + chunk.length > MAX_FRAME_BYTES) return socket.destroy()
          frame = Buffer.concat([frame, chunk])
          const newline = frame.indexOf(10)
          if (newline === -1) return
          replied = true
          let allowed = false
          try {
            const request = JSON.parse(frame.subarray(0, newline).toString('utf8'))
            allowed = frame.subarray(newline + 1).length === 0 && request &&
              Object.keys(request).length === 1 && targetPasswordPrompt(request.prompt, publicConfig.host, publicConfig.user)
          } catch {
            // 非法/超限协议帧不向调用方回显内容。
            socket.destroy()
            return
          }
          if (!allowed || !secret) return socket.end('{"ok":false}\n')
          socket.end(JSON.stringify({ ok: true, password: secret.toString('utf8') }) + '\n')
        })
      })
      const onRuntimeError = (error) => {
        lifecycleFailure ??= safeError('SSH_ASKPASS_RUNTIME_FAILED', error)
        backgroundDispose()
      }
      const onServerClose = () => {
        if (!closed) onRuntimeError()
      }
      server.on('error', onRuntimeError)
      server.on('close', onServerClose)
      resources.push(() => new Promise((resolveClose, rejectClose) => {
        for (const connection of connections) connection.destroy()
        server.close((error) => {
          server.removeListener('error', onRuntimeError)
          server.removeListener('close', onServerClose)
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') rejectClose(error)
          else resolveClose()
        })
      }))
      await new Promise((resolveListen, rejectListen) => {
        let settled = false
        const done = (error) => {
          if (settled) return
          settled = true
          try { cancel(timer) } catch (cancelError) { error ??= cancelError }
          signal?.removeEventListener('abort', cancelListen)
          server.removeListener('error', listenError)
          if (error) rejectListen(error)
          else resolveListen()
        }
        const listenError = (error) => done(error)
        const cancelListen = () => done(safeError('ABORT_ERR'))
        const timer = schedule(() => done(safeError('SSH_LAUNCH_START_FAILED')), connectionTimeoutMs)
        server.once('error', listenError)
        signal?.addEventListener('abort', cancelListen, { once: true })
        if (signal?.aborted) return cancelListen()
        try { server.listen(socketPath, () => done()) } catch (error) { done(error) }
      })
      assertActive()
      await fs.chmod(socketPath, 0o600)
      assertActive()
      const ttl = schedule(() => backgroundDispose(), ttlMs)
      resources.push(() => cancel(ttl))
      ttl?.unref?.()
      Object.assign(env, { SSH_ASKPASS: launcherPath, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'dsh-askpass:0' })
    }
    assertActive()
  } catch (error) {
    startupFailure = signal?.aborted || error?.code === 'ABORT_ERR'
      ? safeError('ABORT_ERR') : safeError('SSH_LAUNCH_START_FAILED', error)
  } finally {
    finishSetup()
  }
  if (startupFailure) {
    try { await dispose() } catch (error) {
      // 保留固定的失败阶段码，清理失败只追加安全码，不拼接原异常。
      startupFailure.cleanupCode = error.code
    }
    throw startupFailure
  }
  return result
}
