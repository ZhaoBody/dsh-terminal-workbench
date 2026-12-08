'use strict'

// 此文件可复制复用；认证秘密仅经本机私有 socket 传输，不能加入 argv/env/文件正文。
const net = require('node:net')
const path = require('node:path')

const MAX_FRAME_BYTES = 4096
// 4KiB 密码在 JSON 中逐字节转义时最多约 24KiB；响应仍有固定上限。
const MAX_RESPONSE_BYTES = 32768
const TIMEOUT_MS = 5000

function run() {
  const [socketPath, prompt, ...extra] = process.argv.slice(2)
  if (process.platform !== 'linux' || extra.length !== 0 || typeof socketPath !== 'string' ||
      !path.isAbsolute(socketPath) || Buffer.byteLength(socketPath) > 107 ||
      path.basename(socketPath) !== 'askpass.sock' ||
      !path.basename(path.dirname(socketPath)).startsWith('.dsh-ssh-') ||
      typeof prompt !== 'string' || /[\x00-\x08\x0b-\x1f\x7f]/.test(prompt)) {
    process.exitCode = 1
    return
  }
  const request = Buffer.from(JSON.stringify({ prompt }) + '\n')
  if (request.length > MAX_FRAME_BYTES) {
    process.exitCode = 1
    return
  }

  let socket
  let settled = false
  let response = Buffer.alloc(0)
  const timeout = setTimeout(() => finish(), TIMEOUT_MS)
  function finish(password) {
    if (settled) return
    settled = true
    clearTimeout(timeout)
    socket?.destroy()
    if (typeof password !== 'string' || password.length === 0 || /[\r\n\0]/.test(password)) {
      process.exitCode = 1
      return
    }
    // stdout 是 OpenSSH askpass 的唯一响应通道；拒绝和错误路径完全不输出。
    process.stdout.on('error', () => { process.exitCode = 1 })
    process.stdout.write(password + '\n', (error) => {
      if (error) process.exitCode = 1
    })
  }
  try {
    socket = net.createConnection({ path: socketPath })
    socket.once('connect', () => socket.write(request))
    socket.on('error', () => finish())
    socket.on('end', () => finish())
    socket.on('close', () => finish())
    socket.on('data', (chunk) => {
      if (settled) return
      if (response.length + chunk.length > MAX_RESPONSE_BYTES) return finish()
      response = Buffer.concat([response, chunk])
      const newline = response.indexOf(10)
      if (newline === -1) return
      if (response.subarray(newline + 1).length !== 0) return finish()
      try {
        const message = JSON.parse(response.subarray(0, newline).toString('utf8'))
        if (message && message.ok === true && typeof message.password === 'string') finish(message.password)
        else finish()
      } catch {
        finish()
      }
    })
  } catch {
    finish()
  }
}

run()
