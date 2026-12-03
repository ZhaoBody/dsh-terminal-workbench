#!/usr/bin/env node
/**
 * 预览地址拼接回归（纯函数，不建连接、不读文件）。
 *
 * 锁住一件事：远端文件落到宿主缓存后，要拼成 DSH 查看器認得的 Session
 * 文件地址 `dsh-resource://file/session/<会话>/<宿主绝对路径>`，且路径逐段转义。
 *
 * 运行：node verify/preview-address-test.cjs
 */
'use strict'

const fs = require('fs')
const path = require('path')
const vm = require('vm')
const assert = require('assert')

const CLIENT = path.join(__dirname, '..', 'client.js')
const code = fs.readFileSync(CLIENT, 'utf8')

let definition
const storage = new Map()
const localStorage = {
  getItem(key) {
    return storage.has(key) ? storage.get(key) : null
  },
  setItem(key, value) {
    storage.set(key, String(value))
  },
  removeItem(key) {
    storage.delete(key)
  },
}
const sandbox = {
  console,
  window: {
    __ModuleLoader__: { load(value) { definition = value } },
    localStorage,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    setTimeout,
    clearTimeout,
    requestAnimationFrame(fn) { return setTimeout(fn, 0) },
    cancelAnimationFrame(id) { clearTimeout(id) },
  },
  document: {
    createElement() {
      return {
        style: {},
        dataset: {},
        setAttribute() {},
        appendChild() {},
        remove() {},
        addEventListener() {},
        querySelector() { return null },
      }
    },
    head: { appendChild() {} },
    addEventListener() {},
    removeEventListener() {},
  },
  Node: class Node {},
  CustomEvent: class CustomEvent {
    constructor(type, options) {
      this.type = type
      this.detail = options && options.detail
    }
  },
  TextEncoder,
  btoa(value) { return Buffer.from(String(value), 'binary').toString('base64') },
  ResizeObserver: class ResizeObserver { observe() {} disconnect() {} },
  requestAnimationFrame(fn) { return setTimeout(fn, 0) },
  cancelAnimationFrame(id) { clearTimeout(id) },
}
vm.createContext(sandbox)
vm.runInContext(code, sandbox)

const requireStub = (name) => {
  if (name === 'react') {
    return {
      lazy(value) { return value },
      Suspense: function Suspense() {},
      useState() {},
      useEffect() {},
      useRef() {},
      useCallback() {},
      useMemo() {},
      useSyncExternalStore() {},
      createElement() {},
    }
  }
  if (name === 'react-dom') return { createPortal() {} }
  if (name === 'react/jsx-runtime') return { jsx() {}, jsxs() {} }
  if (name === '@deepseek-ai/dsh-client-store') return { defineStore() {} }
  return {}
}
const exported = definition.factory(requireStub)
const preview = exported.__twbPreview
assert.ok(preview && typeof preview.addressOf === 'function', 'client.js 应导出 __twbPreview.addressOf')

let passed = 0
const failures = []
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n    ${error?.message ?? error}`)
  }
}

console.log('\n预览地址')

check('绝对路径拼成 Session 文件地址（保留前导斜杠）', () => {
  assert.strictEqual(
    preview.addressOf('ses_abc', '/home/u/.dsh-twb-preview/boxa/0123456789-notes.md'),
    'dsh-resource://file/session/ses_abc//home/u/.dsh-twb-preview/boxa/0123456789-notes.md',
  )
})

check('中文与空格文件名逐段转义', () => {
  const address = preview.addressOf('ses_abc', '/home/u/preview/日志 1.md')
  assert.strictEqual(
    address,
    'dsh-resource://file/session/ses_abc//home/u/preview/%E6%97%A5%E5%BF%97%201.md',
  )
})

check('空路径不抛异常', () => {
  assert.strictEqual(preview.addressOf('ses_abc', ''), 'dsh-resource://file/session/ses_abc')
})

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  for (const { error } of failures) console.error(error?.stack ?? error)
  process.exitCode = 1
}
