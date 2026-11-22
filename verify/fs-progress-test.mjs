#!/usr/bin/env node
/**
 * 传输进度纯逻辑回归。
 *
 * 现场最烦的不是“慢”，而是“看不出是慢还是死了”。这里钉死三件事：
 *   1. 百分比在总字节未知时必须是 null（UI 走不确定进度条，不装 0%）；
 *   2. 速率用滑动窗口，卡住后必须归零，不能继续报一个好看的 ETA；
 *   3. 批次汇总只算真实完成的字节，失败项不计入。
 *
 * 运行：node verify/fs-progress-test.mjs
 */
import assert from 'node:assert'
import {
  percentOf,
  createSpeedMeter,
  formatRate,
  formatEta,
  batchProgress,
} from '../src/core/fs-progress.js'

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

/* ---------- percentOf ---------- */

check('percentOf：正常区间保留一位小数', () => {
  assert.strictEqual(percentOf(0, 100), 0)
  assert.strictEqual(percentOf(1, 3), 33.3)
  assert.strictEqual(percentOf(2, 3), 66.7)
  assert.strictEqual(percentOf(100, 100), 100)
})

check('percentOf：超额按 100 封顶，负数按 0', () => {
  assert.strictEqual(percentOf(200, 100), 100)
  assert.strictEqual(percentOf(-5, 100), 0)
})

check('percentOf：总字节未知/为 0/非数字返回 null', () => {
  assert.strictEqual(percentOf(10, 0), null)
  assert.strictEqual(percentOf(10, undefined), null)
  assert.strictEqual(percentOf(10, NaN), null)
  assert.strictEqual(percentOf(10, -1), null)
  assert.strictEqual(percentOf(undefined, 100), 0)
})

/* ---------- createSpeedMeter ---------- */

check('速率：两个样本算出差值，窗口内保持', () => {
  const meter = createSpeedMeter({ windowMs: 3000 })
  assert.strictEqual(meter.sample(0, 1000), 0)
  const rate = meter.sample(2 * 1024 * 1024, 2000)
  assert.strictEqual(rate, 2 * 1024 * 1024)
  assert.strictEqual(meter.rate(2500), 2 * 1024 * 1024)
})

check('速率：滑出窗口的旧样本被丢弃', () => {
  const meter = createSpeedMeter({ windowMs: 3000 })
  meter.sample(0, 1000)
  meter.sample(1_000_000, 2000)
  meter.sample(2_000_000, 3000)
  /* 4000ms 时 1000ms 的样本已滑出（>3000ms），窗口变成 2000→3000ms，
     这 1 秒只传了 1MB。 */
  const rate = meter.sample(3_000_000, 4000)
  assert.strictEqual(rate, 1_000_000)
})

check('速率：重复时间戳 / 时间倒退不产生负速率', () => {
  const meter = createSpeedMeter({ windowMs: 3000 })
  meter.sample(0, 1000)
  meter.sample(1_000_000, 2000)
  const before = meter.rate(2000)
  assert.strictEqual(meter.sample(500_000, 2000), before, '同毫秒样本忽略')
  assert.strictEqual(meter.sample(100_000, 1500), before, '时间倒退样本忽略')
  assert.ok(meter.rate(2000) >= 0)
})

check('速率：超过两倍窗口没有新样本就归零', () => {
  const meter = createSpeedMeter({ windowMs: 1000 })
  meter.sample(0, 1000)
  meter.sample(1_000_000, 2000)
  assert.strictEqual(meter.rate(2000), 1_000_000)
  assert.strictEqual(meter.rate(5000), 0, '卡住后不能继续报速率')
})

check('速率：reset 清空样本', () => {
  const meter = createSpeedMeter({ windowMs: 1000 })
  meter.sample(0, 1000)
  meter.sample(1_000_000, 2000)
  meter.reset()
  assert.strictEqual(meter.rate(2000), 0)
  assert.deepStrictEqual(meter.samples(), [])
})

/* ---------- formatRate / formatEta ---------- */

check('速率文案：B / KB / MB / GB 分档', () => {
  assert.strictEqual(formatRate(0), '')
  assert.strictEqual(formatRate(-1), '')
  assert.strictEqual(formatRate(512), '512 B/s')
  assert.strictEqual(formatRate(1536), '1.5 KB/s')
  assert.strictEqual(formatRate(3 * 1024 * 1024), '3.0 MB/s')
  assert.strictEqual(formatRate(2 * 1024 * 1024 * 1024), '2.00 GB/s')
})

check('剩余时间文案：秒 / 分 / 时，空值不显示', () => {
  assert.strictEqual(formatEta(0), '')
  assert.strictEqual(formatEta(-3), '')
  assert.strictEqual(formatEta(0.4), '<1s')
  assert.strictEqual(formatEta(3.2), '4s')
  assert.strictEqual(formatEta(60), '1m')
  assert.strictEqual(formatEta(80), '1m 20s')
  assert.strictEqual(formatEta(3600), '1h')
  assert.strictEqual(formatEta(3900), '1h 5m')
})

/* ---------- batchProgress ---------- */

check('批次汇总：完成项按全量、进行中按已传、失败项不计入', () => {
  const out = batchProgress([
    { size: 100, status: 'done' },
    { size: 100, status: 'pending', loaded: 40 },
    { size: 100, status: 'failed', loaded: 60 },
    { size: 100, status: 'skipped' },
  ])
  assert.strictEqual(out.total, 4)
  assert.strictEqual(out.done, 1)
  assert.strictEqual(out.pending, 1)
  assert.strictEqual(out.failed, 1)
  assert.strictEqual(out.skipped, 1)
  assert.strictEqual(out.totalBytes, 400)
  assert.strictEqual(out.loadedBytes, 140)
  assert.strictEqual(out.percent, 35)
})

check('批次汇总：空列表与非法条目不炸', () => {
  assert.deepStrictEqual(batchProgress([]), {
    total: 0,
    done: 0,
    failed: 0,
    skipped: 0,
    pending: 0,
    totalBytes: 0,
    loadedBytes: 0,
    percent: null,
  })
  const out = batchProgress([null, {}, { size: -1, loaded: -1, status: 'done' }])
  assert.strictEqual(out.total, 3)
  assert.strictEqual(out.done, 1)
  assert.strictEqual(out.totalBytes, 0)
  assert.strictEqual(out.percent, null)
})

check('批次汇总：全部完成是 100%，全失败是 0%', () => {
  const done = batchProgress([
    { size: 10, status: 'done' },
    { size: 20, status: 'done' },
  ])
  assert.strictEqual(done.percent, 100)
  const failed = batchProgress([
    { size: 10, status: 'failed' },
    { size: 20, status: 'failed' },
  ])
  assert.strictEqual(failed.percent, 0)
})

console.log(`\n== 传输进度：${passed}/${passed + failed} 通过`)
if (failed > 0) {
  for (const item of failures) console.error(item.error)
  process.exit(1)
}
