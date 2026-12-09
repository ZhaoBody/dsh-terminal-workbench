#!/usr/bin/env node
/**
 * 部署脚本：源码 → 构建 → 打包 → 生产目录。
 *
 * 本脚本是**唯一允许写生产目录**的入口。三层边界：
 *
 *   ① 源码  <repo>/            （git 管，开发态）
 *   ② 产物  <repo>/../dist/     （npm pack 输出 + 解包，git 忽略）
 *   ③ 生产  ~/.dsh/profiles/web/f-dsh-terminal-workbench（DSH 实载）
 *
 * 为什么生产目录用 rsync 真实副本，而不是 symlink 指向 dist：
 *   插件宿主侧 `lib/index.js` 的 `findProfileRoot()` 从包目录向上找同时带
 *   `cordis.yml` 与 `cordis.patch.yml` 的 profile 根，用来在浏览器半侧加载
 *   失败时还原补丁（rescueOnBoot）。Node 按 realpath 解析模块路径，symlink
 *   指到工作区后 realpath 落在工作区树内，向上永远找不到 profile 根，自救
 *   看门狗会写错补丁文件。真实副本则保持包目录在 profile 树下，行为不变。
 *
 * 用法：
 *   node scripts/deploy.mjs          # 构建 + 打包 + 部署
 *   node scripts/deploy.mjs --check  # 只校验，不写生产目录
 *
 * 环境变量：
 *   TWB_PROD_DIR  覆盖生产目录（默认 ~/.dsh/profiles/web/f-dsh-terminal-workbench）
 */
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')
const distRoot = path.resolve(repoRoot, '..', 'dist')
const packageDir = path.join(distRoot, 'package')
const prodDir = process.env.TWB_PROD_DIR ?? path.join(os.homedir(), '.dsh', 'profiles', 'web', 'f-dsh-terminal-workbench')
const stateDirName = '.dsh-terminal-workbench'

const checkOnly = process.argv.includes('--check')

/** 统一的失败出口：打印上下文后以非零码退出。 */
function fail(message) {
  console.error(`\n[deploy] 失败：${message}`)
  process.exit(1)
}

/** 执行外部命令，失败即中止（错误必处：不吞退出码）。 */
function run(command, args, options = {}) {
  console.log(`\n$ ${command} ${args.join(' ')}`)
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    stdio: options.capture ? 'pipe' : 'inherit',
    encoding: 'utf8',
  })
  if (result.error) fail(`${command} 启动失败：${result.error.message}`)
  if (result.status !== 0) {
    const stderr = options.capture ? `\n${result.stderr}` : ''
    fail(`${command} ${args.join(' ')} 退出码 ${result.status}${stderr}`)
  }
  return result.stdout ?? ''
}

/** 读取文件 sha256 前 12 位，用于校验 chunk-rev 标记。 */
function shortHash(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, 12)
}

/** 校验源码树可构建：入口与构建脚本必须存在。 */
function assertSourceReady() {
  for (const rel of ['client.js', 'build.mjs', 'package.json', 'lib/index.js']) {
    if (!fs.existsSync(path.join(repoRoot, rel))) fail(`源码缺少 ${rel}`)
  }
}

/**
 * 校验产物一致性：client.js 末尾的 chunk-rev 标记必须与两个 chunk 的哈希一致。
 * @param {string} root 待校验的包目录
 */
