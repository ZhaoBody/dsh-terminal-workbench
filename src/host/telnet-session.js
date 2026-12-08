import net from 'node:net'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

const IAC = 255
const DONT = 254
const DO = 253
const WONT = 252
const WILL = 251
const SB = 250
const SE = 240

const DEFAULT_LOGIN_PROMPT = /(?:login|username)\s*:\s*$/im
const DEFAULT_PASSWORD_PROMPT = /password\s*:\s*$/im

function asPrompt(value, fallback) {
  if (value instanceof RegExp) return value
  if (typeof value === 'string' && value.trim() !== '') return new RegExp(value, 'im')
  return fallback
}

function asLineEnding(value) {
  if (value === 'cr') return '\r'
  if (value === 'lf') return '\n'
  return '\r\n'
}

/** Telnet 传输与生命周期；依赖注入仅用于隔离 socket 和定时器。 */
export class TelnetSession extends EventEmitter {
  constructor(options = {}, dependencies = {}) {
    super()
    this.options = options
    this.dependencies = {
      createSocket: dependencies.createSocket ?? (() => new net.Socket()),
      setTimeout: dependencies.setTimeout ?? setTimeout,
      clearTimeout: dependencies.clearTimeout ?? clearTimeout,
    }
    this.socket = null
    this.output = new PassThrough()
    // 输出流即使尚无消费者也必须能接收错误；原错误保留并继续通知外部订阅者。
    this.output.on('error', (error) => { this.lastError ??= error })
    this.on('error', (error) => { this.lastError ??= error })
    this.buffer = ''
    this.parserState = 'data'
    this.subnegotiation = []
    this.connected = false
    this.closed = false
    this.authenticated = false
    this.loginSent = false
    this.passwordSent = false
    this.lineEnding = asLineEnding(options.txLineEnding)
    this.loginPrompt = asPrompt(options.loginPrompt, DEFAULT_LOGIN_PROMPT)
    this.passwordPrompt = asPrompt(options.passwordPrompt, DEFAULT_PASSWORD_PROMPT)
    this.timeoutMs = Number.isFinite(Number(options.timeout)) ? Number(options.timeout) : 15000
    this.connectTimer = null
    this.terminateTimer = null
    this.termination = null
  }

  clearTimer(name) {
    if (this[name] !== null) {
      this.dependencies.clearTimeout(this[name])
      this[name] = null
    }
  }

  // 所有关闭路径共用一个出口，先固定状态再通知观察者，避免重入重复完成。
  finish(error) {
    if (this.closed) return
    this.closed = true
    this.connected = false
    this.clearTimer('connectTimer')
    this.clearTimer('terminateTimer')
    if (this.socket !== null && this.socketListeners !== undefined) {
      for (const [event, listener] of Object.entries(this.socketListeners)) {
        this.socket.removeListener(event, listener)
      }
      this.socketListeners = undefined
    }
    this.finishConnect?.(error ?? new Error('Telnet connection closed before connect'))
    this.finishConnect = null
    if (error !== undefined) {
      this.lastError = error
      this.output.destroy(error)
      this.emit('error', error)
    } else this.output.end()
    this.emit('close')
    this.finishTermination?.()
    this.finishTermination = null
  }

  async connect() {
    if (this.closed) throw this.lastError ?? new Error('Telnet session is closed')
    if (this.socket !== null) throw new Error('Telnet session already connected')
    const host = String(this.options.host ?? '').trim()
    const port = Number(this.options.port || 23)
    if (host === '') throw new Error('Telnet host is required')
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('Telnet port is invalid')

    await new Promise((resolve, reject) => {
      let settled = false
      this.finishConnect = (error) => {
        if (settled) return
        settled = true
        if (error !== undefined) reject(error)
        else resolve()
      }
      try {
        const socket = this.dependencies.createSocket()
        this.socket = socket
        // 销毁后仍可能有排队的 error：保留唯一安全监听并记录来源，不重复完成。
        socket.on('error', (error) => {
          if (this.closed) { this.lastError ??= error; return }
          this.destroy(error)
        })
        if (this.closed) {
          socket.destroy()
          return
        }
        this.socketListeners = {
          close: () => this.finish(),
          connect: () => {
            if (this.closed) return
            this.clearTimer('connectTimer')
            this.connected = true
            this.finishConnect?.()
            this.finishConnect = null
            this.emit('connect')
          },
          data: (chunk) => {
            if (this.closed) return
            try { this.consume(chunk) } catch (error) { this.destroy(error) }
          },
        }
        for (const [event, listener] of Object.entries(this.socketListeners)) {
          socket.on(event, listener)
        }
        this.connectTimer = this.dependencies.setTimeout(() => {
          this.destroy(new Error('Telnet connection timed out'))
        }, this.timeoutMs)
        socket.connect({ host, port })
      } catch (error) {
        this.destroy(error)
      }
    })
    return this
  }

