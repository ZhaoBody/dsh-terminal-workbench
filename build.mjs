/**
 * 渲染 chunk 构建脚本：把 src/terminal.js 与 src/fs-panel.js 打成
 * 零外部依赖的模块加载器 chunk。
 *
 * 用法：node build.mjs
 *
 * 缓存破除：DSH 的 chunk URL 形如 client.<name>.js?rev=<入口 client.js 的元数据哈希>，
 * 只改 chunk 不改入口时 rev 不变，浏览器会一直吃 immutable 缓存。
 * 因此这里把每个 chunk 的内容哈希写成入口文件末尾的注释标记，保证每次
 * chunk 变化都会让入口重新计算 rev。标记未变化时不重写文件，避免无谓的
 * 缓存失效。
 */
import { build } from 'esbuild'
import fs from 'node:fs'
import crypto from 'node:crypto'

/**
 * 构建单个 chunk 并写盘，返回内容哈希前 12 位。
 *
 * @param {{entry: string, outfile: string, id: string, chunk: string, banner: string}} opts
 */
async function buildChunk({ entry, outfile, id, chunk, banner }) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2020',
    minify: true,
    external: ['react'],
    loader: { '.css': 'text' },
    write: false,
  })

  const code = result.outputFiles[0].text
  const wrapper = [
    banner,
    'window.__ModuleLoader__.load({',
    `  id: "${id}",`,
    `  chunk: "${chunk}",`,
    '  factory: (require) => {',
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    code,
    '    return module.exports;',
    '  }',
    '});',
  ].join('\n')

  fs.writeFileSync(outfile, wrapper)
  const bytes = fs.readFileSync(outfile)
  const rev = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12)
  console.log(`built ${outfile}: ${bytes.length} bytes; rev ${rev}`)
  return rev
}

const terminalRev = await buildChunk({
  entry: 'src/terminal.js',
  outfile: 'client.terminal.js',
  id: 'dsh-terminal-workbench',
  chunk: 'client.terminal.js',
  banner:
    '/* dsh-terminal-workbench 渲染 chunk：esbuild 产物 + __ModuleLoader__ 包装，请勿手改（改 src/terminal.js 后重跑 build.mjs） */',
})

const panelRev = await buildChunk({
  entry: 'src/fs-panel.js',
  outfile: 'client.fs-panel.js',
  id: 'dsh-terminal-workbench',
  chunk: 'client.fs-panel.js',
  banner:
    '/* dsh-terminal-workbench 文件面板 chunk：esbuild 产物 + __ModuleLoader__ 包装，请勿手改（改 src/fs-panel.js 后重跑 build.mjs） */',
})

/* 把两个 chunk 的哈希写入入口，驱动 DSH 重新计算 rev（缓存破除）。 */
const entryPath = 'client.js'
const entry = fs.readFileSync(entryPath, 'utf8')
const marker = /\/\* chunk-rev: [^\n]*?\*\/\s*$/
const trimmed = entry.replace(/\s+$/, '')
const stamp = `/* chunk-rev: terminal=${terminalRev} fs-panel=${panelRev} */`
const next = marker.test(trimmed) ? `${trimmed.replace(marker, stamp)}\n` : `${trimmed}\n${stamp}\n`
if (next !== entry) fs.writeFileSync(entryPath, next)
console.log(`chunk-rev: terminal=${terminalRev} fs-panel=${panelRev}`)
