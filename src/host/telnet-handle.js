import { TelnetSession } from './telnet-session.js'

export function parseTelnetDescriptor(value) {
  if (typeof value !== 'string' || !value.startsWith('dsh-telnet:')) return undefined
  try {
    const decoded = decodeURIComponent(value.slice('dsh-telnet:'.length))
    const options = JSON.parse(decoded)
    if (options === null || typeof options !== 'object' || options.protocol !== 'telnet') return undefined
    return options
  } catch {
    // 非法描述符属于探测未命中，保留原有 undefined 契约。
    return undefined
  }
}

export async function connectTelnetHandle(options, signal, dependencies = {}) {
  const abortError = () => new Error('Telnet allocation aborted', { cause: signal?.reason })
  // 预取消在实例化 socket 前结束；不会创建无法交付的连接。
  if (signal?.aborted) throw abortError()
  const session = new TelnetSession(options, dependencies)
  let settled = false
  let resolveDone
  let rejectDone
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  // 未交付 handle 时由 connect 的拒绝通知调用者；此处记录原错误，保留对外 done 的拒绝。
  void done.catch((error) => { session.lastError ??= error })
  const cleanup = () => {
    signal?.removeEventListener('abort', abort)
    session.removeListener('error', onError)
    session.removeListener('close', onClose)
  }
  const onError = (error) => {
    if (settled) return
    settled = true
    cleanup()
    rejectDone(error)
  }
  const onClose = () => {
    if (settled) return
    settled = true
    cleanup()
    resolveDone({ exitCode: 0, signal: null })
  }
  const abort = () => session.destroy(abortError())
  session.once('error', onError)
  session.once('close', onClose)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    if (signal?.aborted) abort()
    await session.connect()
    // connect 已完成但 await 续体执行前仍可能取消，交付前必须再次检查。
    if (signal?.aborted) throw session.lastError ?? abortError()
    // 请求断开不影响已交付终端；此后由 handle.terminate 管理关闭。
    signal?.removeEventListener('abort', abort)
  } catch (error) {
    session.destroy(error)
    cleanup()
    throw error
  }
  return {
    pid: -1,
    output: session.output,
    done,
    write: async (data) => session.write(data),
    resize: async (cols, rows) => session.resize(cols, rows),
    inspectForeground: async () => session.inspectForeground(),
    inspectActivity: async () => session.inspectActivity(),
    signalForeground: async () => session.signalForeground(),
    terminate: () => session.terminate(),
  }
}