  write(data) {
    if (!this.connected || this.socket === null || this.closed) throw new Error('Telnet session is not connected')
    const text = String(data)
    const normalized = this.lineEnding === '\r\n' ? text.replace(/\r(?!\n)/g, '\r\n') : text.replace(/\r\n/g, this.lineEnding).replace(/\r/g, this.lineEnding)
    this.socket.write(normalized)
  }

  end() {
    this.socket?.end()
  }

  destroy(error) {
    this.finish(error)
    if (this.socket !== null && !this.socket.destroyed) {
      // 错误已由 finish 传递，不再给 destroy 重复注入同一错误。
      try { this.socket.destroy() } catch (cause) {
        const failure = new Error('Telnet socket destruction failed', { cause })
        this.lastError = failure
        this.emit('error', failure)
      }
    }
  }

  terminate() {
    if (this.termination !== null) return this.termination
    if (this.closed || this.socket === null) {
      this.finish()
      this.termination = Promise.resolve()
      return this.termination
    }
    this.termination = new Promise((resolve) => { this.finishTermination = resolve })
    // 强制上限不依赖 socket 是否最终发出 close；正常关闭会清除此定时器。
    this.terminateTimer = this.dependencies.setTimeout(() => this.destroy(), 1000)
    try { this.socket.end() } catch (error) { this.destroy(error) }
    return this.termination
  }

  async resize() {
    // 终端尺寸协商沿用原有空实现，本批不扩展 NAWS/TTYPE。
  }

  async inspectActivity() {
    return { state: this.connected ? 'busy' : 'unknown', revision: 0 }
  }

  async inspectForeground() {
    return undefined
  }

  async signalForeground() {
    throw new Error('Telnet sessions do not expose process groups')
  }

  consume(chunk) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    let text = ''
    for (const byte of bytes) {
      if (this.parserState === 'data') {
        if (byte === IAC) this.parserState = 'iac'
        else text += String.fromCharCode(byte)
      } else if (this.parserState === 'iac') {
        if (byte === IAC) {
          text += String.fromCharCode(IAC)
          this.parserState = 'data'
        } else if (byte === SB) {
          this.subnegotiation = []
          this.parserState = 'subnegotiation'
        } else if (byte === DO || byte === DONT || byte === WILL || byte === WONT) {
          this.negotiationCommand = byte
          this.parserState = 'negotiation'
        } else {
          this.parserState = 'data'
        }
      } else if (this.parserState === 'negotiation') {
        this.respondToOption(this.negotiationCommand, byte)
        this.parserState = 'data'
      } else if (this.parserState === 'subnegotiation') {
        if (byte === IAC) this.parserState = 'subnegotiation-iac'
        else this.subnegotiation.push(byte)
      } else if (this.parserState === 'subnegotiation-iac') {
        if (byte === SE) this.parserState = 'data'
        else {
          this.subnegotiation.push(IAC, byte)
          this.parserState = 'subnegotiation'
        }
      }
    }
    if (text !== '') this.emitOutput(text)
  }

  respondToOption(command, option) {
    if (this.socket === null || this.socket.destroyed) return
    if (command === DO) this.socket.write(Buffer.from([IAC, WONT, option]))
    else if (command === WILL) this.socket.write(Buffer.from([IAC, DONT, option]))
  }

  emitOutput(text) {
    this.output.write(Buffer.from(text, 'latin1'))
    this.emit('data', Buffer.from(text, 'latin1'))
    this.buffer = (this.buffer + text).slice(-8192)
    if (!this.authenticated && this.loginSent === false && this.loginPrompt.test(this.buffer)) {
      this.loginSent = true
      if (this.options.username !== undefined) this.write(`${this.options.username}\r`)
    } else if (!this.authenticated && this.passwordSent === false && this.passwordPrompt.test(this.buffer)) {
      this.passwordSent = true
      if (this.options.password !== undefined) this.write(`${this.options.password}\r`)
      this.authenticated = true
    }
  }
}

export const telnetConstants = { IAC, DO, DONT, WILL, WONT, SB, SE }
