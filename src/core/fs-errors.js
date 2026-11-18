/**
 * dsh-terminal-workbench — 文件错误分类与重试判定（宿主 + 浏览器共用）。
 *
 * 目标：前端只按 `category` / `retryable` 分支，不解析中文文案；
 * 宿主只按 `httpStatus` 回状态码，不再手写三元表达式。新增错误码时
 * 只改这一张表，两端同时生效。
 *
 * @module dsh-terminal-workbench/core/fs-errors
 */

/**
 * 错误码表。
 *
 * `retryable` 表示「同样的请求再试一次有机会成功」，不是「值得重试」的
 * 主观判断：权限、参数、冲突类重试多少次都一样，标 false。
 * `maxAttempts` 是**额外重试次数**（不含第一次）。
 */
export const FS_ERRORS = {
  FS_NOT_FOUND: { category: 'notfound', httpStatus: 404, retryable: false, message: '远端路径不存在' },
  FS_NOT_OBSERVED: { category: 'notfound', httpStatus: 404, retryable: false, message: '尚未观测到该文件' },
  FS_PERMISSION_DENIED: { category: 'permission', httpStatus: 403, retryable: false, message: '远端拒绝访问' },
  FS_EXISTS: { category: 'conflict', httpStatus: 409, retryable: false, message: '远端文件已存在' },
  FS_STALE_VERSION: { category: 'conflict', httpStatus: 409, retryable: false, message: '文件版本已变化' },
  FS_DIR_NOT_EMPTY: { category: 'conflict', httpStatus: 409, retryable: false, message: '目录非空' },
  FS_INVALID_ARGUMENT: { category: 'invalid', httpStatus: 400, retryable: false, message: '参数不合法' },
  FS_IS_DIRECTORY: { category: 'invalid', httpStatus: 400, retryable: false, message: '目标是目录' },
  FS_NOT_DIRECTORY: { category: 'invalid', httpStatus: 400, retryable: false, message: '目标不是目录' },
  FS_NOT_REGULAR_FILE: { category: 'invalid', httpStatus: 400, retryable: false, message: '目标不是普通文件' },
  FS_NOT_TEXT: { category: 'invalid', httpStatus: 400, retryable: false, message: '文件不是文本' },
  FS_AMBIGUOUS_EDIT: { category: 'invalid', httpStatus: 400, retryable: false, message: '要替换的文本不唯一' },
  FS_EDIT_NOT_FOUND: { category: 'invalid', httpStatus: 400, retryable: false, message: '找不到要替换的文本' },
  FS_UNSUPPORTED: { category: 'invalid', httpStatus: 400, retryable: false, message: '当前版本不支持该操作' },
  FS_TOO_LARGE: { category: 'tooLarge', httpStatus: 413, retryable: false, message: '文件或请求体过大' },
  FS_TOO_MANY_FILES: { category: 'tooLarge', httpStatus: 400, retryable: false, message: '归档文件数超过上限' },
  FS_ARCHIVE_TOO_LARGE: { category: 'tooLarge', httpStatus: 400, retryable: false, message: '归档总大小超过上限' },
  FS_CHECKSUM_MISMATCH: { category: 'checksum', httpStatus: 500, retryable: true, maxAttempts: 1, message: '传输校验不一致' },
  FS_TIMEOUT: { category: 'timeout', httpStatus: 504, retryable: true, maxAttempts: 2, message: '请求超时' },
  FS_NETWORK: { category: 'network', httpStatus: 502, retryable: true, maxAttempts: 3, message: '网络连接中断' },
  FS_IO_ERROR: { category: 'io', httpStatus: 500, retryable: true, maxAttempts: 2, message: '远端 I/O 失败' },
  FS_CANCELLED: { category: 'cancelled', httpStatus: 499, retryable: false, message: '操作已取消' },
}

/** 所有合法错误码，给测试和调试用。 */
export const FS_CODES = Object.freeze(Object.keys(FS_ERRORS))

const DEFAULT_ENTRY = { category: 'unknown', httpStatus: 500, retryable: false, message: '未知错误' }

/** 从任意 error 上取错误码（字符串 / Error / 普通对象都吃）。 */
export function errorCodeOf(error) {
  if (typeof error === 'string') return error
  const code = error?.code
  return typeof code === 'string' ? code : ''
}

/**
 * 把 fetch 的非 JSON 响应翻译成错误码。
 * 宿主正常返回 `{ok:false, code}`，这条只处理网关/代理直接回状态码的情况。
 */
export function classifyHttpStatus(status) {
  const n = Number(status)
  if (n === 401 || n === 403) return 'FS_PERMISSION_DENIED'
  if (n === 404) return 'FS_NOT_FOUND'
  if (n === 409) return 'FS_EXISTS'
  if (n === 413) return 'FS_TOO_LARGE'
  if (n === 408 || n === 504) return 'FS_TIMEOUT'
  if (n === 429 || n === 502 || n === 503) return 'FS_NETWORK'
  if (n >= 500) return 'FS_IO_ERROR'
  if (n >= 400) return 'FS_INVALID_ARGUMENT'
  return ''
}

/** 网络层错误（fetch 失败 / socket 断开）没有 code，只能按名字与文案识别。 */
function looksLikeNetwork(error) {
  const name = String(error?.name ?? '')
  const text = String(error?.message ?? error ?? '')
  if (name === 'TypeError' && /fetch|network|load failed/i.test(text)) return true
  return /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|ENOTFOUND|socket hang up|network error/i.test(text)
}

/**
 * 统一分类。
 *
 * @param {unknown} error
 * @returns {{code: string, category: string, retryable: boolean, maxAttempts: number, httpStatus: number, message: string}}
 */
export function classifyFsError(error) {
  /* 用户取消优先：AbortController 触发的 AbortError 不该被当成超时重试。 */
  if (error?.name === 'AbortError') {
    return { code: 'FS_CANCELLED', ...FS_ERRORS.FS_CANCELLED, maxAttempts: 0, message: String(error?.message || FS_ERRORS.FS_CANCELLED.message) }
  }
  if (error?.name === 'TimeoutError') {
    return { code: 'FS_TIMEOUT', ...FS_ERRORS.FS_TIMEOUT, message: String(error?.message || FS_ERRORS.FS_TIMEOUT.message) }
  }
  const code = errorCodeOf(error)
  const entry = FS_ERRORS[code]
  if (entry !== undefined) {
    return {
      code,
      category: entry.category,
      retryable: entry.retryable === true,
      maxAttempts: entry.maxAttempts ?? 0,
      httpStatus: entry.httpStatus,
      message: String(error?.message || entry.message),
    }
  }
  if (looksLikeNetwork(error)) {
    const net = FS_ERRORS.FS_NETWORK
    return { code: 'FS_NETWORK', ...net, message: String(error?.message || net.message) }
  }
  /* 未知错误按 I/O 处理：宿主仍回 500，但前端不要自动重试。 */
  const fallback = { ...FS_ERRORS.FS_IO_ERROR, retryable: false, maxAttempts: 0 }
  return {
    code: 'FS_IO_ERROR',
    ...fallback,
    message: String(error?.message || fallback.message),
  }
}

/** 是否值得再试一次（不含次数判断，次数由调用方的重试状态机管）。 */
export function isRetryableError(error) {
  return classifyFsError(error).retryable === true
}

/** 错误码 → 默认中文文案（前端 `text()` 取不到翻译时的兜底）。 */
export function messageOfCode(code) {
  return FS_ERRORS[code]?.message ?? DEFAULT_ENTRY.message
}