function assertChunkRev(root) {
  const entry = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  const match = entry.match(/\/\* chunk-rev: terminal=([0-9a-f]{12}) fs-panel=([0-9a-f]{12}) \*\//)
  if (!match) fail('client.js 缺少 chunk-rev 标记，请先执行构建')
  const [, terminalRev, panelRev] = match
  const actualTerminal = shortHash(path.join(root, 'client.terminal.js'))
  const actualPanel = shortHash(path.join(root, 'client.fs-panel.js'))
  if (terminalRev !== actualTerminal) fail(`terminal chunk 哈希不一致：标记 ${terminalRev}，实际 ${actualTerminal}`)
  if (panelRev !== actualPanel) fail(`fs-panel chunk 哈希不一致：标记 ${panelRev}，实际 ${actualPanel}`)
  console.log(`  ✓ chunk-rev 一致：terminal=${terminalRev} fs-panel=${panelRev}`)
}

/** 从 npm pack 的 JSON 输出里取打出的 tgz 路径。 */
function packTarball() {
  fs.mkdirSync(distRoot, { recursive: true })
  const stdout = run('npm', ['pack', '--json', '--pack-destination', distRoot], { capture: true })
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch {
    fail(`npm pack 输出无法解析：${stdout.slice(0, 400)}`)
  }
  const filename = parsed?.[0]?.filename
  if (!filename) fail('npm pack 未返回文件名')
  const tgz = path.join(distRoot, filename)
  if (!fs.existsSync(tgz)) fail(`找不到打包产物 ${tgz}`)
  return tgz
}

/** 解包 tgz 到 dist/package（npm pack 内部固定 package/ 前缀）。 */
function extract(tgz) {
  fs.rmSync(packageDir, { recursive: true, force: true })
  run('tar', ['xzf', tgz, '-C', distRoot])
  if (!fs.existsSync(path.join(packageDir, 'package.json'))) fail('解包后缺少 package.json')
}

/** 把产物同步到生产目录，同时保护运行时依赖与本地数据目录。 */
function deployToProd() {
  /* 安全闸：生产目录必须是真实目录。若还是指向源码的 symlink，rsync 会
     顺着链接写进源码树，把开发态和生产态搅在一起——直接拒绝。 */
  if (fs.existsSync(prodDir)) {
    const info = fs.lstatSync(prodDir)
    if (info.isSymbolicLink()) {
      fail(`生产目录是 symlink（-> ${fs.readlinkSync(prodDir)}），请先手动删除：rm ${prodDir}`)
    }
    if (!info.isDirectory()) fail(`生产路径不是目录：${prodDir}`)
  }
  fs.mkdirSync(prodDir, { recursive: true })
  run('rsync', [
    '-a',
    '--delete',
    `--exclude=${stateDirName}`,
    '--exclude=node_modules',
    `${packageDir}/`,
    `${prodDir}/`,
  ])

  /* 运行时依赖不随 npm pack 携带（files 白名单不含 node_modules），
     用软链指回源码依赖树，避免 875M 复制，也保证版本与开发一致。 */
  const modulesLink = path.join(prodDir, 'node_modules')
  if (!fs.existsSync(modulesLink)) {
    const target = path.join(repoRoot, 'node_modules')
    if (!fs.existsSync(target)) fail(`源码依赖目录不存在：${target}`)
    fs.symlinkSync(target, modulesLink, 'dir')
    console.log(`  ✓ node_modules -> ${target}`)
  }

  /* 本地数据目录（书签/快捷命令/自救标记）留在生产目录，位置与旧的 link
     安装一致；首次部署时从源码侧带回。 */
  const prodState = path.join(prodDir, stateDirName)
  const sourceState = path.join(repoRoot, stateDirName)
  if (!fs.existsSync(prodState) && fs.existsSync(sourceState)) {
    fs.cpSync(sourceState, prodState, { recursive: true })
    console.log(`  ✓ 数据目录迁移：${sourceState} -> ${prodState}`)
  }
}

function main() {
  console.log('[deploy] 终端工作台：源码 → 产物 → 生产')
  console.log(`  源码 ${repoRoot}`)
  console.log(`  产物 ${distRoot}`)
  console.log(`  生产 ${prodDir}`)

  assertSourceReady()

  if (checkOnly) {
    assertChunkRev(repoRoot)
    console.log('\n[deploy] 校验通过（--check 未写生产目录）')
    return
  }

  run(process.execPath, ['build.mjs'])
  assertChunkRev(repoRoot)

  const tgz = packTarball()
  console.log(`  ✓ 打包 ${path.basename(tgz)}`)
  extract(tgz)
  assertChunkRev(packageDir)

  deployToProd()
  assertChunkRev(prodDir)

  console.log('\n[deploy] 完成。重启 dsh web 后生效：')
  console.log('  dsh web --host 127.0.0.1 --port 3080')
}

main()
