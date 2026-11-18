/**
 * dsh-terminal-workbench — 文件面板展示逻辑（宿主 + 浏览器共用）。
 *
 * 零依赖；排序是分页稳定性的前提：宿主必须先按同一顺序排好再切片，
 * 否则 offset/limit 会漏项或重复。
 *
 * @module dsh-terminal-workbench/core/fs-format
 */

/** 文件大小 → 人读字符串。用 1024 进制（与 ls -h / Finder 一致）。 */
export function formatSize(bytes) {
  if (bytes === undefined || bytes === null) return ''
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${Math.round(n)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = n
  let index = -1
  do {
    value /= 1024
    index += 1
  } while (value >= 1024 && index < units.length - 1)
  let text = value.toFixed(value < 10 ? 1 : 0)
  /* 1048575 B 先得到 1023.999… KB，四舍五入成 "1024 KB" 很怪；
     跨过阈值就进位到下一单位。 */
  if (Number(text) >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
    text = value.toFixed(value < 10 ? 1 : 0)
  }
  return `${text} ${units[index]}`
}

/** 条目数 → 带千分位的字符串；日志目录动辄上万项，裸数字难读。 */
export function formatCount(n) {
  const value = Number(n)
  if (!Number.isFinite(value)) return '0'
  return Math.floor(value).toLocaleString('en-US')
}

/** 目录优先 + 名称自然排序（file2 排在 file10 前面）。惰性创建，避免每次比较都 new。 */
let collator = null
function getCollator() {
  if (collator === null) {
    collator = new Intl.Collator('zh-Hans', { numeric: true, sensitivity: 'base' })
  }
  return collator
}

/**
 * 条目比较：目录在前，同类按名称自然序。
 * 名称完全相同时按类型再兜一层，保证排序稳定（Array#sort 在 V8 已稳定，
 * 但显式兜底能防止不同引擎/未来实现差异导致分页错位）。
 */
export function compareEntries(a, b) {
  const aDir = a?.type === 'directory'
  const bDir = b?.type === 'directory'
  if (aDir !== bDir) return aDir ? -1 : 1
  const byName = getCollator().compare(String(a?.name ?? ''), String(b?.name ?? ''))
  if (byName !== 0) return byName
  return String(a?.type ?? '').localeCompare(String(b?.type ?? ''))
}

/** 返回排好序的新数组，不改调用方数据。 */
export function sortEntries(entries) {
  if (!Array.isArray(entries)) return []
  return entries.slice().sort(compareEntries)
}

/** 文件类型 → 图标字形。用文字符号而不是 SVG：列表行多，SVG 太重。 */
export function iconOf(entry) {
  if (entry === null || entry === undefined) return '·'
  if (entry.type === 'directory') return '▸'
  if (entry.type !== 'file') return '◇'
  const name = String(entry.name === undefined ? '' : entry.name)
  if (/\.(png|jpe?g|gif|webp|svg|ico|bmp)$/i.test(name)) return '▣'
  if (/\.(zip|tar|gz|bz2|xz|7z|rar)$/i.test(name)) return '▤'
  if (/\.(js|cjs|mjs|ts|tsx|jsx|py|go|rs|java|c|h|cpp|rb|php|sh|zsh|lua)$/i.test(name)) return '⌗'
  if (/\.(json|ya?ml|toml|ini|conf|env|xml)$/i.test(name)) return '⚙'
  if (/\.(md|txt|log|rst)$/i.test(name)) return '≡'
  return '·'
}
