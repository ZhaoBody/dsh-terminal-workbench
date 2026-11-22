#!/usr/bin/env node
/**
 * 文件面板多选纯逻辑回归。
 *
 * 现场风险：Shift 连选跨了隐藏条目、刷新后删掉了不存在的名字、Ctrl 点重复项
 * 没取消——都会让“批量删除”多删或少删。这里把选择规则逐条钉死。
 *
 * 运行：node verify/fs-selection-test.mjs
 */
import assert from 'node:assert'
import {
  toggleSelection,
  rangeSelection,
  pruneSelection,
  selectedEntries,
} from '../src/core/fs-selection.js'

let passed = 0
let failed = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed += 1
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n      ${error?.message ?? error}`)
  }
}

check('toggle：未选追加，已选取消', () => {
  assert.deepStrictEqual(toggleSelection([], 'a'), ['a'])
  assert.deepStrictEqual(toggleSelection(['a'], 'b'), ['a', 'b'])
  assert.deepStrictEqual(toggleSelection(['a', 'b'], 'a'), ['b'])
})

check('toggle：空名字与重复项不进选择', () => {
  assert.deepStrictEqual(toggleSelection(['a', 'a'], 'b'), ['a', 'b'])
  assert.deepStrictEqual(toggleSelection(['a'], ''), ['a'])
  assert.deepStrictEqual(toggleSelection(null, 'a'), ['a'])
})

check('range：按可见顺序连选（含反向）', () => {
  const order = ['a', 'b', 'c', 'd']
  assert.deepStrictEqual(rangeSelection(order, 'b', 'd'), ['b', 'c', 'd'])
  assert.deepStrictEqual(rangeSelection(order, 'd', 'b'), ['b', 'c', 'd'])
  assert.deepStrictEqual(rangeSelection(order, 'b', 'b'), ['b'])
})

check('range：锚点不在顺序里时只选目标', () => {
  const order = ['a', 'b', 'c']
  assert.deepStrictEqual(rangeSelection(order, 'x', 'b'), ['b'])
  assert.deepStrictEqual(rangeSelection(order, '', 'b'), ['b'])
  assert.deepStrictEqual(rangeSelection(order, 'a', 'x'), [])
})

check('prune：刷新后裁掉不存在的名字，保持顺序', () => {
  assert.deepStrictEqual(pruneSelection(['c', 'a', 'x'], ['a', 'b', 'c']), ['c', 'a'])
  assert.deepStrictEqual(pruneSelection(['x'], ['a']), [])
  assert.deepStrictEqual(pruneSelection(null, ['a']), [])
})

check('selectedEntries：按选择顺序映射，缺项忽略', () => {
  const entries = [{ name: 'a' }, { name: 'b' }, { name: 'c' }]
  assert.deepStrictEqual(selectedEntries(entries, ['c', 'a']), [{ name: 'c' }, { name: 'a' }])
  assert.deepStrictEqual(selectedEntries(entries, ['x', 'b']), [{ name: 'b' }])
  assert.deepStrictEqual(selectedEntries(null, ['a']), [])
})

console.log(`\n== 文件多选：${passed}/${passed + failed} 通过`)
if (failed > 0) {
  for (const item of failures) console.error(item.error)
  process.exit(1)
}
