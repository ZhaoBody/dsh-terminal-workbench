/**
 * dsh-terminal-workbench — 文件面板 HTTP 客户端（浏览器侧）。
 *
 * 从 src/fs-panel.js 抽出的传输层：统一请求/错误形状、XHR 上传进度、
 * fetch 流式下载。组件只关心状态与 UI，不再夹带 URL 拼接和响应解析。
 *
 * @module dsh-terminal-workbench/fs-panel-api
 */

import { classifyHttpStatus } from './core/fs-errors.js'

/** 请求后端。统一把 `{ok:false}` 变成 throw，调用方只写 happy path。 */
async function callApi(method, route, payload, options) {
  var init = { method: method, headers: {} }
  var url = '/__dsh-terminal-workbench/fs' + route
  if (method === 'GET') {
    if (payload !== undefined && payload !== null) {
      var query = new URLSearchParams()
      Object.keys(payload).forEach(function (key) {
        var value = payload[key]
        if (value !== undefined && value !== null) query.set(key, String(value))
      })
      var text = query.toString()
      if (text !== '') url += '?' + text
    }
  } else {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(payload === undefined || payload === null ? {} : payload)
  }
  /* 取消/超时：目录列取和读文件都可能被半死的 SFTP 挂住。
     只给调用方显式传 timeoutMs 的请求加计时器——写操作不能自动超时，
     否则"服务端已成功、前端报超时"会诱导用户重试第二次。 */
  var controller = typeof AbortController === 'function' ? new AbortController() : null
  var timer = 0
  var timedOut = false
  var timeoutMs = options && Number(options.timeoutMs)
  var externalSignal = options && options.signal !== undefined && options.signal !== null ? options.signal : null
  var onExternalAbort = null
  if (controller !== null) {
    init.signal = controller.signal
    if (externalSignal !== null) {
      if (externalSignal.aborted === true) controller.abort()
      else if (typeof externalSignal.addEventListener === 'function') {
        onExternalAbort = function () { controller.abort() }
        externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(function () {
        timedOut = true
        controller.abort()
      }, timeoutMs)
    }
  }
  var response
  try {
    response = await fetch(url, init)
  } catch (error) {
    /* 超时和用户取消都会走到 AbortError，但语义完全不同：
       超时要显示红条并结束 loading，取消则静默丢弃。 */
    if (timedOut) {
      var timeoutError = new Error('请求超时（' + timeoutMs + 'ms）')
      timeoutError.name = 'TimeoutError'
      throw timeoutError
    }
    if (error && error.name === 'AbortError') throw error
    throw new Error('网络请求失败：' + (error && error.message !== undefined ? error.message : error))
  } finally {
    if (timer !== 0) clearTimeout(timer)
    if (onExternalAbort !== null) externalSignal.removeEventListener('abort', onExternalAbort)
  }
  var json
  try {
    json = await response.json()
  } catch (error) {
    throw new Error('服务端返回了非 JSON（HTTP ' + response.status + '）')
  }
  if (json === null || json === undefined || json.ok !== true) {
    /* 带上 code 一起报：`FS_NOT_FOUND` 与 `FS_IO_ERROR` 对用户意味着完全不同的
       下一步动作（前者"刷新一下"，后者"检查网络/权限"）。 */
    var suffix = json === null || json === undefined || json.code === undefined ? '' : '（' + json.code + '）'
    var message = json === null || json === undefined ? '未知错误' : json.error === undefined ? '未知错误' : json.error
    var error = new Error(message + suffix)
    /* 带上 code：上传遇到 FS_EXISTS 要弹覆盖确认，不能靠解析中文文案。 */
    error.code = json === null || json === undefined ? undefined : json.code
    throw error
  }
  return json
}

/** 把宿主/网关返回的错误体统一成带 code 的 Error。 */
function uploadErrorOf(status, text) {
  var json = null
  try {
    json = JSON.parse(text)
  } catch (error) {
    json = null
  }
  if (json !== null && json !== undefined && json.ok === false) {
    var coded = new Error(
      (json.error === undefined ? '上传失败' : String(json.error)) +
        (json.code === undefined ? '' : '（' + json.code + '）'),
    )
    coded.code = json.code
    return coded
  }
  var code = classifyHttpStatus(status)
  var error = new Error('上传失败（HTTP ' + status + '）')
  if (code !== '') error.code = code
  return error
}

/**
 * XHR 上传：只有 `xhr.upload.onprogress` 能在浏览器里拿到真实已发送字节。
 * fetch 的请求体没有可移植的进度事件（ReadableStream 请求体在 Chromium
 * 里仍要求 duplex 且受 CORS/HTTP2 限制），所以这里用 XHR，响应仍是 JSON。
 */
function uploadWithXhr(url, file, opts) {
  return new Promise(function (resolve, reject) {
    var xhr = new XMLHttpRequest()
    var settled = false
    var onAbort = function () {
      try { xhr.abort() } catch (error) { /* 已结束 */ }
    }
    var cleanup = function () {
      if (opts.signal !== undefined && opts.signal !== null && typeof opts.signal.removeEventListener === 'function') {
        opts.signal.removeEventListener('abort', onAbort)
      }
    }
    var finish = function (fn, value) {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }
    var progress = function (loaded, total) {
      if (typeof opts.onProgress !== 'function') return
      try { opts.onProgress(loaded, total) } catch (error) { /* UI 回调失败不影响传输 */ }
    }

    xhr.open('POST', url, true)
    xhr.setRequestHeader('content-type', 'application/octet-stream')
    if (xhr.upload !== undefined && xhr.upload !== null) {
      xhr.upload.onprogress = function (event) {
        if (event !== null && event !== undefined && event.lengthComputable === true) {
          progress(event.loaded, event.total)
        }
      }
    }
    xhr.onload = function () {
      var json = null
      try {
        json = JSON.parse(xhr.responseText)
      } catch (error) {
        json = null
      }
      if (xhr.status >= 200 && xhr.status < 300 && json !== null && json !== undefined && json.ok === true) {
        progress(Number(file.size) || 0, Number(file.size) || 0)
        finish(resolve, json)
        return
      }
      finish(reject, uploadErrorOf(xhr.status, xhr.responseText))
    }
    xhr.onerror = function () {
      var error = new Error('网络请求失败：上传连接中断')
      error.code = 'FS_NETWORK'
      finish(reject, error)
    }
    xhr.ontimeout = function () {
      var error = new Error('上传超时')
      error.name = 'TimeoutError'
      error.code = 'FS_TIMEOUT'
      finish(reject, error)
    }
    xhr.onabort = function () {
      var error = new Error('上传已取消')
      error.name = 'AbortError'
      finish(reject, error)
    }
    if (opts.signal !== undefined && opts.signal !== null && typeof opts.signal.addEventListener === 'function') {
      if (opts.signal.aborted === true) {
        onAbort()
        return
      }
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      xhr.send(file)
    } catch (error) {
      finish(reject, error)
    }
  })
}

/** 没有 XHR 的环境（测试 / 极老浏览器）退回 fetch：没有逐段进度，只在首尾回调。 */
function uploadWithFetch(url, file, opts) {
  var init = {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
  }
  if (opts.signal !== undefined && opts.signal !== null) init.signal = opts.signal
  var size = Number(file.size) || 0
  if (typeof opts.onProgress === 'function') opts.onProgress(0, size)
  return fetch(url, init).then(function (response) {
    /* 优先用 json()：测试替身与部分 polyfill 只实现它；浏览器两者都有。 */
    var body =
      typeof response.json === 'function'
        ? response.json().then(
            function (json) { return { json: json, text: '' } },
            function () { return { json: null, text: '' } },
          )
        : response.text().then(function (text) {
            var json = null
            try {
              json = JSON.parse(text)
            } catch (error) {
              json = null
            }
            return { json: json, text: text }
          })
    return body.then(function (parsed) {
      if (parsed.json !== null && parsed.json !== undefined && parsed.json.ok === true) {
        if (typeof opts.onProgress === 'function') opts.onProgress(size, size)
        return parsed.json
      }
      throw uploadErrorOf(
        response.status,
        parsed.json !== null && parsed.json !== undefined ? JSON.stringify(parsed.json) : parsed.text,
      )
    })
  })
}

/**
 * 带进度的下载：fetch + ReadableStream 逐段读，边读边更新进度与 SHA-256。
 *
 * 只在 ≤ MAX_VERIFY_BYTES 的校验路径使用——大文件仍然走浏览器直链，
 * 不把几百 MB 读进标签页内存。总字节优先取 `Content-Length`，拿不到时
 * 退回调用方给的远端 size；两者都没有就返回 total=0，UI 显示不确定进度。
 *
 * @param {string} url
 * @param {{signal?: AbortSignal, hasher?: {update: Function}, expectedSize?: number, onProgress?: Function}} [opts]
 * @returns {Promise<{blob: Blob, loaded: number, total: number}>}
 */
async function downloadBlobWithProgress(url, opts) {
  var options = opts || {}
  var init = {}
  if (options.signal !== undefined && options.signal !== null) init.signal = options.signal
  var response = await fetch(url, init)
  if (response.ok !== true) {
    var text = ''
    try { text = await response.text() } catch (error) { text = '' }
    var json = null
    try { json = JSON.parse(text) } catch (error) { json = null }
    var code = json !== null && json !== undefined && json.code !== undefined ? json.code : classifyHttpStatus(response.status)
    var error = new Error(
      json !== null && json !== undefined && json.error !== undefined
        ? String(json.error)
        : '下载失败（HTTP ' + response.status + '）',
    )
    if (code !== '') error.code = code
    throw error
  }
  var headerTotal =
    response.headers !== undefined &&
    response.headers !== null &&
    typeof response.headers.get === 'function'
      ? Number(response.headers.get('content-length'))
      : NaN
  var expected = Number(options.expectedSize)
  var total = Number.isFinite(headerTotal) && headerTotal > 0
    ? headerTotal
    : Number.isFinite(expected) && expected > 0
      ? expected
      : 0
  var report = typeof options.onProgress === 'function' ? options.onProgress : null
  var reader =
    response.body !== null && response.body !== undefined && typeof response.body.getReader === 'function'
      ? response.body.getReader()
      : null
  if (reader === null) {
    var blob = await response.blob()
    if (options.hasher !== undefined && options.hasher !== null) {
      options.hasher.update(new Uint8Array(await blob.arrayBuffer()))
    }
    if (report !== null) report(blob.size, blob.size)
    return { blob: blob, loaded: blob.size, total: blob.size }
  }
  var chunks = []
  var loaded = 0
  for (;;) {
    var step = await reader.read()
    if (step.done === true) break
    var chunk = step.value
    chunks.push(chunk)
    loaded += chunk.byteLength
    if (options.hasher !== undefined && options.hasher !== null) options.hasher.update(new Uint8Array(chunk))
    if (report !== null) report(loaded, total || loaded)
  }
  var result = new Blob(chunks, {
    type: response.headers.get('content-type') || 'application/octet-stream',
  })
  return { blob: result, loaded: loaded, total: total || loaded }
}

var fsApi = {
  remotes: function () { return callApi('GET', '/remotes') },
  /* 登记当前 SSH 书签的连接：宿主只放内存，面板随后就能按别名连 SFTP。 */
  connect: function (connection) { return callApi('POST', '/connect', connection) },
  /* 注销动态登记（只影响宿主内存里的书签连接，不动 remotes.json）。
     主要给回归测试收尾用：测试注入的假别名不能留在宿主进程里。 */
  disconnect: function (alias) { return callApi('POST', '/disconnect', { alias: alias }) },
  list: function (path, options) {
    var opts = options || {}
    var payload = { path: path }
    if (opts.offset !== undefined) payload.offset = opts.offset
    if (opts.limit !== undefined) payload.limit = opts.limit
    if (opts.refresh === true) payload.refresh = 1
    return callApi('GET', '/list', payload, { signal: opts.signal, timeoutMs: opts.timeoutMs })
  },
  read: function (path, options) { return callApi('GET', '/read', { path: path }, options) },
  write: function (path, content, version) { return callApi('POST', '/write', { path: path, content: content, version: version }) },
  mkdir: function (path) { return callApi('POST', '/mkdir', { path: path }) },
  move: function (from, to) { return callApi('POST', '/move', { from: from, to: to }) },
  copy: function (from, to) { return callApi('POST', '/copy', { from: from, to: to }) },
  remove: function (path, recursive) { return callApi('POST', '/remove', { path: path, recursive: recursive, confirm: true }) },
  /* 单文件 SHA-256：宿主流式算，不把文件读进前端。 */
  hash: function (path, options) { return callApi('GET', '/hash', { path: path }, options) },
  /* 上传走原始二进制体：文件不经过 JSON/base64，内存占用与文件大小无关。
     options.sha256 是源文件摘要；宿主边收边算，不一致就拒绝发布。
     options.onProgress(loaded, total) 在浏览器里由 XHR 逐段回调。 */
  upload: function (dir, file, overwrite, options) {
    var opts = options || {}
    var url =
      '/__dsh-terminal-workbench/fs/upload?path=' +
      encodeURIComponent(dir) +
      '&name=' +
      encodeURIComponent(file.name) +
      (overwrite === true ? '&overwrite=1' : '') +
      (typeof opts.sha256 === 'string' && opts.sha256 !== '' ? '&sha256=' + encodeURIComponent(opts.sha256) : '')
    if (typeof XMLHttpRequest === 'function') return uploadWithXhr(url, file, opts)
    return uploadWithFetch(url, file, opts)
  },
  /* 下载直接用浏览器导航：由宿主流式回传，前端不把整文件读进内存。
     archive=true 时宿主把目录打成 tar.gz。 */
  downloadUrl: function (path, options) {
    var url = '/__dsh-terminal-workbench/fs/download?path=' + encodeURIComponent(path)
    if (options && options.archive === true) url += '&archive=1'
    return url
  },
}

export { callApi, fsApi, downloadBlobWithProgress }
