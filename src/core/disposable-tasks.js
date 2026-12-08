/** 单次挂载拥有的延迟任务；释放后旧回调也不能执行副作用。 */
export function createDisposableTasks(timers = globalThis) {
  if (typeof timers.setTimeout !== 'function' || typeof timers.clearTimeout !== 'function') throw new TypeError('延迟任务需要 setTimeout / clearTimeout')
  const pending = new Set()
  let disposed = false
  return {
    guard: callback => (...args) => { if (!disposed) return callback(...args) },
    schedule(callback, delay) {
      if (typeof callback !== 'function') throw new TypeError('延迟任务必须是函数')
      if (!Number.isFinite(delay) || delay < 0) throw new RangeError('延迟时间必须是非负有限数')
      if (disposed) return () => {}
      let token
      token = timers.setTimeout(() => {
        if (!pending.delete(token) || disposed) return
        callback()
      }, delay)
      pending.add(token)
      return () => { if (pending.delete(token)) timers.clearTimeout(token) }
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const token of pending) timers.clearTimeout(token)
      pending.clear()
    },
  }
}
