/** 连接请求的纯策略；由客户端构建嵌入，所有书签入口共用。 */
export function protocolOf(bookmark = {}) {
  return String(bookmark.protocol || 'ssh').toLowerCase()
}

export function defaultPort(bookmark) {
  return protocolOf(bookmark) === 'telnet' ? 23 : 22
}

export function isTelnetDescriptor(value) {
  return typeof value === 'string' && /^dsh-telnet:/i.test(value)
}

export function shouldSelectShell(value) {
  return typeof value === 'string' && value !== '' && !isTelnetDescriptor(value)
}

export function connectionErrors(bookmark = {}) {
  const errors = {}
  const protocol = protocolOf(bookmark)
  const host = String(bookmark.host ?? '').trim()
  const port = String(bookmark.port ?? '').trim()
  if (!['ssh', 'telnet'].includes(protocol)) errors.protocol = '不支持的连接协议'
  if (host === '') errors.host = '请输入主机地址'
  else if (isTelnetDescriptor(host)) errors.host = '请填写 hostname 或 IP，不能填写终端 descriptor'
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) errors.port = '端口必须是 1–65535 的整数'
  if (protocol === 'telnet' && !['crlf', 'cr', 'lf'].includes(String(bookmark.txLineEnding || 'crlf').toLowerCase())) {
    errors.txLineEnding = '请选择 CRLF、CR 或 LF'
  }
  return errors
}

/** 仅缺失端口兼容旧书签，显式空值或错误值不能被默认值掩盖。 */
export function bookmarkRequest(bookmark = {}) {
  const record = { ...bookmark, port: bookmark.port ?? defaultPort(bookmark) }
  const errors = connectionErrors(record)
  if (Object.keys(errors).length > 0) return { ok: false, errors }
  return { ok: true, bookmark: { ...record, host: String(record.host).trim(), port: Number(record.port), protocol: protocolOf(record) } }
}

/** 防止其他入口发送的损坏 descriptor 绕过校验；错误只返回固定文案。 */
export function shellRequestErrors(value) {
  if (!isTelnetDescriptor(value)) return {}
  if (!value.startsWith('dsh-telnet:')) return { protocol: 'Telnet 连接配置无效，请从书签重新打开' }
  try {
    const decoded = JSON.parse(decodeURIComponent(value.slice('dsh-telnet:'.length)))
    if (!decoded || typeof decoded !== 'object' || decoded.protocol !== 'telnet') return { protocol: 'Telnet 连接配置无效，请从书签重新打开' }
    return connectionErrors(decoded)
  } catch (error) {
    return { protocol: 'Telnet 连接配置无效，请从书签重新打开' }
  }
}
