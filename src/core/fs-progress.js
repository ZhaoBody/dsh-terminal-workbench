/**
 * dsh-terminal-workbench — 传输进度、速率与剩余时间（宿主 + 浏览器共用）。
 *
 * 只放可判定的纯逻辑：给定「已传字节 / 总字节 / 时间样本」算出百分比、速率、
 * ETA 和批次汇总。真正的 IO 与 UI 状态在 src/fs-panel.js。
 *
 * 设计取舍：
 *   - 速率用**滑动窗口**而不是累计平均：传了 5 分钟、最后 10 秒掉到 100KB/s，
 *     累计平均仍然好看，ETA 会骗人。窗口默认 3 秒，样本至少 2 个才出速率。
 *   - `now` 可注入，回归测试不依赖真实时钟。
 *   - 总字节未知时百分比返回 null，UI 显示不确定进度条，而不是假 0%。
 *
 * @module dsh-terminal-workbench/core/fs-progress
 */

/**
 * 百分比：0–100，保留一位小数；总字节未知/为 0 时返回 null。
 *
 * @param {number} loaded
 * @param {number} total
 * @returns {number|null}
 */
export function percentOf(loaded, total) {
  const size = Number(total)
  const done = Number(loaded)
  if (!Number.isFinite(size) || size <= 0) return null
  const ratio = (Number.isFinite(done) ? Math.max(0, done) : 0) / size
  return Math.round(Math.min(1, ratio) * 1000) / 10
}

/**
 * 滑动窗口速率计。
 *
 * @param {{windowMs?: number, now?: () => number}} [opts]
 * @returns {{
 *   sample: (loaded: number, at?: number) => number,
 *   rate: (at?: number) => number,
 *   reset: () => void,
 *   samples: () => Array<{loaded: number, at: number}>
 * }}
 */
export function createSpeedMeter(opts = {}) {
  const windowMs = Number(opts.windowMs) > 0 ? Number(opts.windowMs) : 3000
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now()
  let samples = []
  let lastRate = 0
  let lastAt = 0

  const reset = () => {
    samples = []
    lastRate = 0
    lastAt = 0
  }

  /**
   * 记录一个样本并返回当前速率（字节/秒）。
   * 同一毫秒的重复样本、时间倒退的样本直接忽略——XHR 的 progress 事件
   * 在断线重连时可能乱序，不能让它把窗口算成负速率。
   */
  const sample = (loaded, at = clock()) => {
    const value = Number(loaded)
    const time = Number(at)
    if (!Number.isFinite(value) || !Number.isFinite(time)) return lastRate
    if (samples.length > 0 && time <= samples[samples.length - 1].at) return lastRate
    samples.push({ loaded: Math.max(0, value), at: time })
    /* 至少留两个样本，否则短传（<1 秒）永远算不出速率。 */
    while (samples.length > 2 && time - samples[0].at > windowMs) samples.shift()
    const first = samples[0]
    const last = samples[samples.length - 1]
    const seconds = (last.at - first.at) / 1000
    if (seconds >= 0.2) {
      const rate = (last.loaded - first.loaded) / seconds
      if (Number.isFinite(rate) && rate >= 0) lastRate = rate
      lastAt = last.at
    }
    return lastRate
  }

  /**
   * 当前速率。超过两倍窗口没有新样本就归零：传输卡住时 ETA 不应该
   * 继续显示“还剩 3 秒”。
   */
  const rate = (at = clock()) => {
    if (lastAt === 0) return 0
    if (Number.isFinite(at) && at - lastAt > windowMs * 2) return 0
    return lastRate
  }

  return { sample, rate, reset, samples: () => samples.slice() }
}

/** 速率文案：0 / 负数 / 非数字返回空串，UI 直接不显示这一段。 */
export function formatRate(bytesPerSecond) {
  const value = Number(bytesPerSecond)
  if (!Number.isFinite(value) || value <= 0) return ''
  if (value < 1024) return `${Math.round(value)} B/s`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB/s`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB/s`
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB/s`
}

/** 剩余时间文案：<1s / 42s / 3m 20s / 1h 5m。 */
export function formatEta(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value <= 0) return ''
  if (value < 1) return '<1s'
  if (value < 60) return `${Math.ceil(value)}s`
  if (value < 3600) {
    const minutes = Math.floor(value / 60)
    const rest = Math.ceil(value % 60)
    return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`
  }
  const hours = Math.floor(value / 3600)
  const minutes = Math.ceil((value % 3600) / 60)
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`
}

/**
 * 批次汇总。条目形状：
 *   { size?: number, loaded?: number, status?: 'pending'|'done'|'failed'|'skipped' }
 *
 * `loadedBytes` 只累计已完成项的全量 + 进行中项的已传字节；失败项不计入，
 * 所以重试后进度会回退——这是有意的，进度必须反映“真实落盘了多少”。
 *
 * @param {Array<{size?: number, loaded?: number, status?: string}>} items
 * @returns {{total: number, done: number, failed: number, skipped: number, pending: number, totalBytes: number, loadedBytes: number, percent: number|null}}
 */
export function batchProgress(items) {
  const list = Array.isArray(items) ? items : []
  let done = 0
  let failed = 0
  let skipped = 0
  let pending = 0
  let totalBytes = 0
  let loadedBytes = 0

  for (const item of list) {
    const size = Number(item?.size) > 0 ? Number(item.size) : 0
    const loaded = Number(item?.loaded) > 0 ? Number(item.loaded) : 0
    const status = String(item?.status ?? 'pending')
    totalBytes += size
    if (status === 'done') {
      done += 1
      loadedBytes += size
    } else if (status === 'failed') {
      failed += 1
    } else if (status === 'skipped') {
      skipped += 1
    } else {
      pending += 1
      loadedBytes += Math.min(size, loaded)
    }
  }

  return {
    total: list.length,
    done,
    failed,
    skipped,
    pending,
    totalBytes,
    loadedBytes,
    percent: percentOf(loadedBytes, totalBytes),
  }
}
