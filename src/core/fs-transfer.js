/**
 * dsh-terminal-workbench — 传输计划、分页窗口与重试退避（宿主 + 浏览器共用）。
 *
 * 这里只放**可判定**的逻辑：给定输入算出目录集合、分页边界、下一次重试的
 * 等待时间。真正的 IO 在 lib/remote-fs.js 与 src/fs-panel.js。
 *
 * @module dsh-terminal-workbench/core/fs-transfer
 */

import { classifyFsError } from './fs-errors.js'
import { validateRelativePath } from './fs-path.js'

/** 目录按段数升序：先建父目录，再建子目录。 */
function byDepth(a, b) {
  const da = a === '' ? 0 : a.split('/').length
  const db = b === '' ? 0 : b.split('/').length
  if (da !== db) return da - db
  return a.localeCompare(b)
}

/** 从 `webkitRelativePath` 里识别共同根目录；没有共同根返回 null。 */
function detectRoot(relativePaths) {
  let root = null
  for (const rel of relativePaths) {
    const cut = rel.indexOf('/')
    if (cut <= 0) return null
    const first = rel.slice(0, cut)
    if (root === null) root = first
    else if (root !== first) return null
  }
  return root
}

/**
 * 把浏览器选中的文件列表（含 `webkitRelativePath`）整理成上传计划。
 *
 * @param {Array<{name?: string, size?: number, webkitRelativePath?: string}>} files
 * @param {{rootName?: string}} [opts]
 * @returns {{
 *   rootName: string,
 *   directories: string[],
 *   items: Array<{file: any, relativePath: string, dirRelative: string, name: string, size: number}>,
 *   totalBytes: number,
 *   skipped: Array<{name: string, reason: string}>
 * }}
 */
export function planUpload(files, opts = {}) {
  const list = Array.isArray(files) ? files : []
  const relativePaths = list.map((file) => String(file?.webkitRelativePath || file?.name || ''))
  const declaredRoot = typeof opts.rootName === 'string' && opts.rootName !== '' ? opts.rootName : null
  const root = declaredRoot ?? detectRoot(relativePaths)
  const directories = new Set()
  const items = []
  const skipped = []
  let totalBytes = 0

  for (let index = 0; index < list.length; index += 1) {
    const file = list[index]
    const relativePath = relativePaths[index]
    const check = validateRelativePath(relativePath)
    if (!check.ok) {
      skipped.push({ name: relativePath, reason: check.reason })
      continue
    }
    let inner = relativePath
    if (root !== null) {
      if (!relativePath.startsWith(`${root}/`)) {
        skipped.push({ name: relativePath, reason: `不在根目录 ${root} 下` })
        continue
      }
      inner = relativePath.slice(root.length + 1)
    }
    const segments = inner.split('/')
    const name = segments[segments.length - 1]
    const dirRelative = segments.length > 1 ? segments.slice(0, -1).join('/') : ''
    if (root !== null) directories.add(dirRelative === '' ? root : `${root}/${dirRelative}`)
    else if (dirRelative !== '') directories.add(dirRelative)
    const size = Number(file?.size)
    const safeSize = Number.isFinite(size) && size >= 0 ? size : 0
    totalBytes += safeSize
    items.push({ file, relativePath, dirRelative, name, size: safeSize })
  }

  return {
    rootName: root ?? '',
    directories: [...directories].sort(byDepth),
    items,
    totalBytes,
    skipped,
  }
}

/**
 * 指数退避 + 抖动。`attempt` 从 0 开始（第一次重试的等待）。
 * 注入 `rng` 让测试能断言精确值，生产环境用 Math.random。
 *
 * @param {number} attempt
 * @param {{baseMs?: number, maxMs?: number, jitterRatio?: number, rng?: () => number}} [opts]
 * @returns {number}
 */
