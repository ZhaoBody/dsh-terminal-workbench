import {
  parseRemotePath,
  makeRemotePath,
  joinPosixPath as joinRemotePath,
  dirnamePosixPath as parentOf,
  basenamePosixPath as baseNameOf,
} from './core/fs-path.js'
import { formatSize, iconOf } from './core/fs-format.js'
import { classifyFsError, classifyHttpStatus } from './core/fs-errors.js'
import { createRetryState, mergePage, nextRetry, planUpload } from './core/fs-transfer.js'
import { createSha256, hashEquals, shortHash } from './core/fs-checksum.js'
import { batchProgress, createSpeedMeter, formatEta, formatRate, percentOf } from './core/fs-progress.js'
import {
  pruneSelection,
  rangeSelection,
  selectedEntries,
  toggleSelection,
} from './core/fs-selection.js'

    /**
     * dsh-terminal-workbench — 文件面板（前端抽屉）。
     *
     * 定位：挂在终端面板里的**可切换抽屉**，不是独立的侧栏标签页。
     *
     * 为什么不做成 sidebarRightTabs 里的一种标签：
     *   sidebarRightTabs 的每个标签都绑定 `contentId` 体系，需要参与宿主的分栏
     *   宽度协商、激活态、拖拽换位、会话恢复。终端文件面板是"某个终端的附属
     *   视图"——它天然属于某个 tabId，跟着终端开关才符合直觉。做成顶层标签会
     *   出现"终端关了，文件面板还挂着一台已断开的机器"这种状态。
     *
     * 数据通路：浏览器拿不到 `ctx.fs`（那是宿主侧对象），所以全部走 HTTP：
     *   GET  /__dsh-terminal-workbench/fs/remotes
     *   GET  /__dsh-terminal-workbench/fs/list?path=remote:别名:/绝对路径
     *   GET  /__dsh-terminal-workbench/fs/read?path=…
     *   POST /__dsh-terminal-workbench/fs/{write,mkdir,move,copy,remove}
     * 路径一律由**前端拼字符串、宿主侧解析**——前端不做任何路径归一化，
     * 避免两处实现漂移出"前端认为能删、宿主认为不能删"的口径差。
     */







    /**
     * 删除前要不要再问一遍。
     *
     * 规则刻意保守：文件也问——远端没有回收站，`rm` 之后就没了。
     * 函数存在的意义是让"为什么总要问"在代码里有个明确落点，
     * 将来若要加"空目录不问"之类的白名单就改这里。
     */
    function needsConfirmBeforeRemove() {
      return true
    }

    /** 面板可编辑的文件大小上限：与宿主侧 MAX_BODY_BYTES（8MB）对齐，再留 JSON 转义余量。 */
    var MAX_EDIT_BYTES = 6 * 1024 * 1024

    /**
     * 下载/上传做端到端 SHA-256 校验的大小上限。
     *
     * 超过这个大小就把文件整读进浏览器内存，低配现场机器容易把标签页拖死；
     * 大文件走直链下载，只显示远端摘要，不做落盘校验（README 有说明）。
     */
    var MAX_VERIFY_BYTES = 6 * 1024 * 1024

    /**
     * 首屏 / 每次「显示更多」渲染的条目数。
     *
     * 宿主最多返回 2000 条；全部铺成 DOM 时每行 7 个节点，点击任意行
     * 都会触发整表重渲染，低配现场机会明显卡顿。先渲染 300 条，
     * 滚动到底再追加，既保留"一眼看到全部"的浏览方式，又把 DOM 压到 1/6。
     */
    var VISIBLE_STEP = 300

    /** 截取当前要渲染的条目。抽成纯函数，便于回归测试。 */
    function visibleEntries(entries, count) {
      if (!Array.isArray(entries)) return []
      var limit = Number(count)
      if (!Number.isFinite(limit) || limit <= 0) return []
      limit = Math.floor(limit)
      return entries.length > limit ? entries.slice(0, limit) : entries
    }

    /** 下一次「显示更多」的数量，永远不超过总数。 */
    function nextVisibleCount(current, total, step) {
      var next = Number(current) + (Number(step) > 0 ? Number(step) : VISIBLE_STEP)
      return next > total ? total : next
    }

    /** 取消请求时别让 abort 自己抛错打断收尾（重复 abort / 已结束都不该炸）。 */
    function abortQuietly(controller) {
      if (controller === null || controller === undefined) return
      try {
        controller.abort()
      } catch (error) {
        /* 已经结束的请求：什么都不用做 */
      }
    }

    /**
     * 这个文件能不能在面板里直接编辑。
     *
     * 大文件不打开编辑器，而是提示用终端里的 vim——在浏览器 textarea 里
     * 编辑几十 MB 的日志，卡的是用户自己的浏览器。
     */
    function canEditFile(entry) {
      if (entry === null || entry === undefined) return false
      if (entry.type !== 'file') return false
      if (typeof entry.size === 'number' && entry.size > MAX_EDIT_BYTES) return false
      return true
    }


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

    /**
     * 抽屉初始锚点：尽量落到 ssh 会话记到的远端 $PWD。
     *
     * 用户按面板的时机几乎总是"我刚 cd 到这儿，想看看文件"，所以能借到会话的
     * cwd 就别从根目录开始翻。
     *
     * 关键约束：当前书签的别名不在宿主清单里时，**绝不回落到清单里的第一台**。
     * 那等于"书签没登记成功，就随便连另一台机器"——现场会看到完全无关的主机
     * 报错（甚至误操作别人的文件）。这里返回 `missing`，由调用方明确报错。
     * 只有会话本身没给别名时，才允许用清单第一台做手动浏览的起点。
     */
    function initialPathOf(aliases, preferred) {
      if (typeof preferred === 'string' && preferred !== '') {
        var parsed = parseRemotePath(preferred)
        if (parsed !== null) {
          if (aliases.indexOf(parsed.alias) !== -1) return parsed
          return { alias: '', path: '/', missing: parsed.alias }
        }
      }
      if (aliases.length === 0) return { alias: '', path: '/' }
      return { alias: aliases[0], path: '/' }
    }

    /**
     * 生成面板组件。
     *
     * 用工厂而不是直接导出组件：组件要用宿主的 `react` 实例（插件跑在宿主的
     * 模块系统里，自己 import 一份会导致 hooks 报 "Invalid hook call"）。
     * 这里用 createElement 而不是 jsx 运行时：chunk 由 __ModuleLoader__ 加载，
     * 拿不到主 client.js 里的 jsx 变量。
     */
    function createFsPanel(deps) {
      var react = deps.react
      var t = deps.t
      var h = react.createElement

      function FsPanel(props) {
        var aliasesState = react.useState([])
        var cwdState = react.useState({ alias: '', path: '/' })
        var entriesState = react.useState([])
        var loadingState = react.useState(false)
        var errorState = react.useState('')
        var truncatedState = react.useState(false)
        /* 当前已渲染的条目数；目录切换时重置为 VISIBLE_STEP。 */
        var visibleCountState = react.useState(VISIBLE_STEP)
        /* 服务端分页：total 是目录总数，hasMore 表示还有下一页。 */
        var totalState = react.useState(0)
        var hasMoreState = react.useState(false)
        var loadingMoreState = react.useState(false)
        var selectedState = react.useState([])
        var clipboardState = react.useState(null)
        var editorState = react.useState(null)
        var busyState = react.useState(false)
        /* 上传进度：{ name, index, total, phase, retrying, code }；null 表示空闲。 */
        var transferState = react.useState(null)
        /* 操作结果提示（校验通过、已开始打包下载等）；与红色 error 分开。 */
        var noticeState = react.useState('')
        /* 隐藏的 <input type=file>：点「上传」按钮时由代码触发。 */
        var uploadRef = react.useRef(null)
        /* 隐藏的 <input webkitdirectory>：选整个目录，保留相对路径。 */
        var directoryRef = react.useRef(null)

        var aliases = aliasesState[0]
        var setAliases = aliasesState[1]
        var cwd = cwdState[0]
        var setCwd = cwdState[1]
        var entries = entriesState[0]
        var setEntries = entriesState[1]
        var loading = loadingState[0]
        var setLoading = loadingState[1]
        var error = errorState[0]
        var setError = errorState[1]
        var truncated = truncatedState[0]
        var setTruncated = truncatedState[1]
        var total = totalState[0]
        var setTotal = totalState[1]
        var hasMore = hasMoreState[0]
        var setHasMore = hasMoreState[1]
        var loadingMore = loadingMoreState[0]
        var setLoadingMore = loadingMoreState[1]
        var visibleCount = visibleCountState[0]
        var setVisibleCount = visibleCountState[1]
        var selected = selectedState[0]
        var setSelected = selectedState[1]
        var clipboard = clipboardState[0]
        var setClipboard = clipboardState[1]
        var editor = editorState[0]
        var setEditor = editorState[1]
        var busy = busyState[0]
        var setBusy = busyState[1]
        var transfer = transferState[0]
        var setTransfer = transferState[1]
        var notice = noticeState[0]
        var setNotice = noticeState[1]

        /* 组件卸载后不能再 setState（React 会警告，且可能写入已销毁的树）。
           用 ref 做闸门，所有异步回调先看它。 */
        var aliveRef = react.useRef(true)
        /* 目录请求序号，见 loadDir。 */
        var loadSeqRef = react.useRef(0)
        /* Shift 连选的锚点：最后一次单击（非 Shift）的条目名。 */
        var anchorRef = react.useRef('')
        /* 当前目录请求的取消句柄：新请求先取消旧请求，卸载时一并取消。 */
        var abortRef = react.useRef(null)
        /* 当前上传的取消句柄。 */
        var transferAbortRef = react.useRef(null)
        /* 上传批次序号：取消后立刻重传时，旧批次的回调不能再改新批次的 UI。 */
        var transferSeqRef = react.useRef(0)
        react.useEffect(function () {
          aliveRef.current = true
          return function () {
            aliveRef.current = false
            abortQuietly(abortRef.current)
            abortQuietly(transferAbortRef.current)
          }
        }, [])

        var fail = function (err) {
          if (!aliveRef.current) return
          setError(classifyFsError(err).message)
        }

        var text = function (key, fallback) {
          if (typeof t !== 'function') return fallback
          var value = t(key)
          return typeof value === 'string' && value !== '' && value !== key ? value : fallback
        }

        /* ---------- 登记书签连接 + 载入远端清单 ----------
           文件面板不再要求用户手写 remotes.json：把当前 SSH 书签的连接
           交给宿主登记（只在内存），随后按书签名当别名直接连 SFTP。
           登记失败不立刻报错——如果 remotes.json 里已有同名配置，仍可用。 */
        var connection = props.connection
        var connectionKey =
          connection === undefined || connection === null
            ? ''
            : [
                connection.alias,
                connection.host,
                connection.port,
                connection.username,
                connection.auth,
                connection.password,
                connection.keyPath,
              ].join('\u0000')
        react.useEffect(function () {
          var registerError = null
          var registered =
            connectionKey === ''
              ? Promise.resolve()
              : fsApi.connect(connection).catch(function (error) {
                  registerError = error
                })
          registered
            .then(function () { return fsApi.remotes() })
            .then(function (json) {
              if (!aliveRef.current) return
              var list = Array.isArray(json.aliases) ? json.aliases : []
              var next = initialPathOf(list, props.initialPath)
              setAliases(list)
              if (next.alias === '' && next.missing !== undefined) {
                /* 当前书签没登记成功：明确报错，不拿清单里的别的机器顶替。 */
                fail(
                  registerError !== null
                    ? registerError
                    : new Error(
                        '当前书签「' +
                          next.missing +
                          '」没有登记到宿主' +
                          (list.length === 0 ? '（宿主还没有任何远端）' : '（已配置：' + list.join('、') + '）'),
                      ),
                )
                return
              }
              setCwd(next)
              if (list.length === 0 && registerError !== null) fail(registerError)
            })
            .catch(fail)
        }, [connectionKey])

        /**
         * 载入目录条目。append=true 时按 offset 追加下一页，不重置已加载列表。
         *
         * @param {{alias: string, path: string}} nextCwd
         * @param {{append?: boolean, offset?: number, refresh?: boolean}} [options]
         * @returns {Promise<void>}
         */
        var loadDir = react.useCallback(function (nextCwd, options) {
          if (nextCwd.alias === '') return Promise.resolve()
          var opts = options || {}
          var append = opts.append === true
          var target = makeRemotePath(nextCwd.alias, nextCwd.path)
          /* 请求序号：用户连点目录时先发的请求可能后回，慢响应会把
             新目录的 entries 覆盖成旧目录的。只认最后一次请求。
             取消旧请求是第二道保险：序号只丢结果，取消能把在途连接也放掉。 */
          loadSeqRef.current += 1
          var seq = loadSeqRef.current
          abortQuietly(abortRef.current)
          var controller = typeof AbortController === 'function' ? new AbortController() : null
          abortRef.current = controller
          if (append) setLoadingMore(true)
          else setLoading(true)
          setError('')
          if (!append) setNotice('')
          return fsApi
            .list(target, {
              signal: controller === null ? undefined : controller.signal,
              timeoutMs: 30000,
              offset: append ? (opts.offset || 0) : 0,
              limit: VISIBLE_STEP,
              refresh: opts.refresh === true,
            })
            .then(function (json) {
              if (!aliveRef.current || seq !== loadSeqRef.current) return
              /* 用宿主返回的 path 回填：远端可能做了 realpath 归一（软链解析），
                 以宿主为准才不会出现"面包屑写着 /a，实际列的是 /b"。 */
              var real = typeof json.path === 'string' ? json.path : nextCwd.path
              var page = Array.isArray(json.entries) ? json.entries : []
              setCwd({ alias: nextCwd.alias, path: real })
              if (append) {
                setEntries(function (prev) { return mergePage(prev, page) })
                setVisibleCount(function (value) { return value + VISIBLE_STEP })
              } else {
                setEntries(page)
                setVisibleCount(VISIBLE_STEP)
              }
              setTotal(Number(json.total) >= 0 ? Number(json.total) : page.length)
              setHasMore(json.hasMore === true)
              setTruncated(json.truncated === true)
              setLoading(false)
              setLoadingMore(false)
            })
            .catch(function (err) {
              if (!aliveRef.current || seq !== loadSeqRef.current) return
              setLoading(false)
              setLoadingMore(false)
              /* 用户切目录/关面板导致的取消不是错误，不要弹红条。 */
              if (err && err.name === 'AbortError') return
              fail(err)
            })
        }, [])

        /* 目录变了就重拉。用 alias+路径拼 key：cwd 每次都是新对象，
           直接依赖对象会无限重拉。 */
        var cwdKey = cwd.alias + '\u0000' + cwd.path
        react.useEffect(function () {
          if (cwd.alias !== '') loadDir(cwd)
        }, [cwdKey])

        /* 编辑器有未保存修改时，刷新/关标签先让浏览器拦一下。 */
        var editorDirty = editor !== null && editor.dirty === true
        react.useEffect(function () {
          if (!editorDirty) return undefined
          var onBeforeUnload = function (event) {
            event.preventDefault()
            event.returnValue = ''
          }
          window.addEventListener('beforeunload', onBeforeUnload)
          return function () { window.removeEventListener('beforeunload', onBeforeUnload) }
        }, [editorDirty])

        /* 刷新后选择里可能还留着已删除/已移走的条目：自动裁掉，避免误删。 */
        react.useEffect(function () {
          setSelected(function (current) {
            var next = pruneSelection(
              current,
              entries.map(function (entry) { return entry.name }),
            )
            return next.length === current.length ? current : next
          })
        }, [entries])

        /**
         * 刷新当前目录。
         * 所有写操作的收尾都要调它：新建/删除/改名之后列表必须反映真实状态，
         * 让用户自己再点一次刷新等于把锅甩给用户。
         */
        var refresh = function () {
          /* refresh=1 绕过宿主 5s 缓存：写操作后必须看到真实状态。 */
          if (cwd.alias !== '') loadDir(cwd, { refresh: true })
        }

        /** 加载下一页；滚动触底和「显示更多」共用。 */
        var loadMore = function () {
          if (loadingMore || !hasMore) return
          loadDir(cwd, { append: true, offset: entries.length })
        }

        var openDir = function (nextCwd) {
          setSelected([])
          setCwd(nextCwd)
        }

        var enter = function (entry) {
          if (entry.type !== 'directory') return
          openDir({ alias: cwd.alias, path: joinRemotePath(cwd.path, entry.name) })
        }

        var goUp = function () {
          if (cwd.path === '/') return
          openDir({ alias: cwd.alias, path: parentOf(cwd.path) })
        }

        /* ---------- 打开编辑器 ---------- */
        var closeEditor = function () {
          if (editor !== null && editor.dirty === true) {
            if (!window.confirm(text('fs.discardChanges', '有未保存的修改，确定放弃？'))) return
          }
          setEditor(null)
        }

        var openFile = function (entry) {
          if (entry.type !== 'file') return
          if (editor !== null && editor.dirty === true) {
            if (!window.confirm(text('fs.discardChanges', '有未保存的修改，确定放弃？'))) return
          }
          if (!canEditFile(entry)) {
            setError(entry.name + ' 太大（' + formatSize(entry.size) + '），请在终端里用 vim 打开')
            return
          }
          var target = makeRemotePath(cwd.alias, joinRemotePath(cwd.path, entry.name))
          setBusy(true)
          fsApi
            .read(target, { timeoutMs: 30000 })
            .then(function (json) {
              if (!aliveRef.current) return
              setBusy(false)
              setEditor({
                path: target,
                name: entry.name,
                content: String(json.content === undefined ? '' : json.content),
                version: json.version,
                dirty: false,
              })
            })
            .catch(function (err) {
              if (!aliveRef.current) return
              setBusy(false)
              fail(err)
            })
        }

        var saveFile = function () {
          if (editor === null) return
          setBusy(true)
          fsApi
            .write(editor.path, editor.content, editor.version)
            .then(function () {
              if (!aliveRef.current) return
              setBusy(false)
              setEditor(null)
              setError('')
              refresh()
            })
            .catch(function (err) {
              if (!aliveRef.current) return
              setBusy(false)
              fail(err)
            })
        }

        /* ---------- 新建目录 ---------- */
        var makeDir = function () {
          var name = window.prompt(text('fs.newFolderName', '新建文件夹'))
          if (name === null || name.trim() === '') return
          if (name.indexOf('/') !== -1) {
            setError('目录名不能包含 /')
            return
          }
          var target = makeRemotePath(cwd.alias, joinRemotePath(cwd.path, name.trim()))
          setBusy(true)
          fsApi
            .mkdir(target)
            .then(function () {
              if (!aliveRef.current) return
              setBusy(false)
              refresh()
            })
            .catch(function (err) {
              if (!aliveRef.current) return
              setBusy(false)
              fail(err)
            })
        }

        /* ---------- 重命名 ---------- */
        var renameEntry = function (entry) {
          var name = window.prompt(text('fs.renameTo', '重命名为'), entry.name)
          if (name === null || name.trim() === '' || name.trim() === entry.name) return
          if (name.indexOf('/') !== -1) {
            setError('名称不能包含 /')
            return
          }
          var from = makeRemotePath(cwd.alias, joinRemotePath(cwd.path, entry.name))
          var to = makeRemotePath(cwd.alias, joinRemotePath(cwd.path, name.trim()))
          setBusy(true)
          fsApi
            .move(from, to)
            .then(function () {
              if (!aliveRef.current) return
              setBusy(false)
              refresh()
            })
            .catch(function (err) {
              if (!aliveRef.current) return
              setBusy(false)
              fail(err)
            })
        }

        /* ---------- 新建空文件 ---------- */
        var makeFile = function () {
          var name = window.prompt(text('fs.newFileName', '新建文件名'))
          if (name === null || name.trim() === '') return
          if (name.indexOf('/') !== -1) {
            setError('文件名不能包含 /')
            return
          }
          var target = makeRemotePath(cwd.alias, joinRemotePath(cwd.path, name.trim()))
          setBusy(true)
          setError('')
          fsApi
            .write(target, '', undefined)
            .then(function () {
              if (!aliveRef.current) return
              setBusy(false)
              setNotice(text('fs.newFileDone', '已新建空文件') + '：' + name.trim())
              refresh()
            })
            .catch(function (err) {
              if (!aliveRef.current) return
              setBusy(false)
              fail(err)
            })
        }

        /* ---------- 复制 / 粘贴 ---------- */
        var copyEntry = function (entry) {
          setClipboard({
            alias: cwd.alias,
            path: joinRemotePath(cwd.path, entry.name),
            name: entry.name,
            type: entry.type,
          })
          setNotice(text('fs.copied', '已复制') + '：' + entry.name + '（到目标目录点「粘贴」）')
        }

        var pasteEntry = function () {
          if (clipboard === null) return
          var name = clipboard.name
          var destPath = joinRemotePath(cwd.path, name)
          var sameDir = clipboard.alias === cwd.alias && destPath === clipboard.path
          if (sameDir) {
            var next = window.prompt(text('fs.copyName', '复制为'), name + '-copy')
            if (next === null) return
            name = next.trim()
            if (name === '') return
            if (name.indexOf('/') !== -1) {
              setError('名称不能包含 /')
              return
            }
            destPath = joinRemotePath(cwd.path, name)
          } else if (
            entries.some(function (entry) {
              return entry.name === name
            })
          ) {
            var ok = window.confirm(
              text('fs.confirmPasteOverwrite', '目标已存在同名条目，继续？') +
                '\n' +
                name +
                '\n\n' +
                text('fs.pasteOverwriteNote', '文件会被覆盖，目录会合并。'),
            )
            if (!ok) return
          }
          var from = makeRemotePath(clipboard.alias, clipboard.path)
          var to = makeRemotePath(cwd.alias, destPath)
          setBusy(true)
          setError('')
          setNotice('')
          fsApi
            .copy(from, to)
            .then(function () {
              if (!aliveRef.current) return
              setBusy(false)
              setNotice(text('fs.pasteDone', '已粘贴') + '：' + name)
              refresh()
            })
            .catch(function (err) {
              if (!aliveRef.current) return
              setBusy(false)
              fail(err)
            })
        }

        /* ---------- 删除（单个 / 多选） ---------- */
        var removeEntries = function (items) {
          var list = Array.isArray(items)
            ? items.filter(function (entry) { return entry !== null && entry !== undefined })
            : []
          if (list.length === 0) return
          var targets = list.map(function (entry) {
            return { entry: entry, path: makeRemotePath(cwd.alias, joinRemotePath(cwd.path, entry.name)) }
          })
          if (needsConfirmBeforeRemove()) {
            var what =
              list.length === 1
                ? list[0].type === 'directory'
                  ? text('fs.confirmDir', '整个目录')
                  : text('fs.confirmFile', '这个文件')
                : text('fs.confirmSelected', '选中的 ') + list.length + ' 项'
            var detail =
              list.length === 1
                ? targets[0].path
                : list
                    .slice(0, 8)
                    .map(function (entry) { return entry.name })
                    .join('、') + (list.length > 8 ? ' …' : '')
            var ok = window.confirm(
              text('fs.confirmRemove', '确认删除') +
                what +
                '：\n' +
                detail +
                '\n\n' +
                text('fs.confirmWarn', '远端没有回收站，删除后无法恢复。'),
            )
            if (!ok) return
          }
          setBusy(true)
          /* 串行删除：并发删几十项会把 SFTP 连接打满，失败归属也乱。 */
          var chain = Promise.resolve()
          targets.forEach(function (item) {
            chain = chain.then(function () {
              return fsApi.remove(item.path, item.entry.type === 'directory')
            })
          })
          chain
            .then(function () {
              if (!aliveRef.current) return
              setBusy(false)
              setSelected([])
              refresh()
            })
            .catch(function (err) {
              if (!aliveRef.current) return
              setBusy(false)
              /* 部分删成功也要刷新，不能只报错不更新列表。 */
              setSelected([])
              refresh()
              fail(err)
            })
        }

        var removeEntry = function (entry) {
          removeEntries([entry])
        }

        var removeSelected = function () {
          removeEntries(selectedEntries(entries, selected))
        }

        /* ---------- 多选 ---------- */
        var selectRow = function (entry, event) {
          var name = entry.name
          if (event.shiftKey) {
            var order = visibleEntries(entries, visibleCount).map(function (item) { return item.name })
            setSelected(rangeSelection(order, anchorRef.current, name))
            return
          }
          if (event.ctrlKey || event.metaKey) {
            setSelected(toggleSelection(selected, name))
            anchorRef.current = name
            return
          }
          setSelected([name])
          anchorRef.current = name
        }

        var onRowKeyDown = function (entry, event) {
          if (event.key === 'Enter') {
            event.preventDefault()
            if (entry.type === 'directory') enter(entry)
            else openFile(entry)
            return
          }
          if (event.key === 'F2') {
            event.preventDefault()
            renameEntry(entry)
            return
          }
          if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault()
            removeEntries([entry])
          }
        }

        /* ---------- 下载 ---------- */
        /** 用临时 <a download> 触发浏览器保存；大文件不经过内存。 */
        var clickDownload = function (url, name) {
          var link = document.createElement('a')
          link.href = url
          link.download = name
          link.style.display = 'none'
          document.body.appendChild(link)
          link.click()
          link.remove()
        }

        /** Blob 保存：object URL 延迟释放，避免浏览器还没开始读就被 revoke。 */
        var saveBlob = function (blob, name) {
          if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
            fail(new Error('当前浏览器不支持本地保存 Blob'))
            return
          }
          var url = URL.createObjectURL(blob)
          clickDownload(url, name)
          setTimeout(function () { URL.revokeObjectURL(url) }, 30000)
        }

        /** 传输状态里的公共进度字段：百分比、速率、剩余时间。 */
        var progressFields = function (meter, loaded, bytesTotal) {
          var total = Number(bytesTotal) > 0 ? Number(bytesTotal) : 0
          var done = Number(loaded) > 0 ? Number(loaded) : 0
          var rate = meter === null ? 0 : meter.rate()
          var eta = rate > 0 && total > done ? (total - done) / rate : 0
          return {
            loaded: done,
            bytesTotal: total,
            percent: percentOf(done, total),
            speed: formatRate(rate),
            eta: formatEta(eta),
          }
        }

        /**
         * 下载单文件。
         *
         * ≤ MAX_VERIFY_BYTES：流式读成 Blob，边读边算 SHA-256 并回报进度，
         * 读完与宿主 `/hash` 比对，一致才落盘——这是唯一能证明"浏览器拿到的
         * 字节 = 远端文件"的方式。更大的文件走直链（不占前端内存），只显示
         * 远端摘要供人工核对。
         */
        var downloadEntry = function (entry) {
          if (entry.type !== 'file') return
          var target = makeRemotePath(cwd.alias, joinRemotePath(cwd.path, entry.name))
          setError('')
          setNotice('')
          var size = Number(entry.size)
          var canVerify =
            Number.isFinite(size) && size >= 0 && size <= MAX_VERIFY_BYTES && typeof fetch === 'function'

          if (!canVerify) {
            clickDownload(fsApi.downloadUrl(target), entry.name)
            fsApi
              .hash(target)
              .then(function (json) {
                if (!aliveRef.current) return
                setNotice(
                  text('fs.hashRemote', '远端 SHA-256') +
                    '：' +
                    shortHash(json.sha256, 12) +
                    '…（' +
                    text('fs.hashLargeSkipped', '大文件未做落盘校验') +
                    '）',
                )
              })
              .catch(function () {
                /* 摘要拿不到不影响下载本身，静默即可。 */
              })
            return
          }

          var controller = typeof AbortController === 'function' ? new AbortController() : null
          var runId = transferSeqRef.current + 1
          transferSeqRef.current = runId
          transferAbortRef.current = controller
          var meter = createSpeedMeter({ windowMs: 3000 })
          var lastEmit = 0
          var bytesTotal = Number.isFinite(size) && size > 0 ? size : 0
          var emit = function (loaded, totalBytes) {
            if (!aliveRef.current || transferSeqRef.current !== runId) return
            setTransfer(
              Object.assign(
                {
                  kind: 'download',
                  name: entry.name,
                  index: 1,
                  total: 1,
                  phase: 'downloading',
                  retrying: 0,
                  label: '',
                  batch: null,
                },
                progressFields(meter, loaded, totalBytes),
              ),
            )
          }
          var hasher = createSha256()
          setBusy(true)
          setNotice('')
          emit(0, bytesTotal)
          downloadBlobWithProgress(fsApi.downloadUrl(target), {
            signal: controller === null ? undefined : controller.signal,
            hasher: hasher,
            expectedSize: size,
            onProgress: function (loaded, totalBytes) {
              meter.sample(loaded)
              var now = Date.now()
              if (now - lastEmit < 120 && loaded < totalBytes) return
              lastEmit = now
              emit(loaded, totalBytes)
            },
          })
            .then(function (result) {
              if (!aliveRef.current || transferSeqRef.current !== runId) return undefined
              var local = hasher.digest()
              return fsApi.hash(target).then(function (json) {
                return { blob: result.blob, local: local, remote: String(json.sha256 || '') }
              })
            })
            .then(function (result) {
              if (!aliveRef.current || transferSeqRef.current !== runId || result === undefined) return
              transferAbortRef.current = null
              setBusy(false)
              setTransfer(null)
              if (!hashEquals(result.local, result.remote)) {
                setNotice('')
                setError(
                  text('fs.checksumMismatch', '下载校验失败：本地摘要与远端不一致，文件未保存') +
                    '（' +
                    shortHash(result.local, 12) +
                    ' ≠ ' +
                    shortHash(result.remote, 12) +
                    '）',
                )
                return
              }
              saveBlob(result.blob, entry.name)
              setNotice(text('fs.checksumOk', '下载校验通过') + '：SHA-256 ' + shortHash(result.local, 12) + '…')
            })
            .catch(function (err) {
              if (!aliveRef.current || transferSeqRef.current !== runId) return
              transferAbortRef.current = null
              setBusy(false)
              setTransfer(null)
              setNotice('')
              if (err && err.name === 'AbortError') {
                setError(text('fs.downloadCancelled', '已取消下载'))
                return
              }
              fail(err)
            })
        }

        /** 目录打包下载：宿主 tar.gz 流式回传，前端不做二次校验。 */
        var downloadArchive = function (entry) {
          if (entry.type !== 'directory') return
          var target = makeRemotePath(cwd.alias, joinRemotePath(cwd.path, entry.name))
          setError('')
          setNotice(text('fs.archiveStarted', '已开始打包下载（tar.gz），大目录需要一点时间…'))
          clickDownload(fsApi.downloadUrl(target, { archive: true }), entry.name + '.tar.gz')
        }

        /* ---------- 上传 ----------
           逐个文件串行传：并行上传会让进度条和错误归属都变乱。
           同名先按当前清单确认再传；清单之外的同名文件由宿主 409 兜底。
           单个文件失败不再中止整批：记录失败项继续传后面的，结束后可一键重试。 */
        var cancelTransfer = function () {
          abortQuietly(transferAbortRef.current)
          transferAbortRef.current = null
        }

        /**
         * 串行上传队列。
         *
         * @param {Array<{file: any, dir: string, name: string, checkExists?: boolean}>} tasks
         * @param {{label?: string}} [meta]
         */
        var runUploadQueue = function (tasks, meta) {
          if (!Array.isArray(tasks) || tasks.length === 0) return
          /* 正常 UI 在上传中会禁用按钮；这里再兜一层，防止旧批次继续占着连接。 */
          abortQuietly(transferAbortRef.current)
          var index = 0
          var total = tasks.length
          var runId = transferSeqRef.current + 1
          transferSeqRef.current = runId
          var label = meta && meta.label !== undefined ? String(meta.label) : ''
          /* 同名策略整批只问一次：几十个文件逐个弹窗，用户只会一路乱点。 */
          var overwritePolicy = null
          var failures = []
          var batchItems = tasks.map(function (task) {
            var size = task !== null && task.file !== null && task.file !== undefined ? Number(task.file.size) : 0
            return { size: Number.isFinite(size) && size > 0 ? size : 0, loaded: 0, status: 'pending' }
          })

          var progress = function (task, extra) {
            var state = {
              kind: 'upload',
              name: task.name,
              index: Math.min(index + 1, total),
              total: total,
              retrying: 0,
              label: label,
              loaded: 0,
              bytesTotal: 0,
              percent: null,
              speed: '',
              eta: '',
              batch: batchProgress(batchItems),
            }
            if (extra !== undefined) Object.assign(state, extra)
            if (state.percent === undefined || state.percent === null) {
              state.percent = percentOf(state.loaded, state.bytesTotal)
            }
            setTransfer(state)
          }

          var finish = function () {
            transferAbortRef.current = null
            setBusy(false)
            refresh()
            if (failures.length === 0) {
              setTransfer(null)
              setNotice(text('fs.uploadDone', '上传完成') + '：' + total + ' 个文件')
              return
            }
            setTransfer({
              kind: 'upload',
              phase: 'failed',
              name: '',
              index: total,
              total: total,
              retrying: 0,
              label: label,
              loaded: 0,
              bytesTotal: 0,
              percent: null,
              speed: '',
              eta: '',
              batch: batchProgress(batchItems),
              failures: failures,
            })
            fail(failures[0].error)
            setNotice(
              text('fs.batchFailed', '部分文件上传失败') +
                '：' +
                failures.length +
                '/' +
                total +
                '，' +
                text('fs.retryFailedHint', '可点「重试失败项」只重传这些文件'),
            )
          }

          var skipCurrent = function () {
            batchItems[index].status = 'skipped'
            batchItems[index].loaded = 0
            index += 1
            run()
          }

          var run = function () {
            if (!aliveRef.current || transferSeqRef.current !== runId) return
            if (index >= total) {
              finish()
              return
            }
            var task = tasks[index]
            var file = task.file
            var size = file !== null && file !== undefined ? Number(file.size) : 0
            var bytesTotal = Number.isFinite(size) && size > 0 ? size : 0
            var meter = createSpeedMeter({ windowMs: 3000 })
            var lastEmit = 0
            batchItems[index].status = 'uploading'
            batchItems[index].loaded = 0
            progress(task, { phase: 'checking', loaded: 0, bytesTotal: bytesTotal, percent: 0 })

            /* 先按当前目录清单预判同名：确认后再传，避免整份文件传完才收到
               409、用户点“覆盖”又从头传一遍。清单被截断或期间新增同名文件时，
               下面的 409 兜底仍然有效。目录上传的目标不在当前清单里，跳过预判。 */
            var exists = false
            if (task.checkExists !== false) {
              exists = entries.some(function (entry) {
                return entry.type === 'file' && entry.name === task.name
              })
            }
            if (exists) {
              if (overwritePolicy === 'skip') {
                skipCurrent()
                return
              }
              if (overwritePolicy === null) {
                var ok = window.confirm(
                  text('fs.confirmOverwrite', '远端已存在同名文件，覆盖？') +
                    '\n' +
                    task.name +
                    '\n\n' +
                    text('fs.overwriteBatchNote', '本次批次后续同名文件将沿用此选择。'),
                )
                overwritePolicy = ok ? 'overwrite' : 'skip'
              }
              if (overwritePolicy === 'skip') {
                skipCurrent()
                return
              }
            }

            /* 每个文件一个取消句柄：用户点“取消”只中止当前文件，
               队列不再继续；宿主侧会因请求中断把临时文件清掉。 */
            var controller = typeof AbortController === 'function' ? new AbortController() : null
            transferAbortRef.current = controller
            var options = {
              onProgress: function (loaded, totalBytes) {
                if (!aliveRef.current || transferSeqRef.current !== runId) return
                var value = Number(loaded) > 0 ? Number(loaded) : 0
                var all = Number(totalBytes) > 0 ? Number(totalBytes) : bytesTotal
                meter.sample(value)
                batchItems[index].loaded = value
                var now = Date.now()
                if (now - lastEmit < 120 && value < all) return
                lastEmit = now
                progress(
                  task,
                  Object.assign({ phase: 'uploading', retrying: 0 }, progressFields(meter, value, all)),
                )
              },
            }
            if (controller !== null) options.signal = controller.signal

            /* 小文件先算本地摘要：宿主边收边算并比对，不一致直接拒绝发布。
               读不出内容（老浏览器/权限异常）就跳过校验，不阻塞上传。 */
            var prepare = Promise.resolve('')
            if (Number.isFinite(size) && size <= MAX_VERIFY_BYTES && typeof file.arrayBuffer === 'function') {
              progress(task, { phase: 'hashing', loaded: 0, bytesTotal: bytesTotal, percent: 0 })
              prepare = file
                .arrayBuffer()
                .then(function (buffer) {
                  var hasher = createSha256()
                  hasher.update(new Uint8Array(buffer))
                  return hasher.digest()
                })
                .catch(function () { return '' })
            }

            prepare
              .then(function (sha256) {
                if (!aliveRef.current || transferSeqRef.current !== runId) return undefined
                if (sha256 !== '') options.sha256 = sha256
                progress(task, { phase: 'uploading', loaded: 0, bytesTotal: bytesTotal, percent: 0 })
                /* 自动重试：只对网络/超时/IO/校验失败重试；409/403 等重试无意义。
                   每次重试沿用同一个 AbortSignal，用户点取消能立刻停。 */
                var sendWithRetry = function (overwrite) {
                  var state = createRetryState(2)
                  var attempt = function () {
                    return fsApi.upload(task.dir, file, overwrite, options).catch(function (err) {
                      if (err && err.name === 'AbortError') throw err
                      var decision = nextRetry(state, err)
                      if (decision.action !== 'retry') throw err
                      if (!aliveRef.current || transferSeqRef.current !== runId) throw err
                      state.attempt = decision.attempt
                      meter.reset()
                      batchItems[index].loaded = 0
                      progress(task, {
                        phase: 'uploading',
                        retrying: decision.attempt,
                        delayMs: decision.delayMs,
                        code: decision.code,
                        loaded: 0,
                        bytesTotal: bytesTotal,
                        percent: 0,
                        speed: '',
                        eta: '',
                      })
                      return new Promise(function (resolve) {
                        setTimeout(resolve, decision.delayMs)
                      }).then(attempt)
                    })
                  }
                  return attempt()
                }
                var send = function (overwrite) {
                  return sendWithRetry(overwrite).catch(function (err) {
                    if (err && err.code === 'FS_EXISTS') {
                      if (overwritePolicy === null) {
                        var retry = window.confirm(
                          text('fs.confirmOverwrite', '远端已存在同名文件，覆盖？') +
                            '\n' +
                            task.name +
                            '\n\n' +
                            text('fs.overwriteBatchNote', '本次批次后续同名文件将沿用此选择。'),
                        )
                        overwritePolicy = retry ? 'overwrite' : 'skip'
                      }
                      if (overwritePolicy === 'overwrite') return sendWithRetry(true)
                      skipCurrent()
                      return undefined
                    }
                    throw err
                  })
                }
                return send(exists).then(function (json) {
                  if (!aliveRef.current || transferSeqRef.current !== runId) return
                  /* 已按“跳过”处理：不要把它记成完成。 */
                  if (json === undefined) return
                  /* 宿主返回实际收到的摘要；旧宿主不返回则跳过这层核对。 */
                  if (
                    sha256 !== '' &&
                    json !== null &&
                    json !== undefined &&
                    typeof json.sha256 === 'string' &&
                    json.sha256 !== '' &&
                    !hashEquals(sha256, json.sha256)
                  ) {
                    var mismatch = new Error(
                      text('fs.checksumMismatch', '上传校验失败：本地摘要与宿主收到的不一致'),
                    )
                    mismatch.code = 'FS_CHECKSUM_MISMATCH'
                    throw mismatch
                  }
                  transferAbortRef.current = null
                  batchItems[index].status = 'done'
                  batchItems[index].loaded = bytesTotal
                  index += 1
                  run()
                })
              })
              .catch(function (err) {
                if (!aliveRef.current || transferSeqRef.current !== runId) return
                transferAbortRef.current = null
                if (err && err.name === 'AbortError') {
                  setTransfer(null)
                  setBusy(false)
                  setError(text('fs.uploadCancelled', '已取消上传'))
                  return
                }
                /* 单文件失败不拖垮整批：记录后继续，结束后统一汇总与重试。 */
                batchItems[index].status = 'failed'
                batchItems[index].loaded = 0
                failures.push({ task: task, error: err })
                index += 1
                run()
              })
          }
          setBusy(true)
          run()
        }

        var retryFailedTransfer = function () {
          if (transfer === null || transfer.phase !== 'failed' || !Array.isArray(transfer.failures)) return
          var retryTasks = transfer.failures.map(function (item) { return item.task })
          setError('')
          setNotice('')
          runUploadQueue(retryTasks, { label: transfer.label })
        }

        var uploadFiles = function (files) {
          if (files.length === 0) return
          var dir = makeRemotePath(cwd.alias, cwd.path)
          var tasks = files.map(function (file) {
            return { file: file, dir: dir, name: file.name }
          })
          runUploadQueue(tasks)
        }

        /**
         * 目录上传：`webkitRelativePath` → planUpload → 串行建目录 → 串行传文件。
         *
         * 空目录拿不到（`<input webkitdirectory>` 只给文件列表），README 有说明。
         */
        var uploadDirectory = function (files) {
          if (files.length === 0) return
          var plan = planUpload(files)
          if (plan.items.length === 0) {
            var reason = plan.skipped.length > 0 ? '（' + plan.skipped[0].reason + '）' : ''
            setError(text('fs.dirEmpty', '目录里没有可上传的文件') + reason)
            return
          }
          var basePath = cwd.path
          var summary = plan.rootName + '：' + plan.items.length + ' 个文件，' + formatSize(plan.totalBytes)
          if (plan.skipped.length > 0) {
            summary += '\n' + text('fs.skippedFiles', '跳过') + ' ' + plan.skipped.length + ' 个（' + plan.skipped[0].reason + '）'
          }
          if (!window.confirm(text('fs.confirmUploadDir', '上传整个目录？') + '\n' + summary)) return
          setBusy(true)
          setError('')
          setNotice('')
          var dirs = plan.directories
          var cursor = 0
          var makeNext = function () {
            if (!aliveRef.current) return
            if (cursor >= dirs.length) {
              var tasks = plan.items.map(function (item) {
                var rel = item.dirRelative === '' ? plan.rootName : plan.rootName + '/' + item.dirRelative
                return {
                  file: item.file,
                  dir: makeRemotePath(cwd.alias, joinRemotePath(basePath, rel)),
                  name: item.name,
                  checkExists: false,
                }
              })
              runUploadQueue(tasks, { label: plan.rootName })
              return
            }
            var rel = dirs[cursor]
            setTransfer({ name: rel, index: cursor + 1, total: dirs.length, retrying: 0, phase: 'mkdir' })
            fsApi
              .mkdir(makeRemotePath(cwd.alias, joinRemotePath(basePath, rel)))
              .then(function () {
                if (!aliveRef.current) return
                cursor += 1
                makeNext()
              })
              .catch(function (err) {
                if (!aliveRef.current) return
                setTransfer(null)
                setBusy(false)
                fail(err)
              })
          }
          makeNext()
        }

        var pickUpload = function () {
          if (uploadRef.current !== null && typeof uploadRef.current.click === 'function') uploadRef.current.click()
        }

        var onUploadChange = function (event) {
          var files = Array.prototype.slice.call(event.target.files || [])
          /* 清空 value：同一个文件改完再传一次也能触发 change。 */
          event.target.value = ''
          uploadFiles(files)
        }

        var pickUploadDir = function () {
          if (directoryRef.current !== null && typeof directoryRef.current.click === 'function') directoryRef.current.click()
        }

        var onDirectoryChange = function (event) {
          var files = Array.prototype.slice.call(event.target.files || [])
          event.target.value = ''
          uploadDirectory(files)
        }

        /* ---------- 渲染 ---------- */
        if (aliases.length === 0 && error === '') {
          return h('div', { className: 'tp-fs' },
            h('div', { className: 'tp-fs-empty' }, text('fs.noRemotes', '还没有可用的远端：用 SSH 书签打开终端后，面板会自动使用该书签的连接')))
        }

        /* 面包屑：每段都能点。分段时保留绝对路径语义，点第 n 段就到第 n 层。 */
        var crumbs = []
        crumbs.push(h('button', {
          key: 'root',
          type: 'button',
          className: 'tp-fs-crumb',
          onClick: function () { openDir({ alias: cwd.alias, path: '/' }) },
        }, '/'))
        var acc = ''
        var parts = cwd.path === '/' ? [] : cwd.path.split('/').filter(function (p) { return p !== '' })
        parts.forEach(function (part) {
          acc += '/' + part
          var target = acc
          /* key 用 'seg:路径' 前缀：单用路径会与上面的 'root' 或彼此撞车
             （`/a` 这一段的路径恰好是 '/a'，和标题文本无关但容易写错）。 */
          crumbs.push(h('span', { key: 'sep:' + target, className: 'tp-fs-crumb-sep' }, '›'))
          crumbs.push(h('button', {
            key: 'seg:' + target,
            type: 'button',
            className: 'tp-fs-crumb',
            onClick: function () { openDir({ alias: cwd.alias, path: target }) },
          }, part))
        })

        var shown = visibleEntries(entries, visibleCount)
        /* 滚动到底：先把已加载的渲染窗口拉满，再向服务端要下一页。
           按钮是键盘/触屏的兜底入口。 */
        var onListScroll = function (event) {
          var node = event.currentTarget
          if (node.scrollTop + node.clientHeight < node.scrollHeight - 80) return
          if (visibleCount < entries.length) {
            setVisibleCount(function (value) {
              return nextVisibleCount(value, entries.length, VISIBLE_STEP)
            })
            return
          }
          if (hasMore) loadMore()
        }
        var rows = shown.map(function (entry) {
          return h('div', {
            key: entry.name,
            className: 'tp-fs-row',
            'data-type': entry.type,
            'data-selected': selected.indexOf(entry.name) !== -1 ? 'true' : undefined,
            title: entry.name,
            tabIndex: 0,
            onClick: function (event) {
              if (typeof event.currentTarget.focus === 'function') event.currentTarget.focus()
              selectRow(entry, event)
            },
            onKeyDown: function (event) { onRowKeyDown(entry, event) },
            onDoubleClick: function () {
              if (entry.type === 'directory') enter(entry)
              else openFile(entry)
            },
          }, [
            h('span', { key: 'i', className: 'tp-fs-icon' }, iconOf(entry)),
            h('span', { key: 'n', className: 'tp-fs-name' }, entry.name),
            h('span', { key: 's', className: 'tp-fs-size' }, entry.type === 'file' ? formatSize(entry.size) : ''),
            h('span', { key: 'o', className: 'tp-fs-ops' }, [
              entry.type === 'file'
                ? h('button', {
                    key: 'dl',
                    type: 'button',
                    className: 'tp-fs-op',
                    title: text('fs.download', '下载'),
                    onClick: function (event) { event.stopPropagation(); downloadEntry(entry) },
                  }, '↓')
                : entry.type === 'directory'
                  ? h('button', {
                      key: 'dl',
                      type: 'button',
                      className: 'tp-fs-op',
                      title: text('fs.downloadArchive', '打包下载（tar.gz）'),
                      onClick: function (event) { event.stopPropagation(); downloadArchive(entry) },
                    }, '↓')
                  : null,
              h('button', {
                key: 'c',
                type: 'button',
                className: 'tp-fs-op',
                title: text('fs.copy', '复制'),
                onClick: function (event) { event.stopPropagation(); copyEntry(entry) },
              }, '⧉'),
              h('button', {
                key: 'r',
                type: 'button',
                className: 'tp-fs-op',
                title: text('fs.rename', '重命名'),
                onClick: function (event) { event.stopPropagation(); renameEntry(entry) },
              }, '✎'),
              h('button', {
                key: 'd',
                type: 'button',
                className: 'tp-fs-op',
                title: text('fs.remove', '删除'),
                onClick: function (event) { event.stopPropagation(); removeEntry(entry) },
              }, '✕'),
            ]),
          ])
        })

        var body
        if (loading) body = h('div', { className: 'tp-fs-empty' }, text('fs.loading', '载入中…'))
        else if (entries.length === 0) body = h('div', { className: 'tp-fs-empty' }, text('fs.emptyDir', '空目录'))
        else body = h('div', { className: 'tp-fs-list' }, rows)

        var editorView = editor === null ? null : h('div', { className: 'tp-fs-editor' }, [
          h('div', { key: 'head', className: 'tp-fs-editor-head' }, [
            h('span', { key: 't', className: 'tp-fs-editor-title' }, editor.name),
            editor.dirty ? h('span', { key: 'd', className: 'tp-fs-dirty' }, '●') : null,
            h('button', {
              key: 'c',
              type: 'button',
              className: 'tp-fs-btn',
              onClick: closeEditor,
            }, text('fs.cancel', '取消')),
            h('button', {
              key: 's',
              type: 'button',
              className: 'tp-fs-btn tp-fs-btn-primary',
              disabled: busy,
              onClick: saveFile,
            }, text('fs.save', '保存')),
          ]),
          h('textarea', {
            key: 'body',
            className: 'tp-fs-textarea',
            value: editor.content,
            spellCheck: false,
            /* 同一个处理器同时挂 onChange 与 onInput：
               浏览器里受控组件走 onChange（React 归一化的事件，输入法合成阶段
               会被正确抑制），onInput 只是兜底。之所以两个都挂，是因为
               jsdom 环境下 React 的 ChangeEventPlugin 不触发 onChange
               （测试里能复现），只挂一个就没法自动化验证这条链路。
               两者都指向同一函数，重复触发时 setState 内容相同，无副作用。 */
            onChange: function (event) {
              var next = event.target.value
              setEditor(function (prev) { return Object.assign({}, prev, { content: next, dirty: true }) })
            },
            onInput: function (event) {
              var next = event.target.value
              /* 用函数式更新而不是闭包里的 editor：两个事件可能在同一次 tick 里
                 先后到达，闭包里的 editor 会是旧的，后到的会把先到的覆盖掉。 */
              setEditor(function (prev) { return Object.assign({}, prev, { content: next, dirty: true }) })
            },
          }),
        ])

        /* 选择器选项：正常情况下就是宿主返回的别名。cwd.alias 为空表示
           当前书签没登记成功（上面已报错），给一个禁用的占位项，避免
           浏览器默认选中第一台机器，看起来像"已经连上别的机器"。 */
        var aliasOptions = aliases.slice()
        if (cwd.alias === '') {
          aliasOptions.unshift('')
        } else if (aliasOptions.indexOf(cwd.alias) === -1) {
          aliasOptions.push(cwd.alias)
        }

        /* 传输进度条的阶段文案：建目录 / 算校验和 / 上传 / 下载 / 重试。 */
        var transferPhaseText = function () {
          if (transfer === null) return ''
          if (transfer.phase === 'failed') return text('fs.transferFailed', '传输失败')
          if (transfer.phase === 'mkdir') return text('fs.mkdirProgress', '创建目录')
          if (transfer.phase === 'hashing') return text('fs.hashing', '计算校验和')
          if (transfer.phase === 'downloading') return text('fs.downloadingProgress', '下载中')
          if (Number(transfer.retrying) > 0) {
            return text('fs.retrying', '重试中') + ' ' + transfer.retrying + '（' + transfer.code + '）'
          }
          return text('fs.uploading', '上传中')
        }

        /* 进度行第二排：百分比 · 已传/总量 · 速率 · 剩余时间 · 批次汇总。 */
        var transferMetaText = function () {
          if (transfer === null) return ''
          var parts = []
          if (transfer.kind !== 'mkdir' && transfer.percent !== null && transfer.percent !== undefined) {
            parts.push(Number(transfer.percent).toFixed(1) + '%')
          }
          if (Number(transfer.bytesTotal) > 0) {
            parts.push(formatSize(transfer.loaded) + ' / ' + formatSize(transfer.bytesTotal))
          }
          if (transfer.speed !== undefined && transfer.speed !== '') parts.push(transfer.speed)
          if (transfer.eta !== undefined && transfer.eta !== '') parts.push('ETA ' + transfer.eta)
          var batch = transfer.batch
          if (batch !== null && batch !== undefined) {
            parts.push(text('fs.batchDone', '完成') + ' ' + batch.done + '/' + batch.total)
            if (batch.failed > 0) parts.push(text('fs.batchFailedShort', '失败') + ' ' + batch.failed)
            if (batch.skipped > 0) parts.push(text('fs.batchSkipped', '跳过') + ' ' + batch.skipped)
          }
          return parts.join(' · ')
        }

        return h('div', { className: 'tp-fs' }, [
          h('input', {
            key: 'upload-input',
            ref: uploadRef,
            type: 'file',
            multiple: true,
            style: { display: 'none' },
            onChange: onUploadChange,
          }),
          h('input', {
            key: 'upload-dir-input',
            /* React 没有 webkitdirectory 这个 prop，用回调 ref 直接打 DOM 属性。
               现代 Chromium 也支持 directory，一并设上做兼容。 */
            ref: function (node) {
              directoryRef.current = node
              if (node !== null) {
                node.webkitdirectory = true
                node.setAttribute('webkitdirectory', '')
                node.directory = true
              }
            },
            type: 'file',
            multiple: true,
            style: { display: 'none' },
            onChange: onDirectoryChange,
          }),
          h('div', { key: 'head', className: 'tp-fs-head' }, [
            h('select', {
              key: 'a',
              className: 'tp-fs-alias',
              value: cwd.alias,
              onChange: function (event) { openDir({ alias: event.target.value, path: '/' }) },
            }, aliasOptions.map(function (alias) {
              if (alias === '') {
                return h('option', { key: '__none', value: '', disabled: true }, text('fs.pickAlias', '选择远端…'))
              }
              return h('option', { key: alias, value: alias }, alias)
            })),
            h('button', {
              key: 'u',
              type: 'button',
              className: 'tp-fs-btn',
              title: text('fs.up', '上一级'),
              disabled: cwd.path === '/',
              onClick: goUp,
            }, '↑'),
            h('button', {
              key: 'r',
              type: 'button',
              className: 'tp-fs-btn',
              title: text('fs.refresh', '刷新'),
              onClick: refresh,
            }, '↻'),
            h('button', {
              key: 'n',
              type: 'button',
              className: 'tp-fs-btn',
              title: text('fs.newFolder', '新建目录'),
              onClick: makeDir,
            }, '＋'),
            h('button', {
              key: 'nf',
              type: 'button',
              className: 'tp-fs-btn',
              title: text('fs.newFile', '新建空文件'),
              onClick: makeFile,
            }, '▤'),
            h('button', {
              key: 'paste',
              type: 'button',
              className: 'tp-fs-btn',
              title:
                clipboard === null
                  ? text('fs.pasteEmpty', '剪贴板为空：先点条目上的复制')
                  : text('fs.paste', '粘贴') + ' ' + clipboard.name,
              disabled: clipboard === null || busy || cwd.alias === '',
              onClick: pasteEntry,
            }, '⎘'),
            h('button', {
              key: 'del',
              type: 'button',
              className: 'tp-fs-btn',
              title: text('fs.removeSelected', '删除选中项'),
              disabled: selected.length === 0 || busy,
              onClick: removeSelected,
            }, '⌫'),
            h('button', {
              key: 'up',
              type: 'button',
              className: 'tp-fs-btn',
              title: text('fs.upload', '上传文件'),
              disabled: busy || transfer !== null || cwd.alias === '',
              onClick: pickUpload,
            }, '⇪'),
            h('button', {
              key: 'updir',
              type: 'button',
              className: 'tp-fs-btn',
              title: text('fs.uploadDir', '上传目录'),
              disabled: busy || transfer !== null || cwd.alias === '',
              onClick: pickUploadDir,
            }, '⇱'),
          ]),
          h('div', { key: 'path', className: 'tp-fs-path' }, crumbs),
          selected.length > 1
            ? h('div', { key: 'sel', className: 'tp-fs-note' },
                text('fs.selectedCount', '已选') + ' ' + selected.length + ' 项（Delete 批量删除）')
            : null,
          transfer === null
            ? null
            : h('div', { key: 'transfer', className: 'tp-fs-transfer' }, [
                h('div', { key: 'line', className: 'tp-fs-upload' }, [
                  h(
                    'span',
                    { key: 't' },
                    transferPhaseText() +
                      (transfer.name === '' ? '' : ' ' + transfer.name) +
                      '（' +
                      transfer.index +
                      '/' +
                      transfer.total +
                      '）',
                  ),
                  transfer.phase === 'failed'
                    ? h('button', {
                        key: 'retry',
                        type: 'button',
                        className: 'tp-fs-op',
                        title: text('fs.retryFailed', '重试失败项'),
                        onClick: retryFailedTransfer,
                      }, '↻')
                    : h('button', {
                        key: 'x',
                        type: 'button',
                        className: 'tp-fs-op',
                        title:
                          transfer.kind === 'download'
                            ? text('fs.cancelDownload', '取消下载')
                            : text('fs.cancelUpload', '取消上传'),
                        onClick: cancelTransfer,
                      }, '✕'),
                ]),
                transfer.kind === 'mkdir' || transfer.phase === 'failed'
                  ? null
                  : h(
                      'div',
                      {
                        key: 'bar',
                        className: 'tp-fs-bar',
                        'data-indeterminate':
                          transfer.percent === null || transfer.percent === undefined ? 'true' : undefined,
                      },
                      h('i', {
                        key: 'fill',
                        className: 'tp-fs-bar-fill',
                        style: {
                          width:
                            (transfer.percent === null || transfer.percent === undefined
                              ? 100
                              : Math.max(0, Math.min(100, Number(transfer.percent)))) + '%',
                        },
                      }),
                    ),
                h('div', { key: 'meta', className: 'tp-fs-transfer-meta' }, transferMetaText()),
              ]),
          error === '' ? null : h('div', { key: 'err', className: 'tp-fs-error' }, [
            h('span', { key: 't' }, error),
            h('button', {
              key: 'x',
              type: 'button',
              className: 'tp-fs-op',
              onClick: function () { setError('') },
            }, '✕'),
          ]),
          notice === '' ? null : h('div', { key: 'notice', className: 'tp-fs-note' }, notice),
          h('div', { key: 'body', className: 'tp-fs-body', onScroll: onListScroll }, [
            h(react.Fragment, { key: 'content' }, body),
            shown.length < entries.length || hasMore
              ? h('button', {
                  key: 'more',
                  type: 'button',
                  className: 'tp-fs-more',
                  disabled: loadingMore,
                  onClick: function () {
                    if (shown.length < entries.length) {
                      setVisibleCount(function (value) {
                        return nextVisibleCount(value, entries.length, VISIBLE_STEP)
                      })
                    } else {
                      loadMore()
                    }
                  },
                }, loadingMore
                  ? text('fs.loadingMore', '载入中…')
                  : text('fs.showMore', '显示更多') + '（' + shown.length + ' / ' + (total > 0 ? total : entries.length) + '）')
              : null,
          ]),
          truncated ? h('div', { key: 'note', className: 'tp-fs-note' }, text('fs.truncated', '目录过大，仅显示前 20000 项')) : null,
          /* 这里必须包一层带 key 的元素：editorView 本身是 h() 的产物，
             它的 key 在数组里得由自己带——直接放对象进数组 React 会报
             "unique key prop" 警告。 */
          h(react.Fragment, { key: 'editor' }, editorView),
        ])
      }

      return FsPanel
    }

export {
  parseRemotePath,
  makeRemotePath,
  joinRemotePath,
  parentOf,
  baseNameOf,
  formatSize,
  needsConfirmBeforeRemove,
  canEditFile,
  iconOf,
  MAX_EDIT_BYTES,
  VISIBLE_STEP,
  visibleEntries,
  nextVisibleCount,
  fsApi,
  initialPathOf,
  createFsPanel,
}
