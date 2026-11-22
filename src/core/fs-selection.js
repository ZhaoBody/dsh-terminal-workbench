/**
 * dsh-terminal-workbench — 文件面板多选（纯逻辑）。
 *
 * 选择规则看着简单，错起来很烦：Ctrl 点重复项要取消、Shift 点要按**当前
 * 可见顺序**连选、刷新后已经不存在的名字必须自动消失。这些都不该埋在
 * 组件闭包里，抽出来逐条测。
 *
 * @module dsh-terminal-workbench/core/fs-selection
 */

/** 只保留非空字符串，顺带去掉重复项（保持首次出现顺序）。 */
function cleanNames(value) {
  const list = Array.isArray(value) ? value : []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (typeof item !== 'string' || item === '' || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

/**
 * Ctrl/Cmd 点击：已选则取消，未选则追加。
 *
 * @param {string[]} selected
 * @param {string} name
 * @returns {string[]}
 */
export function toggleSelection(selected, name) {
  const list = cleanNames(selected)
  if (typeof name !== 'string' || name === '') return list
  return list.includes(name) ? list.filter((item) => item !== name) : list.concat([name])
}

/**
 * Shift 点击：按 `order`（当前渲染顺序）从锚点到目标连选。
 * 锚点或目标不在顺序里时退化成只选目标，避免选出不可见的条目。
 *
 * @param {string[]} order
 * @param {string} anchor
 * @param {string} target
 * @returns {string[]}
 */
export function rangeSelection(order, anchor, target) {
  const names = cleanNames(order)
  if (typeof target !== 'string' || !names.includes(target)) return []
  if (typeof anchor !== 'string' || !names.includes(anchor)) return [target]
  const from = names.indexOf(anchor)
  const to = names.indexOf(target)
  return names.slice(Math.min(from, to), Math.max(from, to) + 1)
}

/**
 * 目录刷新后裁掉已不存在的名字。顺序保持用户点选顺序。
 *
 * @param {string[]} selected
 * @param {string[]} available
 * @returns {string[]}
 */
export function pruneSelection(selected, available) {
  const set = new Set(cleanNames(available))
  return cleanNames(selected).filter((name) => set.has(name))
}

/**
 * 把名字映射回条目，保持选择顺序；名字不存在的忽略。
 *
 * @param {Array<{name?: string}>} entries
 * @param {string[]} selected
 * @returns {Array<{name?: string}>}
 */
export function selectedEntries(entries, selected) {
  const list = Array.isArray(entries) ? entries : []
  const byName = new Map()
  for (const entry of list) {
    if (entry !== null && entry !== undefined && typeof entry.name === 'string') byName.set(entry.name, entry)
  }
  return cleanNames(selected)
    .map((name) => byName.get(name))
    .filter((entry) => entry !== undefined)
}
