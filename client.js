/**
 * dsh-side-window 客户端半侧：设置页（`settings.section` 插槽，id 为 dsh-side-window）。
 *
 * 做四件事：读写 /dsh-side-window/config、显示 /dsh-side-window/runtime 状态并可触发下载、
 * 调 /dsh-side-window/restart；另外主窗口每 700ms 上报当前对话、侧栏窗口每 900ms 跟随。
 *
 * 坑（已踩过）：组件必须用 React.createElement 建元素，不能用 react/jsx-runtime 的 jsx
 * 代替 createElement。jsx(type, null, child) 会让 React 内部读 config.key 时抛
 * “Cannot read properties of null (reading 'key')”，slot 运行时捕获后把整块设置页渲染成空白
 * （导航项还在，因为注册本身是成功的）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-side-window',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    /**
     * 默认值只在宿主（`index.js` 的 `/config` 路由）定义一份。
     *
     * 客户端不再声明任何默认值：宿主每次都返回完整配置，页面在拿到之前显示「正在读取」。
     * 以前这里抄了一份，已经和宿主漂过一次（`enabled` 一边 false、一边「有文件就 true」）。
     */

    /** 全部取主题变量，浅色/深色跟随 DSH 自身。 */
    const C = {
      label: 'var(--dsw-alias-label-primary, #0f1115)',
      secondary: 'var(--dsw-alias-label-secondary, #5a6070)',
      tertiary: 'var(--dsw-alias-label-tertiary, #8a90a0)',
      border: 'var(--dsw-alias-border-l2, rgba(128,128,128,.28))',
      fill: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,.06))',
      hover: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12))',
      brand: 'var(--dsw-alias-brand-primary, #4d6bfe)',
      danger: 'var(--dsw-alias-state-error-primary, #d92d20)',
      success: 'var(--dsw-alias-state-success-primary, #12b76a)',
    }

    const S = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
        padding: '8px 0',
        fontSize: '13px',
        lineHeight: '22px',
        color: C.label,
      },
      intro: { color: C.secondary },
      card: {
        display: 'flex',
        flexDirection: 'column',
        border: '0.5px solid ' + C.border,
        borderRadius: 'var(--dsw-radius-xl, 12px)',
        overflow: 'hidden',
      },
      row: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '16px',
        padding: '12px 16px',
      },
      rowStacked: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px 16px' },
      rowText: { display: 'flex', flexDirection: 'column', minWidth: 0, gap: '2px' },
      hint: { color: C.tertiary, fontSize: '12px', lineHeight: '18px' },
      value: { color: C.secondary, fontVariantNumeric: 'tabular-nums', flex: 'none' },
      footer: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      button: {
        appearance: 'none',
        border: '0.5px solid ' + C.border,
        background: C.fill,
        color: C.label,
        fontSize: '13px',
        lineHeight: '20px',
        padding: '5px 14px',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      buttonPrimary: {
        appearance: 'none',
        border: '0.5px solid transparent',
        background: C.brand,
        color: 'var(--dsw-alias-label-primary-foreground, #fff)',
        fontSize: '13px',
        lineHeight: '20px',
        padding: '5px 14px',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      buttonDisabled: { opacity: 0.5, cursor: 'default' },
      status: { fontSize: '12px', lineHeight: '18px' },
      track: {
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
      },
      range: { flex: '1 1 auto', minWidth: '120px', accentColor: C.brand, cursor: 'pointer' },
    }

    /** 一行开关：右侧是一个 role="switch" 的按钮，避免自己写 checkbox 样式。 */
    function Toggle(props) {
      const on = props.checked === true
      return h(
        'div',
        { style: S.row },
        h(
          'div',
          { style: S.rowText },
          h('span', null, props.label),
          props.hint === undefined ? null : h('span', { style: S.hint }, props.hint),
        ),
        h(
          'button',
          {
            type: 'button',
            role: 'switch',
            'aria-checked': on ? 'true' : 'false',
            'aria-label': props.label,
            disabled: props.disabled === true,
            onClick: () => {
              if (props.disabled !== true) props.onChange(!on)
            },
            style: {
              position: 'relative',
              flex: 'none',
              width: '34px',
              height: '20px',
              padding: 0,
              border: 'none',
              borderRadius: '10px',
              cursor: props.disabled === true ? 'default' : 'pointer',
              background: on ? C.brand : C.border,
              transition: 'background .15s ease',
              opacity: props.disabled === true ? 0.5 : 1,
            },
          },
          h('span', {
            style: {
              position: 'absolute',
              top: '2px',
              left: on ? '16px' : '2px',
              width: '16px',
              height: '16px',
              borderRadius: '50%',
              background: 'var(--dsw-alias-switch-thumb, #fff)',
              transition: 'left .15s ease',
            },
          }),
        ),
      )
    }

    /** 一行滑块：目前只有窗口宽度用。 */
    function Slider(props) {
      return h(
        'div',
        { style: S.rowStacked },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '16px' } },
          h('span', null, props.label),
          h('span', { style: S.value }, props.display),
        ),
        h(
          'div',
          { style: S.track },
          h('input', {
            type: 'range',
            min: props.min,
            max: props.max,
            step: props.step,
            value: props.value,
            'aria-label': props.label,
            disabled: props.disabled === true,
            onChange: (event) => {
              props.onChange(Number(event.target.value))
            },
            style: S.range,
          }),
        ),
        props.hint === undefined ? null : h('span', { style: S.hint }, props.hint),
      )
    }

    /**
     * 读一份 JSON 响应，失败时抛带宿主原文的错。
     *
     * 必须先读 body 再判状态码：宿主拒绝非法输入时会给 400 + 一句能照做的中文
     * （「至少要有一个修饰键…」），只报 HTTP 400 等于把那句话吞了。
     * @returns 解析后的响应体。
     */
    async function jsonOrThrow(response) {
      const body = await response.json().catch(() => null)
      if (!response.ok) throw new Error((body && body.message) || 'HTTP ' + response.status)
      if (!body || body.ok !== true) throw new Error((body && body.message) || '宿主返回异常')
      return body
    }

    /** 读一次宿主配置。 */
    async function readConfig() {
      return (await jsonOrThrow(await fetch('/dsh-side-window/config', { cache: 'no-store' }))).config
    }

    /** 把整份配置写回宿主（宿主按 merge 处理）。 */
    async function writeConfig(config) {
      const response = await fetch('/dsh-side-window/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(config),
      })
      return (await jsonOrThrow(response)).config
    }

    /**
     * 录制期间让外壳临时卸掉全局热键，结束后装回去。
     *
     * 不卸的话按「当前生效的组合」会被操作系统截走：页面收不到 keydown（录不到），
     * 还会把侧栏窗口叫出来抢走焦点（录制态看起来假死）。失败就算了 —— 外壳有 2 分钟兜底。
     */
    function setHotkeyPaused(paused) {
      fetch('/dsh-side-window/hotkey-pause', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paused }),
      }).catch(() => {
        /* 宿主还是旧版 / 网络抖动：最多这次录制按旧组合没反应 */
      })
    }

    /** DSH 把「当前看的是哪个对话」持久化在这个键里（dsh-client-ui-workspace 的 selection store）。 */
    const SESSION_KEY = 'dsh.sessions.current'

    /**
     * 本窗口是不是侧栏那一侧。
     *
     * 主窗口和侧栏窗口加载同一个页面、同一个源，URL 里的 token 启动后还会被抹掉，
     * 所以由 dsh-shell 的 preload 注入标记（`window.__dshSidebar`）；调试时也认 URL 参数。
     * @returns 是否侧栏窗口。
     */
    function isSidebarWindow() {
      if (typeof window !== 'undefined' && window.__dshSidebar !== undefined && window.__dshSidebar.marker === true) {
        return true
      }
      try {
        return new URLSearchParams(window.location.search).has('dshSidebar')
      } catch {
        return false
      }
    }

    /**
     * 读本窗口当前的对话 id。
     * @returns session id；读不到时返回空串。
     */
    function readCurrentSession() {
      try {
        const raw = window.localStorage.getItem(SESSION_KEY)
        if (raw === null) return ''
        const parsed = JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object' && typeof parsed.sessionId === 'string' ? parsed.sessionId : ''
      } catch {
        return ''
      }
    }

    /**
     * 主窗口侧：把「当前对话」上报给宿主。
     * 每 700ms 看一眼 localStorage，只在变化时发一次请求。
     * @returns 清理函数。
     */
    function startSessionPublisher() {
      if (isSidebarWindow()) return () => {}
      let sent = ''
      const timer = setInterval(() => {
        const sessionId = readCurrentSession()
        if (sessionId === '' || sessionId === sent) return
        sent = sessionId
        fetch('/dsh-side-window/active-session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        })
          .then((response) => {
            if (!response.ok) sent = ''
          })
          .catch(() => {
            sent = ''
          })
      }, 700)
      return () => clearInterval(timer)
    }

    /**
     * 侧栏侧：跟随主窗口切换对话。
     *
     * 只在宿主上报的 id **发生变化**时动作，所以在侧栏里手动切对话不会被拉回去
     * （侧栏切换不改变宿主的 id，因为只有主窗口上报）。
     * @param ctx - 插件上下文。
     * @returns 清理函数。
     */
    function startSessionFollower(ctx) {
      if (!isSidebarWindow()) return () => {}
      let lastHost = null
      let warned = false
      const timer = setInterval(async () => {
        let body
        try {
          const response = await fetch('/dsh-side-window/active-session', { cache: 'no-store' })
          if (!response.ok) return
          body = await response.json()
        } catch {
          return
        }
        if (!body || body.ok !== true || body.follow !== true) return
        const target = typeof body.sessionId === 'string' ? body.sessionId : ''
        if (target === '' || target === lastHost) return
        lastHost = target
        if (target === readCurrentSession()) return
        const workspace = ctx.get('uiWorkspace')
        if (!workspace || typeof workspace.openSession !== 'function') {
          if (!warned) {
            warned = true
            console.warn('[dsh-side-window] uiWorkspace 不可用，跟随切换对话失效')
          }
          return
        }
        console.log('[dsh-side-window] follow -> ' + target)
        workspace.openSession(target)
        // openSession 是同步发起、异步生效的，过一会儿回头确认一下，失败要看得到
        window.setTimeout(() => {
          console.log('[dsh-side-window] follow ' + (readCurrentSession() === target ? 'ok' : 'failed') + ' -> ' + target)
        }, 1500)
      }, 900)
      return () => clearInterval(timer)
    }

    /**
     * 文件资源地址：`dsh-resource://file/session/<sid>/<path>`。
     *
     * 编码规则跟着 DSH 的 `file-address` 走：路径先按 `/` 分段再逐段编码（`/` 必须保持字面），
     * 段里的 `:` 保持字面（Windows 盘符 `E:`），反斜杠一律折成 `/`。
     * 自己拼而不是引内部包：这段格式是稳定的公开字面量，少一个依赖少一处版本耦合。
     * @param sessionId - 文件所属对话。
     * @param path - 工作区相对路径或绝对路径。
     * @returns 资源地址。
     */
    function fileResourceAddress(sessionId, path) {
      const normalized = String(path).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
      const encoded = normalized
        .split('/')
        .map((segment) => encodeURIComponent(segment).replace(/%3A/gi, ':'))
        .join('/')
      return 'dsh-resource://file/session/' + encodeURIComponent(String(sessionId)) + '/' + encoded
    }

    /**
     * 等一个客户端服务就位再动手。
     *
     * 为什么要等：`dsh-client-hmr` 热替换时，我们这个模块可能先于 contextMenus / sidebarRight 加载，
     * 那一瞬间 `ctx.get()` 是 undefined。等 5 秒就放弃并告警，不让一个可选功能拖垮整个插件。
     * @param ctx - 插件上下文。
     * @param name - 服务名（`contextMenus` / `sidebarRight`）。
     * @param onReady - 服务就位时调用，返回值当作 disposer。
     * @returns 清理函数。
     */
    function whenService(ctx, name, onReady) {
      let attempts = 0
      let timer = null
      let disposed = false
      let offReady = null
      const attempt = () => {
        if (disposed) return
        const service = ctx.get(name)
        if (service !== undefined && service !== null) {
          // 注册失败只告警：这个是可选功能，不能把设置页一起拖死
          try {
            offReady = onReady(service)
          } catch (error) {
            console.warn('[dsh-side-window] register into ' + name + ' failed: ' + (error && error.message ? error.message : error))
          }
          return
        }
        attempts += 1
        if (attempts >= 20) {
          // 日志一律 ASCII：页面 console 会经外壳转发进 shell.log，中文在那里会变乱码
          console.warn('[dsh-side-window] service ' + name + ' unavailable; open-in-side-window stays off')
          return
        }
        timer = window.setTimeout(attempt, 250)
      }
      attempt()
      return () => {
        disposed = true
        if (timer !== null) window.clearTimeout(timer)
        if (typeof offReady === 'function') offReady()
      }
    }

    /**
     * 把一条打开请求交给宿主，由外壳转给侧栏窗口。
     *
     * 刻意不报错、不兜底：侧栏没在跑的时候，点这一项就等于什么也没发生。
     * 菜单不 await 它，失败只在 Console 留一行。
     * @param payload - `{ address, sessionId, line? }`（文件）或 `{ url, sessionId }`（链接）。
     */
    function requestSideWindowOpen(payload) {
      fetch('/dsh-side-window/open-resource', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
        .then((response) => {
          // 404（宿主还是旧版本）也算「没发生」：不报错、不打假日志
          if (response.ok) console.log('[dsh-side-window] open in side window -> ' + (payload.address || payload.url))
        })
        .catch(() => {
          /* 宿主是旧版本、或者刚好不在：静默，不打扰 */
        })
    }

    /** 两个右键类别共用的一句话：侧栏没在跑时点它等于没点。 */
    const OPEN_IN_WINDOW = '在侧边窗口打开'

    /**
     * 主窗口侧：往右键菜单里加「在侧边窗口打开」。
     *
     * 两类 target 各注册一条，都只需要一次：
     * - `file`：@文件 chip、工具行（读/改/office）、交付物卡片、文档预览标题；
     * - `url`：消息里的链接、web 工具行的链接。
     *
     * 这里**不判断内容**：DSH 早就分好档了（Markdown 里的本地文件链接给的是 `file` 目标，
     * 只有它认定是网址的才给 `url`）。我们只负责把 kind 对应成自己的搬运格式：
     * 文件 → 资源地址，链接 → href 原样。猜内容会猜错，而且猜错是静默的。
     * @param ctx - 插件上下文。
     * @returns 清理函数。
     */
    function registerOpenMenus(ctx) {
      if (isSidebarWindow()) return () => {}
      return whenService(ctx, 'contextMenus', (menus) => {
        if (typeof menus.register !== 'function') return undefined
        const disposers = [
          menus.register({
            id: 'dsh-side-window.open-file-in-window',
            target: 'file',
            // 排在「打开方式(100)/下载(200)」前面：这是这几项里唯一跟本插件相关的
            order: 50,
            resolve: (target) => [{
              id: 'openFileInSideWindow',
              label: OPEN_IN_WINDOW,
              run: () => requestSideWindowOpen({
                address: fileResourceAddress(target.sessionId, target.path),
                sessionId: target.sessionId,
                line: target.line,
              }),
            }],
          }),
          menus.register({
            id: 'dsh-side-window.open-url-in-window',
            target: 'url',
            // 排在 DSH 自己的「在侧边栏打开」旁边（那条也是 100）
            order: 50,
            resolve: (target) => [{
              id: 'openUrlInSideWindow',
              label: OPEN_IN_WINDOW,
              run: () => requestSideWindowOpen({ url: target.url, sessionId: target.sessionId }),
            }],
          }),
        ]
        return () => {
          for (const off of disposers) if (typeof off === 'function') off()
        }
      })
    }

    /**
     * 等侧栏窗口切到某个对话（切完 openResource 才不会落到别的 Session 的停靠面上）。
     * @param sessionId - 目标对话。
     * @param timeoutMs - 最多等多久。
     * @returns 是否切过去了。
     */
    async function waitForSession(sessionId, timeoutMs) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (readCurrentSession() === sessionId) return true
        await new Promise((resolve) => window.setTimeout(resolve, 100))
      }
      return false
    }

    /**
     * 侧栏侧：收到请求 →（必要时切对话）→ 在自己的右栏打开它。
     *
     * 两种东西走同一个入口：
     * - 文件 → `openResource(dsh-resource://file/…)`，侧栏宽 460 < 768 时右栏自动全屏；
     * - 链接 → `openTabIn(sessionId, 'browser', { params: { url } })`，就是 DSH 自己
     *   那条「在侧边栏打开」用的同一个 tab 类型，只是开在这个窗口里。
     * @param ctx - 插件上下文。
     * @param payload - 外壳转来的 `{ address, sessionId, line? }` 或 `{ url, sessionId }`。
     */
    async function showResourceInSidebar(ctx, payload) {
      if (payload === null || typeof payload !== 'object') return
      const address = typeof payload.address === 'string' ? payload.address : ''
      const url = typeof payload.url === 'string' ? payload.url : ''
      if (address === '' && url === '') return
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
      if (sessionId !== '' && readCurrentSession() !== sessionId) {
        const workspace = ctx.get('uiWorkspace')
        if (workspace && typeof workspace.openSession === 'function') {
          workspace.openSession(sessionId)
          await waitForSession(sessionId, 2500)
        }
      }
      const right = ctx.get('sidebarRight')
      if (!right) {
        console.warn('[dsh-side-window] sidebarRight unavailable; cannot open it here')
        return
      }
      if (url !== '') {
        if (sessionId === '') return
        const tabs = ctx.get('sidebarRightTabs')
        if (tabs && typeof tabs.get === 'function' && tabs.get('browser') === undefined) {
          console.warn('[dsh-side-window] browser tab type unavailable; cannot open the link')
          return
        }
        right.openTabIn(sessionId, 'browser', { params: { url } })
        console.log('[dsh-side-window] opened link in side window -> ' + url)
        return
      }
      if (typeof right.openResource !== 'function') {
        console.warn('[dsh-side-window] sidebarRight.openResource unavailable')
        return
      }
      const line = Number.isInteger(payload.line) ? payload.line : undefined
      right.openResource(address, line === undefined ? undefined : { params: { line } })
      console.log('[dsh-side-window] opened in side window -> ' + address)
    }

    /**
     * 侧栏侧：订阅外壳转来的打开请求，并在页面就绪时取一次「还没送到的」。
     * @param ctx - 插件上下文。
     * @returns 清理函数。
     */
    function startSidebarOpener(ctx) {
      if (!isSidebarWindow()) return () => {}
      const bridge = window.__dshSidebar
      if (!bridge || typeof bridge.onOpenResource !== 'function') {
        // preload 改动 HMR 带不过去：这里必须重启侧栏窗口（设置页「保存并重启」）
        console.warn('[dsh-side-window] preload has no onOpenResource; restart the shell window to enable it')
        return () => {}
      }
      let queue = Promise.resolve()
      const handle = (payload) => {
        queue = queue
          .then(() => showResourceInSidebar(ctx, payload))
          .catch((error) => {
            console.warn('[dsh-side-window] open in side window failed: ' + (error && error.message ? error.message : error))
          })
      }
      const off = bridge.onOpenResource(handle)
      if (typeof bridge.takePendingOpen === 'function') {
        bridge.takePendingOpen()
          .then((payload) => { if (payload !== null && payload !== undefined) handle(payload) })
          .catch(() => { /* 没有就没取到，不影响监听 */ })
      }
      return () => { if (typeof off === 'function') off() }
    }

    /**
     * 把宿主返回的运行时状态说成人话。
     * @param runtime - `/dsh-side-window/runtime` 里的 runtime 字段；还没读到时为 null。
     * @returns 一行状态文本。
     */
    function runtimeText(runtime) {
      if (runtime === null || runtime === undefined) return '检查中…'
      if (runtime.ready === true) {
        if (runtime.source === 'env') return '已就绪（来自 DSH_SIDE_WINDOW_ELECTRON）'
        if (runtime.source === 'shared') {
          return '已就绪（复用已有的 Electron' + (runtime.version === null ? '' : ' ' + runtime.version) + '）'
        }
        return '已就绪（' + runtime.expectedVersion + '）'
      }
      if (runtime.state === 'downloading') return '正在下载 Electron（约 138 MiB）… 装完会自动拉起侧栏窗口'
      if (runtime.state === 'error') return '不可用：' + (runtime.message === '' ? '未知错误' : runtime.message)
      return '未安装：首次使用需要下载一次 Electron（约 138 MiB）'
    }

    /**
     * 录制热键：DOM 键盘事件 → Electron accelerator 的按键名。
     *
     * 用 `event.code`（物理键位）而不是 `event.key`：按住 Shift 时 `event.key` 会变成 `L`/`!`
     * 这种"已带修饰效果的字符"，拼出来的 accelerator 反而错。宿主 `normalizeHotkey` 认的
     * 就是下面这套名字，两边必须一致（改一边就要改另一边）。
     */
    const KEY_NAME_BY_CODE = {
      Space: 'Space',
      Enter: 'Enter',
      Tab: 'Tab',
      Backspace: 'Backspace',
      Delete: 'Delete',
      Insert: 'Insert',
      Home: 'Home',
      End: 'End',
      PageUp: 'PageUp',
      PageDown: 'PageDown',
      Escape: 'Escape',
      ArrowUp: 'Up',
      ArrowDown: 'Down',
      ArrowLeft: 'Left',
      ArrowRight: 'Right',
      Minus: '-',
      Equal: '=',
      Comma: ',',
      Period: '.',
      Slash: '/',
      Semicolon: ';',
      Quote: "'",
      BracketLeft: '[',
      BracketRight: ']',
      Backslash: '\\',
      Backquote: '`',
      NumpadDecimal: 'numdec',
      NumpadAdd: 'numadd',
      NumpadSubtract: 'numsub',
      NumpadMultiply: 'nummult',
      NumpadDivide: 'numdiv',
    }

    /**
     * @param event - 键盘事件。
     * @returns Electron accelerator 里的按键名；不认识的键返回空串。
     */
    function keyNameFromEvent(event) {
      const code = typeof event.code === 'string' ? event.code : ''
      const named = KEY_NAME_BY_CODE[code]
      if (named !== undefined) return named
      const letter = /^Key([A-Z])$/.exec(code)
      if (letter !== null) return letter[1]
      const digit = /^Digit([0-9])$/.exec(code)
      if (digit !== null) return digit[1]
      const numpad = /^Numpad([0-9])$/.exec(code)
      if (numpad !== null) return 'num' + numpad[1]
      if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code
      // code 缺失（合成事件 / 虚拟键盘）时退回 key：只认单字符字母数字
      const key = typeof event.key === 'string' ? event.key : ''
      if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase()
      if (/^[0-9]$/.test(key)) return key
      return ''
    }

    /**
     * 一行「呼出快捷键」：点「录制」后在页面上抓组合键。
     *
     * 只在按下合法组合时写进表单（真正生效要等「保存」，外壳 500ms 内热切换）。
     * 不提供 Win 键：Win 的组合基本被系统占着，最吓人的 Win+L 会直接锁屏。
     */
    function HotkeyField(props) {
      const [recording, setRecording] = useState(false)
      const [held, setHeld] = useState('')
      const [localError, setLocalError] = useState('')
      // 回调放 ref：Section 被 1.5s 轮询推着重渲染，依赖里带 onChange 会让监听器跟着拆装
      const onChangeRef = useRef(props.onChange)
      onChangeRef.current = props.onChange

      const stop = useCallback(() => {
        setRecording(false)
        setHeld('')
        setLocalError('')
      }, [])

      useEffect(() => {
        if (!recording) return undefined
        // 开始录制：让外壳把全局热键卸掉（否则按当前组合会被系统截走、还会叫出侧栏窗口）
        setHotkeyPaused(true)
        const onKeyDown = (event) => {
          // 录制期间吃掉所有按键：不然 Ctrl+F 之类会顺手触发页面/浏览器自己的行为
          event.preventDefault()
          event.stopPropagation()
          if (event.key === 'Escape') {
            // Esc 一律当取消：用户想放弃时手里常常还按着 Ctrl，不能录成 Ctrl+Escape
            stop()
            return
          }
          if (event.key === 'Control' || event.key === 'Shift' || event.key === 'Alt' || event.key === 'Meta') {
            const parts = []
            if (event.ctrlKey || event.key === 'Control') parts.push('Ctrl')
            if (event.altKey || event.key === 'Alt') parts.push('Alt')
            if (event.shiftKey || event.key === 'Shift') parts.push('Shift')
            setHeld(parts.length === 0 ? '…' : parts.join(' + ') + ' + …')
            return
          }
          if (event.metaKey) {
            setLocalError('不支持 Win 键组合（会被系统占用），请用 Ctrl / Alt / Shift')
            return
          }
          const modifiers = []
          if (event.ctrlKey) modifiers.push('Ctrl')
          if (event.altKey) modifiers.push('Alt')
          if (event.shiftKey) modifiers.push('Shift')
          if (modifiers.length === 0) {
            setLocalError('要带上 Ctrl / Alt / Shift 之一')
            return
          }
          const key = keyNameFromEvent(event)
          if (key === '') {
            setLocalError('这个键不能用作快捷键')
            return
          }
          onChangeRef.current(modifiers.join('+') + '+' + key)
          stop()
        }
        // 焦点跑掉就结束录制：别停在「监听器还挂着但再也收不到键」的假死态
        const onBlur = () => stop()
        window.addEventListener('keydown', onKeyDown, true)
        window.addEventListener('blur', onBlur)
        return () => {
          window.removeEventListener('keydown', onKeyDown, true)
          window.removeEventListener('blur', onBlur)
          // 结束录制（正常录完、取消、失焦、组件卸载）：把热键装回去
          setHotkeyPaused(false)
        }
      }, [recording, stop])

      const parts = String(props.value === undefined || props.value === null ? '' : props.value)
        .split('+')
        .filter((part) => part !== '')
      const state = props.state
      // 只认「当前表单里这个值」的注册结果：改过还没保存时，上一次失败的信息已经过期了
      const stateMatches = state !== null && state !== undefined && state.requested === props.value
      const stateText =
        localError !== ''
          ? localError
          : stateMatches && state.ok === false
            ? '注册失败：' + (state.message === '' ? '该组合可能被其它程序占用' : state.message)
            : ''

      return h(
        'div',
        { style: S.row },
        h(
          'div',
          { style: S.rowText },
          h('span', null, '呼出快捷键'),
          h(
            'span',
            { style: stateText === '' ? S.hint : { ...S.hint, color: C.danger } },
            recording
              ? '请按下组合键（不含 Win 键）；Esc 取消'
              : stateText !== ''
                ? stateText
                : '显示 / 收起侧栏窗口。点「录制」可改，保存后立即生效；和别的程序撞车会注册失败。',
          ),
        ),
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              flexWrap: 'wrap',
              gap: '8px',
              flex: 'none',
              minHeight: '20px',
            },
          },
          recording
            ? h('span', { style: { ...S.hint, color: C.brand } }, held === '' ? '…' : held)
            : h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
                parts.length === 0
                  ? h('span', { style: S.hint }, '未设置')
                  : parts.map((part, index) =>
                      h(
                        'kbd',
                        {
                          key: index + '-' + part,
                          style: {
                            minWidth: '18px',
                            padding: '1px 6px',
                            textAlign: 'center',
                            border: '0.5px solid ' + C.border,
                            borderRadius: 'var(--dsw-radius-md, 8px)',
                            background: C.fill,
                            color: C.label,
                            fontSize: '12px',
                            lineHeight: '18px',
                            fontFamily: 'inherit',
                          },
                        },
                        part,
                      ),
                    ),
              ),
          h(
            'button',
            {
              type: 'button',
              disabled: props.disabled === true,
              onClick: () => {
                if (recording) {
                  stop()
                  return
                }
                setLocalError('')
                setHeld('')
                setRecording(true)
              },
              style: { ...S.button, ...(props.disabled === true ? S.buttonDisabled : {}) },
            },
            recording ? '取消' : '录制',
          ),
        ),
      )
    }

    /**
     * 把 `#rgb` / `#rrggbb` / `rgb()` / `rgba()` 解析成 `[r, g, b]`。
     * @returns 认不出时返回 null。
     */
    function parseCssColor(text) {
      const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text)
      if (hex !== null) {
        const h = hex[1].length === 3 ? hex[1].split('').map((c) => c + c).join('') : hex[1]
        return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
      }
      const match = /^rgba?\(([^)]+)\)$/.exec(text)
      if (match === null) return null
      const parts = match[1].split(',').map((v) => Number(v.trim()))
      return parts.length >= 3 && parts.slice(0, 3).every((v) => Number.isFinite(v)) ? parts.slice(0, 3) : null
    }

    /**
     * 侧栏窗口的外观效果：画布透明度 + 强制隐藏第三方背景层。
     *
     * **画布透明度**：把 `--dsw-alias-bg-base` 换成带 alpha 的 rgba，别的 token 不动。两处关键
     * （都是照开源实现定的）：
     *  - 必须写在 **body** 上，不能写 html：DSH 的 theme-presenter 把主题 token 以 body 内联样式
     *    下发，底色样式表也按 `body[data-ds-dark-theme]` 取值 —— 写在 html 上会被 body 的声明压住
     *    （实测 documentElement 上读到的是空串，窗口就"没透"）。
     *  - 先去掉自己的覆盖再读当前主题色，否则第二次会把自己上一轮写的 rgba 当源色，越叠越黑。
     * 画布是 `AppFrame.module.css` 的 `.frame { background: var(--dsw-alias-bg-base) }`；
     * 左侧栏另用 `--dsw-specific-sidebar-fill`，这里故意不碰 —— 只透画布，面板保持实心。
     *
     * **第三方背景层跟随不透明度**（默认关）：外观/壁纸插件会在 `body` 上挂一层铺满窗口、负 z-index
     * 的背景层（`#dsw-wallpaper-engine-layer`、`.we-scrim`…），它们盖在桌面和我们之间。这里**按结构
     * 识别、不认插件名**：body 直接子元素 + `position:fixed` + 铺满视口 + `z-index < 0` + 不是 `#root`。
     * 命中后把它们的 `opacity` 调成**和画布同一个值**（`!important` 内联，压过插件自己的声明）——
     * 不是删掉：壁纸还在，只是半透明，桌面能透出来。关掉开关立即恢复成 1。
     * 这是"用户明知代价才开"的能力：壁纸会跟着变淡；对方升级换了结构可能不再命中。
     * @returns 清理函数。
     */
    function startCanvasEffects() {
      if (!isSidebarWindow()) return () => {}
      const token = '--dsw-alias-bg-base'
      let alpha = 1
      let forceLayers = false
      let alive = true
      /** 被我们调过透明度的第三方背景层（恢复时逐个摘掉 opacity）。 */
      const matchedLayers = new Set()
      const restoreLayers = () => {
        for (const element of matchedLayers) element.style.removeProperty('opacity')
        matchedLayers.clear()
      }
      const applyLayerOpacity = () => {
        if (!forceLayers || document.body === null) return
        const value = alpha < 1 ? String(alpha) : ''
        const viewportWidth = window.innerWidth
        const viewportHeight = window.innerHeight
        for (const element of document.body.children) {
          if (element.id === 'root') continue
          if (element.tagName === 'SCRIPT' || element.tagName === 'STYLE' || element.tagName === 'LINK') continue
          const style = getComputedStyle(element)
          if (style.position !== 'fixed') continue
          const depth = Number(style.zIndex)
          if (!Number.isFinite(depth) || depth >= 0) continue
          const rect = element.getBoundingClientRect()
          if (rect.width < viewportWidth * 0.9 || rect.height < viewportHeight * 0.9) continue
          if (value === '') element.style.removeProperty('opacity')
          else element.style.setProperty('opacity', value, 'important')
          if (!matchedLayers.has(element)) {
            matchedLayers.add(element)
            const name = typeof element.className === 'string' && element.className !== '' ? '.' + element.className.trim().split(/\s+/)[0] : ''
            console.log('[dsh-side-window] third-party bg layer ' + element.tagName.toLowerCase() + (element.id ? '#' + element.id : '') + name + ' z=' + depth)
          }
        }
      }
      const paint = () => {
        const host = document.body
        if (host === null) return
        host.style.removeProperty(token)
        if (alpha < 1) {
          const rgb = parseCssColor(getComputedStyle(host).getPropertyValue(token).trim())
          if (rgb !== null) host.style.setProperty(token, 'rgba(' + rgb.join(',') + ',' + alpha + ')')
        }
        applyLayerOpacity()
      }
      const load = () => {
        fetch('/dsh-side-window/config', { cache: 'no-store' })
          .then((response) => (response.ok ? response.json() : null))
          .then((body) => {
            if (!alive || body === null || body.ok !== true) return
            const config = body.config
            const next = Math.max(0.4, Math.min(1, Number(config.bgAlpha) || 1))
            const nextForce = config.forceTransparentLayers === true
            const alphaChanged = next !== alpha
            const forceChanged = nextForce !== forceLayers
            alpha = next
            forceLayers = nextForce
            if (alphaChanged) console.log('[dsh-side-window] canvas alpha -> ' + alpha)
            if (forceChanged && !forceLayers) restoreLayers()
            if (alphaChanged || forceChanged) paint()
          })
          .catch(() => {})
      }
      // 插件晚挂载/重建：body 子节点一变就补扫一次（不监听属性，避免自己写 opacity 触发循环）
      const mutation = new MutationObserver(() => applyLayerOpacity())
      if (document.body !== null) mutation.observe(document.body, { childList: true })
      // 深浅色切换时主题色变了：用新值重算一遍
      const themeWatch = new MutationObserver(paint)
      themeWatch.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
      load()
      // 宿主写的另一份文件：1 秒看一眼 —— 设置页在主窗口，改完只能靠这条轮询送过来
      const timer = setInterval(load, 1000)
      return () => {
        alive = false
        clearInterval(timer)
        mutation.disconnect()
        themeWatch.disconnect()
        restoreLayers()
        if (document.body !== null) document.body.style.removeProperty(token)
      }
    }

    /**
     * 顶部把手 + 小工具条（只在侧栏窗口里出现）。
     *
     * 窗口没有标题栏，这就是它唯一的窗口级控件：位置在顶部正中、**底色全透明**。
     * 收起时是一道很扁的 ∧，点一下翻成 ∨ 并摊开「固定 / 退出」两个图标键。
     *
     * 两个必须做对的地方：
     *  - 展开期间要外壳软固定（hold）：否则手一离开窗口，失焦收起会把窗口连同工具条一起带走；
     *  - 窗口被收起（热键 / 退出）时页面会变 hidden，工具条要自己收掉，否则下次呼出来还是摊开的、
     *    而外壳那边 hold 已经松了 —— 状态就对不上了。
     *
     * 关闭只有两种：再点把手、点外面。不接管 Esc。
     */
    const TOOLBAR_CSS = [
      '[data-sw-tool]{background:transparent;border:0;padding:0;cursor:pointer;display:flex;',
      'align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary,#5a6070);',
      'opacity:.82;transition:opacity .15s ease,color .15s ease;outline:none}',
      '[data-sw-tool]:hover{opacity:1;color:var(--dsw-alias-label-primary,#0f1115)}',
      '[data-sw-tool][data-active="true"]{opacity:1;color:var(--dsw-alias-brand-primary,#4d6bfe)}',
      '[data-sw-tool][data-sw-handle]{width:44px;height:14px;color:var(--dsw-alias-label-tertiary,#8a90a0);opacity:.5}',
      '[data-sw-tool][data-sw-handle]:hover{opacity:1}',
      '[data-sw-tool][data-sw-action]{width:26px;height:26px}',
      '[data-sw-chev]{transition:transform .18s ease}',
    ].join('')

    /** 一个 16×16 的描边图标；paths 是若干条 path 的 d。 */
    function strokeIcon(paths, size) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
        paths.map((d, index) => h('path', { key: index, d })),
      )
    }

    /** 固定：图钉。 */
    const PIN_PATHS = ['M5 2.5h6', 'M6.2 2.5 5.4 6.2h5.2L9.8 2.5', 'M4.2 6.2h7.6', 'M8 6.2V14']
    /** 退出：往右边框里收（就是窗口实际的动作）。 */
    const EXIT_PATHS = ['M3 8h6.2', 'M6.8 5.4 9.4 8l-2.6 2.6', 'M12.2 3.8v8.4']

    function WindowToolbar() {
      const [open, setOpen] = useState(false)
      const [pinned, setPinned] = useState(false)
      const rootRef = useRef(null)
      const api = typeof window === 'undefined' ? undefined : window.__dshSidebar
      const ready = api !== undefined && typeof api.setPinned === 'function'

      // 初始状态 + 外壳广播（别处改了固定，按钮跟着变）
      useEffect(() => {
        if (!ready) return () => {}
        let alive = true
        api
          .getPinned()
          .then((value) => {
            if (alive) setPinned(value === true)
          })
          .catch(() => {})
        const off = api.onPinnedChange((value) => setPinned(value === true))
        return () => {
          alive = false
          off()
        }
      }, [ready])

      // 只在卸载时释放一次；展开/收起用下面那个 effect，免得每次切换都先松后紧
      useEffect(() => {
        if (!ready) return () => {}
        return () => {
          api.setHold(false).catch(() => {})
        }
      }, [ready])

      // 展开 = 软固定
      useEffect(() => {
        if (!ready) return
        api.setHold(open).catch(() => {})
      }, [open, ready])

      // 点外面关闭：捕获阶段，避免被页面自己的 pointerdown 吃掉
      useEffect(() => {
        if (!open) return () => {}
        const onPointerDown = (event) => {
          if (rootRef.current !== null && rootRef.current.contains(event.target)) return
          setOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => document.removeEventListener('pointerdown', onPointerDown, true)
      }, [open])

      // 窗口收起 → 页面 hidden：把工具条收掉，别让下次呼出来还是摊开的
      useEffect(() => {
        const onVisibility = () => {
          if (document.hidden) setOpen(false)
        }
        document.addEventListener('visibilitychange', onVisibility)
        return () => document.removeEventListener('visibilitychange', onVisibility)
      }, [])

      if (!ready) return null

      const togglePin = () => {
        const next = !pinned
        setPinned(next)
        api
          .setPinned(next)
          .then((value) => setPinned(value === true))
          .catch(() => setPinned(!next))
      }
      const leave = () => {
        setOpen(false)
        api.hide().catch(() => {})
      }

      return h(
        'div',
        {
          ref: rootRef,
          style: {
            position: 'fixed',
            top: '4px',
            left: '50%',
            transform: 'translateX(-50%)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '2px',
            zIndex: 2147483000,
            pointerEvents: 'auto',
            background: 'transparent',
          },
        },
        h('style', { key: 'css' }, TOOLBAR_CSS),
        h(
          'button',
          {
            key: 'handle',
            type: 'button',
            title: open ? '收起工具条' : '窗口工具',
            'aria-expanded': open,
            'data-sw-tool': '',
            'data-sw-handle': '',
            onClick: () => setOpen(!open),
          },
          h(
            'svg',
            {
              width: 22,
              height: 8,
              viewBox: '0 0 22 8',
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.3,
              strokeLinecap: 'round',
              'data-sw-chev': '',
              style: { transform: open ? 'rotate(180deg)' : 'none' },
            },
            h('path', { d: 'M2 7 11 2 20 7' }),
          ),
        ),
        open
          ? h(
              'div',
              {
                key: 'row',
                style: { display: 'flex', alignItems: 'center', gap: '2px', background: 'transparent' },
              },
              h(
                'button',
                {
                  type: 'button',
                  title: pinned ? '已固定（不自动收起 + 置顶）' : '固定（不自动收起 + 置顶）',
                  'aria-pressed': pinned,
                  'data-sw-tool': '',
                  'data-sw-action': '',
                  'data-active': pinned ? 'true' : 'false',
                  onClick: togglePin,
                },
                strokeIcon(PIN_PATHS, 16),
              ),
              h(
                'button',
                {
                  type: 'button',
                  title: '退出侧栏（热键可再叫回来）',
                  'data-sw-tool': '',
                  'data-sw-action': '',
                  onClick: leave,
                },
                strokeIcon(EXIT_PATHS, 16),
              ),
            )
          : null,
      )
    }

    /** 设置页本体。 */
    function Section() {
      const [config, setConfig] = useState(null)
      const [error, setError] = useState('')
      const [status, setStatus] = useState(null)
      const [busy, setBusy] = useState(false)
      const [runtime, setRuntime] = useState(null)
      const [hotkeyState, setHotkeyState] = useState(null)
      /** 上一次「宿主确认写盘」的配置：用来判断表单里有没有未保存的改动。 */
      const [saved, setSaved] = useState(null)

      useEffect(() => {
        let alive = true
        readConfig()
          .then((next) => {
            if (!alive) return
            setConfig(next)
            setSaved(next)
          })
          .catch((cause) => {
            if (alive) setError('读取侧栏设置失败：' + String((cause && cause.message) || cause))
          })
        return () => {
          alive = false
        }
      }, [])

      // 运行时状态：外壳要一份独立的 Electron，首次使用才下载。轮询而不是只读一次，
      // 因为下载在宿主后台跑，用户在这里能看着它变成「已就绪」。
      useEffect(() => {
        let alive = true
        const tick = () => {
          fetch('/dsh-side-window/runtime', { cache: 'no-store' })
            .then((response) => {
              // 宿主半侧还是旧代码时这条路由不存在：说清楚，而不是一直「检查中…」
              if (response.status === 404) {
                return { ok: true, runtime: { ready: false, state: 'error', message: '宿主的运行时接口还没生效：重组一次 profile 或重启 DSH' } }
              }
              return response.ok ? response.json() : null
            })
            .then((body) => {
              if (alive && body !== null && body.ok === true) {
                setRuntime(body.runtime === undefined ? null : body.runtime)
                // 外壳写下的注册结果；旧宿主没有这个字段，当"不知道"处理
                setHotkeyState(body.hotkey === undefined ? null : body.hotkey)
              }
            })
            .catch(() => {})
        }
        tick()
        const timer = setInterval(tick, 1500)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])

      /** 手动下载/重试：宿主立即返回，下载完成会把外壳拉起来。 */
      const installRuntime = useCallback(() => {
        fetch('/dsh-side-window/runtime/install', { method: 'POST' })
          .then((response) => response.json().catch(() => null))
          .then((body) => {
            if (body !== null && body.ok === true) setRuntime(body.runtime)
          })
          .catch(() => {})
      }, [])

      const patch = useCallback((next) => {
        setConfig((previous) => (previous === null ? previous : { ...previous, ...next }))
        setStatus(null)
      }, [])

      /**
       * 画布不透明度的自动保存（防抖 250ms）。
       *
       * 这一项是「拖着看效果」的控件，所以不跟其它设置一样等「保存」：拖动即写盘，
       * 侧栏窗口 1 秒轮询拿到新值。只 POST `{bgAlpha}` 一个字段（宿主按 merge 处理），
       * 不会把表单里其它没保存的改动一起写进去。
       */
      const bgSaveTimer = useRef(null)
      const saveBgAlpha = useCallback((value) => {
        if (bgSaveTimer.current !== null) clearTimeout(bgSaveTimer.current)
        bgSaveTimer.current = setTimeout(() => {
          bgSaveTimer.current = null
          fetch('/dsh-side-window/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bgAlpha: value }),
          })
            .then((response) => response.json().catch(() => null))
            .then((body) => {
              if (body === null || body.ok !== true) return
              // 只同步这一个字段：整份替换会把用户没保存的其它改动冲掉
              setSaved((previous) => (previous === null ? previous : { ...previous, bgAlpha: body.config.bgAlpha }))
            })
            .catch(() => {})
        }, 250)
      }, [])
      useEffect(
        () => () => {
          if (bgSaveTimer.current !== null) clearTimeout(bgSaveTimer.current)
        },
        [],
      )

      const save = useCallback(async () => {
        if (config === null || busy) return
        setBusy(true)
        setStatus(null)
        try {
          const written = await writeConfig(config)
          setConfig(written)
          setSaved(written)
          setStatus({ kind: 'ok', text: '已保存。快捷键、置顶、跟随立即生效；宽度 / 透明度 / 自动收起点「保存并重启」。' })
        } catch (cause) {
          setStatus({ kind: 'error', text: '保存失败：' + String((cause && cause.message) || cause) })
        } finally {
          setBusy(false)
        }
      }, [config, busy])

      /** 保存 + 重启：设置改完一般都要重启才生效，合成一个按钮少点一次。 */
      const saveAndRestart = useCallback(async () => {
        if (config === null || busy) return
        setBusy(true)
        setStatus(null)
        try {
          const written = await writeConfig(config)
          setConfig(written)
          setSaved(written)
          const response = await fetch('/dsh-side-window/restart', { method: 'POST' })
          if (response.status === 404 || response.status === 405) {
            setStatus({ kind: 'error', text: '已保存，但宿主还没有重启接口：重启一次 DSH 后即可一键重启。' })
            return
          }
          const body = await response.json().catch(() => null)
          if (!response.ok || !body || body.ok !== true) {
            throw new Error((body && body.message) || 'HTTP ' + response.status)
          }
          setStatus({ kind: 'ok', text: '已保存，侧栏窗口已重启。' })
        } catch (cause) {
          setStatus({ kind: 'error', text: '重启失败：' + String((cause && cause.message) || cause) })
        } finally {
          setBusy(false)
        }
      }, [config, busy])

      if (error !== '') {
        return h('div', { style: { ...S.root, color: C.danger } }, error)
      }
      if (config === null) {
        return h('div', { style: { ...S.root, color: C.tertiary } }, '正在读取侧栏设置…')
      }

      // 纯渲染保护：宿主正常时这两个值一定存在；只有半途换了旧宿主才会走到 `||` 后面。
      // 真实默认值在宿主里，这里不复制一份。
      const width = Number(config.width) || 460
      const bgPercent = Math.round(Math.max(0.4, Math.min(1, Number(config.bgAlpha) || 1)) * 100)
      const hotkeyText =
        config.hotkey === undefined || config.hotkey === null || String(config.hotkey).trim() === ''
          ? 'Ctrl+Shift+L'
          : String(config.hotkey)
      const disabled = busy
      // 有未保存改动时，底部别把表单值说成「当前生效的值」
      const dirty = saved !== null && JSON.stringify(saved) !== JSON.stringify(config)

      return h(
        'div',
        { style: S.root },
        h(
          'div',
          { style: S.intro },
          '把 DSH 变成一个贴在屏幕右侧的侧栏窗口。设置保存在本机的 shell.json：窗口宽度、点别处自动收起需要重启侧栏窗口才生效；「呼出快捷键」「窗口置顶」「跟随主窗口切换对话」保存后立即生效。',
        ),
        h(
          'div',
          { style: S.card },
          h(Toggle, {
            label: '启动时在后台准备窗口',
            hint:
              'DSH 启动后窗口在后台待命：屏幕上看不到、不抢焦点，按 ' +
              hotkeyText +
              ' 滑出。关掉则启动时不起进程，只能靠「保存并重启」拉起。',
            checked: config.enabled === true,
            disabled,
            onChange: (next) => patch({ enabled: next }),
          }),
          h('div', { style: { borderTop: '0.5px solid ' + C.border } }),
          h(HotkeyField, {
            value: hotkeyText,
            state: hotkeyState,
            disabled,
            onChange: (next) => patch({ hotkey: next }),
          }),
          h('div', { style: { borderTop: '0.5px solid ' + C.border } }),
          h(Slider, {
            label: '窗口宽度',
            display: width + ' px',
            min: 320,
            max: 900,
            step: 10,
            value: width,
            disabled,
            hint: '建议 380–560；超过屏幕宽度一半会压住左侧的会话列表。',
            onChange: (next) => patch({ width: next }),
          }),
          h('div', { style: { borderTop: '0.5px solid ' + C.border } }),
          h(Slider, {
            label: '画布不透明度',
            display: bgPercent + ' %',
            min: 40,
            max: 100,
            step: 5,
            value: bgPercent,
            disabled,
            hint: '只影响侧栏窗口的底色，文字和面板不动。拖动自动保存，侧栏约 1 秒内跟上；装了会铺不透明背景的插件时，透不出桌面是正常的。',
            onChange: (next) => {
              const value = next / 100
              patch({ bgAlpha: value })
              saveBgAlpha(value)
            },
          }),
          h('div', { style: { borderTop: '0.5px solid ' + C.border } }),
          h(Toggle, {
            label: '第三方背景层也变透明',
            hint: '按结构识别 body 上铺满窗口、负层级的背景层（壁纸/外观插件挂的），把它们的透明度调成和上面「画布不透明度」一样——壁纸还在，只是变淡、桌面能透出来。关掉即恢复。对方升级换了结构可能就不再命中。保存后约 1 秒生效。',
            checked: config.forceTransparentLayers === true,
            disabled,
            onChange: (next) => patch({ forceTransparentLayers: next }),
          }),
          h('div', { style: { borderTop: '0.5px solid ' + C.border } }),
          h(Toggle, {
            label: '点别处自动收起',
            hint: '侧栏窗口失去焦点时滑出屏幕；再按 ' + hotkeyText + ' 拉回来。重启侧栏窗口后生效。',
            checked: config.autoHideOnBlur !== false,
            disabled,
            onChange: (next) => patch({ autoHideOnBlur: next }),
          }),
          h('div', { style: { borderTop: '0.5px solid ' + C.border } }),
          h(Toggle, {
            label: '窗口置顶',
            hint: '默认关闭：侧栏显示后自己排在最前，但会被别的应用的置顶窗口（悬浮视频、桌宠等）压住。打开后侧栏永远盖在其它窗口之上。保存后立即生效。',
            checked: config.alwaysOnTop === true,
            disabled,
            onChange: (next) => patch({ alwaysOnTop: next }),
          }),
          h('div', { style: { borderTop: '0.5px solid ' + C.border } }),
          h(Toggle, {
            label: '跟随主窗口切换对话',
            hint: '在主窗口里换对话时，侧栏跟着换；在侧栏里换对话不会影响主窗口。保存后立即生效。',
            checked: config.followMainSession === true,
            disabled,
            onChange: (next) => patch({ followMainSession: next }),
          }),
        ),
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: S.row },
            h(
              'div',
              { style: S.rowText },
              h('span', null, '窗口运行时'),
              h('span', { style: S.hint }, runtimeText(runtime)),
            ),
            runtime !== null && runtime.ready === false && runtime.state !== 'downloading'
              ? h(
                  'button',
                  { type: 'button', onClick: installRuntime, style: S.button },
                  runtime.state === 'error' ? '重试' : '下载并安装',
                )
              : null,
          ),
        ),
        h(
          'div',
          { style: S.footer },
          h(
            'button',
            {
              type: 'button',
              onClick: save,
              disabled,
              style: { ...S.buttonPrimary, ...(disabled ? S.buttonDisabled : {}) },
            },
            busy ? '处理中…' : '保存',
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: saveAndRestart,
              disabled,
              style: { ...S.button, ...(disabled ? S.buttonDisabled : {}) },
            },
            '保存并重启',
          ),
          h(
            'span',
            {
              style: {
                ...S.status,
                color: status === null ? C.tertiary : status.kind === 'ok' ? C.success : C.danger,
              },
            },
            status === null ? (dirty ? '有未保存的修改' : '呼出快捷键：' + hotkeyText) : status.text,
          ),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => startSessionPublisher(), 'dsh-side-window: publish active session')
        ctx.effect(() => startSessionFollower(ctx), 'dsh-side-window: follow main session')
        ctx.effect(() => registerOpenMenus(ctx), 'dsh-side-window: open in side window menu')
        ctx.effect(() => startSidebarOpener(ctx), 'dsh-side-window: open in side window handler')
        ctx.effect(() => startCanvasEffects(), 'dsh-side-window: canvas effects')
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'dsh-side-window', order: 34, label: () => '侧栏窗口' },
            Section,
          ),
        )
        // 顶部把手 + 固定/退出：只有侧栏那一侧渲染，主窗口注册了也是 null
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            { name: 'shell.overlay', id: 'dsh-side-window.toolbar', order: 100 },
            () => (isSidebarWindow() ? h(WindowToolbar) : null),
          ),
        )
      },
    }
  },
})