export function backoffDelay(attempt, opts = {}) {
  const baseMs = Number(opts.baseMs) > 0 ? Number(opts.baseMs) : 500
  const maxMs = Number(opts.maxMs) > 0 ? Number(opts.maxMs) : 8000
  const jitterRatio = Number.isFinite(Number(opts.jitterRatio)) ? Math.max(0, Number(opts.jitterRatio)) : 0.2
  const rng = typeof opts.rng === 'function' ? opts.rng : Math.random
  const step = Math.max(0, Math.floor(Number(attempt) || 0))
  const raw = Math.min(maxMs, baseMs * 2 ** step)
  const jitter = raw * jitterRatio * (rng() * 2 - 1)
  return Math.max(0, Math.round(raw + jitter))
}

/** 新建重试状态。`maxAttempts` 是额外重试次数（不含第一次）。 */
export function createRetryState(maxAttempts = 2) {
  const limit = Number.isFinite(Number(maxAttempts)) ? Math.max(0, Math.floor(Number(maxAttempts))) : 2
  return { attempt: 0, maxAttempts: limit }
}

/**
 * 一次失败后决定「重试还是放弃」。
 *
 * @param {{attempt: number, maxAttempts: number}} state
 * @param {unknown} error
 * @param {{baseMs?: number, maxMs?: number, jitterRatio?: number, rng?: () => number}} [opts]
 * @returns {{action: 'retry'|'fail', attempt: number, delayMs: number, code: string, reason: string}}
 */
export function nextRetry(state, error, opts = {}) {
  const info = classifyFsError(error)
  const used = Math.max(0, Math.floor(Number(state?.attempt) || 0))
  const limit = Math.max(0, Math.floor(Number(state?.maxAttempts) || 0))
  if (!info.retryable) {
    return { action: 'fail', attempt: used, delayMs: 0, code: info.code, reason: info.message }
  }
  if (used >= limit) {
    return { action: 'fail', attempt: used, delayMs: 0, code: info.code, reason: '重试次数已用尽' }
  }
  return {
    action: 'retry',
    attempt: used + 1,
    delayMs: backoffDelay(used, opts),
    code: info.code,
    reason: info.message,
  }
}

/**
 * 计算一页的边界。`limit <= 0` 表示「全部」（旧前端行为），但仍受 maxLimit 约束。
 *
 * @param {number} total
 * @param {number} offset
 * @param {number} limit
 * @param {{maxLimit?: number}} [opts]
 */
export function pageWindow(total, offset, limit, opts = {}) {
  const maxLimit = Number(opts.maxLimit) > 0 ? Math.floor(Number(opts.maxLimit)) : 1000
  const size = Math.max(0, Math.floor(Number(total) || 0))
  let start = Math.floor(Number(offset) || 0)
  if (start < 0) start = 0
  if (start > size) start = size
  let take = Math.floor(Number(limit) || 0)
  if (take <= 0) take = size - start
  if (take > maxLimit) take = maxLimit
  const end = Math.min(size, start + take)
  return {
    offset: start,
    limit: take,
    count: end - start,
    hasMore: end < size,
    nextOffset: end,
  }
}

/** 合并下一页，按 name 去重（目录内容在翻页期间变化时防止重复行）。 */
export function mergePage(prev, next) {
  const base = Array.isArray(prev) ? prev : []
  const incoming = Array.isArray(next) ? next : []
  const seen = new Set(base.map((entry) => String(entry?.name ?? '')))
  const merged = base.slice()
  for (const entry of incoming) {
    const name = String(entry?.name ?? '')
    if (seen.has(name)) continue
    seen.add(name)
    merged.push(entry)
  }
  return merged
}

/** 批次统计：给上传结束后的汇总条用。 */
export function summarizeBatch(items) {
  const list = Array.isArray(items) ? items : []
  let done = 0
  let failed = 0
  let skipped = 0
  let pending = 0
  let bytes = 0
  for (const item of list) {
    const status = String(item?.status ?? 'pending')
    if (status === 'done') {
      done += 1
      bytes += Number(item?.size) || 0
    } else if (status === 'failed') failed += 1
    else if (status === 'skipped') skipped += 1
    else pending += 1
  }
  return { done, failed, skipped, pending, bytes }
}
