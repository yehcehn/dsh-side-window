/**
 * dsh-side-window：把 DSH 做成贴边的侧栏窗口（宿主半侧）。
 *
 * 背景：桌面版界面走 dsh-app:// 协议 + 主进程注入 cookie，插件拿不到窗口能力；
 * 但宿主持有每次启动随机生成的登录 token，`ctx.connection.authenticatedUrl()` 就是官方出口。
 * 外壳（同包的 `shell/`）拿着这个地址开一个无边框、贴右、可滑出的 Electron 窗口。
 *
 * @module dsh-side-window
 */
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-side-window'
export const inject = ['webServer', 'connection']

/**
 * 自写外壳目录：随包分发（`package.json` 的 `files` 里带 `shell`）。
 * 用包内相对路径定位，装到谁的机器上、装到哪个目录都对。
 */
const SHELL_DIR = fileURLToPath(new URL('./shell/', import.meta.url)).replace(/[\\/]+$/, '')
/** DSH 数据根，取值顺序与官方的 dsh-home-paths 一致：显式配置 > $DSH_HOME > ~/.dsh。 */
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
/** 外壳用的 Electron 版本；写死才有可复现的行为，升级时改这里并重测。 */
const ELECTRON_VERSION = '43.3.0'
/** 我们自己的运行时目录：带版本号，和别人的 Electron 互不干扰。 */
const RUNTIME_DIR = join(DSH_HOME, 'side-window', 'runtime', ELECTRON_VERSION)
/** dsh-pet 把 Electron 解在这里：只读复用，绝不往里写。 */
const SHARED_ELECTRON_DIR = join(DSH_HOME, 'electron')
/** 下载源：默认走国内镜像，可用环境变量换回官方 GitHub。 */
const ELECTRON_MIRROR =
  process.env.DSH_SIDE_WINDOW_MIRROR ||
  process.env.ELECTRON_MIRROR ||
  'https://npmmirror.com/mirrors/electron/'
/** 状态目录（shell.json / shell.url / shell.pid / 日志），跟着 DSH 的 home 走。 */
const FLAG_DIR = join(DSH_HOME, 'side-window', 'state')
const FLAG_FILE = join(FLAG_DIR, 'toggle.flag')
/**
 * 「在侧栏窗口打开」的请求文件。
 *
 * 主窗口右键文件 → 宿主写这里 → 外壳 120ms 内读到就滑出窗口并把地址推给页面。
 * 和 toggle.flag 同一套 mtime 机制：不新增轮询、不新增连接，空闲时零开销。
 */
const OPEN_FILE = join(FLAG_DIR, 'open.json')
/** 请求序号，只用于日志与去重（页面重复收到同一条不会重开）。 */
let openSeq = 0

/**
 * 「主窗口当前在看哪个对话」的内存镜像。
 *
 * 主窗口里的客户端插件把变化 POST 上来，侧栏窗口再 GET 下去自己切。
 * 只放内存：DSH 重启后由主窗口重新上报，不需要落盘。
 */
const activeSession = { sessionId: '', at: 0 }

/**
 * 本宿主拉起的外壳句柄。
 *
 * 有句柄就直接杀：省掉一次同步 powershell 查命令行（实测 365–450ms，而且阻塞宿主事件循环）。
 * 只有「上一个宿主留下的外壳」才需要走 pid 文件 + 命令行的冷路径。
 */
let shellChild = null

/**
 * 插件是否已被禁用 / 卸载 / 重载。
 *
 * 卸载后所有续命路径（Electron 下载完成、启动重试、排队中的重启）都必须停手，
 * 否则会在卸载之后再拉一个外壳出来——那份外壳没人管，页面还连着旧端口和旧 token。
 */
let disposed = false

/** apply 的代次：旧一代的 dispose 不得把新一代拉起的外壳杀掉。 */
let applyGeneration = 0

/** 重启串行队列：连点「保存并重启」只跑一次，不会撞出两个外壳。 */
let restartChain = Promise.resolve()

/** 把 unknown 异常压成一行文本。 */
function messageOf(cause) {
  return cause instanceof Error ? cause.message : String(cause)
}

/** 确保状态目录存在；目录建不出来只告警，不影响路由注册。 */
function ensureStateDir() {
  try {
    mkdirSync(FLAG_DIR, { recursive: true })
  } catch (cause) {
    console.warn('[dsh-side-window] state dir unavailable: ' + messageOf(cause))
  }
}

/**
 * 读 Electron 发行目录里的 `version` 文件（发行包自带，内容是 `43.3.0` 这种）。
 * 只在复用别人的运行时前判断「够不够新」用；读不到就当没问题。
 * @param dir - 运行时根目录。
 * @returns 版本文本与大版本号，读不到时返回 null。
 */
function readElectronVersion(dir) {
  try {
    const text = readFileSync(join(dir, 'version'), 'utf8').trim()
    const major = Number.parseInt(text.split('.')[0], 10)
    return Number.isFinite(major) ? { text, major } : null
  } catch {
    return null
  }
}

/** 外壳只用 BrowserWindow / transparent / contextBridge / screen，太老的版本才拒绝。 */
const MIN_ELECTRON_MAJOR = 28

/**
 * 按顺序找一个能用的 Electron：环境变量 → 我们自己的 → dsh-pet 装的（只读）。
 *
 * 全程只读探测，任何一层都不写别人的目录——共用一份运行时可以，共用版本目录不行。
 * @returns 命中的可执行文件与来源；一个都没有时返回 null。
 */
function findElectron() {
  const candidates = []
  if (process.env.DSH_SIDE_WINDOW_ELECTRON) {
    candidates.push({ exe: process.env.DSH_SIDE_WINDOW_ELECTRON, source: 'env', version: null })
  }
  candidates.push({ exe: join(RUNTIME_DIR, 'electron.exe'), source: 'own', version: ELECTRON_VERSION })
  candidates.push({ exe: join(SHARED_ELECTRON_DIR, 'electron.exe'), source: 'shared', version: null })

  for (const candidate of candidates) {
    if (!existsSync(candidate.exe)) continue
    if (candidate.source === 'shared') {
      const version = readElectronVersion(SHARED_ELECTRON_DIR)
      if (version !== null && version.major < MIN_ELECTRON_MAJOR) continue
      candidate.version = version === null ? null : version.text
    }
    return candidate
  }
  return null
}

/** 下载状态只放宿主内存；DSH 重启后按磁盘重新判断，坏状态不会留下来。 */
const runtimeInstall = { state: 'idle', message: '' }
let installing = null

/**
 * 运行时快照：`/dsh-side-window/runtime` 与设置页共用一份形状。
 * @returns 是否就绪、来源、版本、期望路径、下载状态与失败原因。
 */
function runtimeSnapshot() {
  const found = findElectron()
  return {
    ready: found !== null,
    source: found === null ? null : found.source,
    version: found === null ? null : found.version,
    exe: found === null ? null : found.exe,
    expected: join(RUNTIME_DIR, 'electron.exe'),
    expectedVersion: ELECTRON_VERSION,
    dir: RUNTIME_DIR,
    state: found !== null ? 'ready' : runtimeInstall.state,
    message: found !== null ? '' : runtimeInstall.message,
  }
}

/**
 * 确保运行时就位：没有就从镜像下一份、解压到 {@link RUNTIME_DIR}。
 *
 * 下载库是 **动态导入** 的：`link:` 安装的开发副本不会装依赖，这时只报一条能照做的错，
 * 绝不把宿主搞崩。同一时刻只跑一个下载，重复调用拿同一个 Promise。
 * @returns 安装完成后的运行时快照。
 */
async function ensureElectron() {
  if (findElectron() !== null) return runtimeSnapshot()
  if (installing !== null) return installing

  runtimeInstall.state = 'downloading'
  runtimeInstall.message = ''
  console.warn('[dsh-side-window] electron missing, downloading v' + ELECTRON_VERSION + ' from ' + ELECTRON_MIRROR)

  installing = (async () => {
    try {
      let downloadArtifact
      let extract
      try {
        ;({ downloadArtifact } = await import('@electron/get'))
        extract = (await import('@electron-internal/extract-zip')).default
      } catch (cause) {
        throw new Error('缺少下载依赖（在插件目录执行 pnpm install 后重试）：' + messageOf(cause))
      }
      mkdirSync(RUNTIME_DIR, { recursive: true })
      const zip = await downloadArtifact({
        version: 'v' + ELECTRON_VERSION,
        artifactName: 'electron',
        mirrorOptions: { mirror: ELECTRON_MIRROR.replace(/\/+$/, '') + '/' },
        downloadOptions: { quiet: true },
      })
      await extract(zip, { dir: RUNTIME_DIR })
      if (!existsSync(join(RUNTIME_DIR, 'electron.exe'))) {
        throw new Error('解压完成但没找到 electron.exe：' + RUNTIME_DIR)
      }
      runtimeInstall.state = 'ready'
      runtimeInstall.message = ''
      console.warn('[dsh-side-window] electron ready at ' + RUNTIME_DIR)
      return runtimeSnapshot()
    } catch (cause) {
      runtimeInstall.state = 'error'
      runtimeInstall.message = messageOf(cause)
      console.warn('[dsh-side-window] electron install failed: ' + runtimeInstall.message)
      throw cause
    } finally {
      installing = null
    }
  })()
  return installing
}

/**
 * 触发一次开合：只更新时间戳，外壳按 mtime 判断。
 * @returns 标记文件路径。
 */
function touchFlag() {
  mkdirSync(FLAG_DIR, { recursive: true })
  const now = new Date()
  if (existsSync(FLAG_FILE)) {
    utimesSync(FLAG_FILE, now, now)
  } else {
    writeFileSync(FLAG_FILE, 'toggle', 'utf8')
  }
  return FLAG_FILE
}

/**
 * 取一个能直接登入的 DSH 地址。
 * @param ctx - 宿主上下文。
 * @returns 带 token 的根地址。
 */
function tokenizedUrl(ctx) {
  const origin = ctx.webServer.getOrigin()
  const base = origin.endsWith('/') ? origin : origin + '/'
  return ctx.connection.authenticatedUrl(base)
}

/**
 * 把当前带 token 的地址写进入口文件，外壳自己读它（端口变了也不用管）。
 * @param ctx - 宿主上下文。
 * @returns 入口文件路径。
 */
function writeShellUrl(ctx) {
  mkdirSync(FLAG_DIR, { recursive: true })
  const file = join(FLAG_DIR, 'shell.url')
  writeFileSync(file, tokenizedUrl(ctx), 'utf8')
  return file
}

/**
 * 读 shell.json。
 *
 * 去 BOM 是必须的：用 Windows PowerShell 的 `Set-Content -Encoding UTF8` 手改过这个文件会带 BOM，
 * 而 `JSON.parse` 遇到 BOM 直接抛，整份配置会退回默认值（表现就是「设置好像没生效」）。
 * @returns 解析后的对象；读不到或坏文件时返回空对象。
 */
function readShellConfig() {
  try {
    const text = readFileSync(join(FLAG_DIR, 'shell.json'), 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 是否允许宿主在启动时把外壳拉起来。
 *
 * 拉起 ≠ 显示：外壳启动后是收起的，不弹出来、不抢焦点，按呼出热键（默认 Ctrl+Shift+L）才滑出。
 * 默认开启，只有显式写了 `enabled: false` 才跳过。
 *
 * 这里**不再**按「shell.json 是否存在」猜老用户：外壳自己也会造这个文件，而它造的那份
 * 没有 enabled 字段，一猜就会把默认值翻转成开启（0.4.0 的实际 bug）。
 * @returns 是否在启动时拉起外壳进程。
 */
function autostartEnabled() {
  return readShellConfig().enabled !== false
}

/**
 * 「跟随主窗口切换对话」开关。
 * 每次都读盘：设置页改完立即生效，不用重启外壳。
 * @returns 开关是否打开。
 */
function followMainSession() {
  return readShellConfig().followMainSession !== false
}

/** 呼出热键的默认值：新建配置、或文件里的值不合法时用它兜底。 */
const DEFAULT_HOTKEY = 'Ctrl+Shift+L'

/**
 * 允许的修饰键。
 *
 * 只认 Ctrl / Alt / Shift。Win（Electron 里叫 `Super`）的组合绝大多数被系统占着，
 * 最著名的 Win+L 会直接把屏幕锁上 —— 让用户"顺手录一个"太危险，干脆不提供。
 * 值同时决定规范化后的书写形式。
 */
const HOTKEY_MODIFIERS = { ctrl: 'Ctrl', control: 'Ctrl', alt: 'Alt', shift: 'Shift' }
/** 规范化输出时的修饰键顺序：`shift+ctrl+l` 与 `Ctrl+Shift+L` 必须写成同一个值。 */
const HOTKEY_MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift']

/** 有专名的按键（Electron accelerator 的写法；左边是小写输入）。 */
const HOTKEY_NAMED_KEYS = {
  space: 'Space',
  tab: 'Tab',
  enter: 'Enter',
  return: 'Enter',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  escape: 'Escape',
  esc: 'Escape',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  capslock: 'Capslock',
  numlock: 'Numlock',
  scrolllock: 'Scrolllock',
  printscreen: 'PrintScreen',
}

/** Electron accelerator 认的标点键（客户端录制时按同一套产出）。`+` 除外：它是分隔符。 */
const HOTKEY_PUNCTUATION = new Set([',', '.', '/', ';', "'", '[', ']', '\\', '-', '=', '`'])

/**
 * 把一段按键文本规范成 Electron accelerator 里的按键名。
 * @returns 规范名；不认识时返回空串。
 */
function hotkeyKeyName(text) {
  const raw = text.trim()
  if (raw === '') return ''
  const lower = raw.toLowerCase()
  if (HOTKEY_NAMED_KEYS[lower] !== undefined) return HOTKEY_NAMED_KEYS[lower]
  if (/^[a-z]$/.test(lower)) return lower.toUpperCase()
  if (/^[0-9]$/.test(lower)) return lower
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) return lower.toUpperCase()
  if (/^num([0-9]|dec|add|sub|mult|div)$/.test(lower)) return lower
  if (HOTKEY_PUNCTUATION.has(raw)) return raw
  return ''
}

/**
 * 规范化呼出热键。
 *
 * 客户端录制时已经按同一套规则生成；这里是**宿主的最后一道闸**：`shell.json` 可以被手改，
 * 而一个非法 accelerator 会让外壳注册热键失败 —— 用户就再也按不出窗口了。
 * @returns `{ ok: true, value }` 或 `{ ok: false, message }`（message 直接给设置页看）。
 */
function normalizeHotkey(input) {
  if (typeof input !== 'string') return { ok: false, message: '快捷键必须是字符串' }
  const raw = input.trim()
  if (raw === '') return { ok: false, message: '快捷键不能为空' }
  const parts = raw.split('+')
  if (parts.length < 2) return { ok: false, message: '至少要有一个修饰键（Ctrl / Alt / Shift）加一个按键' }
  const modifiers = new Set()
  for (const part of parts.slice(0, -1)) {
    const canonical = HOTKEY_MODIFIERS[part.trim().toLowerCase()]
    if (canonical === undefined) {
      return { ok: false, message: '不支持的修饰键「' + part.trim() + '」：只支持 Ctrl / Alt / Shift' }
    }
    modifiers.add(canonical)
  }
  const keyText = parts[parts.length - 1].trim()
  const key = hotkeyKeyName(keyText)
  if (key === '') return { ok: false, message: '不支持的按键「' + keyText + '」' }
  const ordered = HOTKEY_MODIFIER_ORDER.filter((name) => modifiers.has(name))
  return { ok: true, value: ordered.join('+') + '+' + key }
}

/**
 * 取一个一定合法的热键：旧配置没有这个字段、或者被手改坏了，都退回默认值。
 * @returns 规范化后的 accelerator。
 */
function hotkeyOr(input) {
  const result = normalizeHotkey(input)
  return result.ok ? result.value : DEFAULT_HOTKEY
}

/**
 * 画布不透明度：合法范围 0.4–1（1 = 不透明），越界/非法一律夹回。
 * @returns 夹紧后的数字。
 */
function clampBgAlpha(input) {
  const value = Number(input)
  if (!Number.isFinite(value)) return 1
  return Math.max(0.4, Math.min(1, value))
}

/**
 * 读外壳写下的热键注册结果（`hotkey.json`）。
 *
 * 注册发生在**外壳进程**里（只有它能调 globalShortcut），宿主这边只是转发给设置页。
 * @returns 状态对象；外壳还没写过时返回 null。
 */
function readHotkeyStatus() {
  try {
    const text = readFileSync(join(FLAG_DIR, 'hotkey.json'), 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') return null
    return {
      requested: typeof parsed.requested === 'string' ? parsed.requested : '',
      active: typeof parsed.active === 'string' ? parsed.active : '',
      ok: parsed.ok === true,
      message: typeof parsed.message === 'string' ? parsed.message : '',
      at: Number(parsed.at) || 0,
    }
  } catch {
    return null
  }
}

/**
 * 记一笔「谁在开合侧栏」。
 *
 * 侧栏会自己弹回来时，唯一可能的来源就是有人反复打 /dsh-side-window/toggle；
 * 这行日志带上 UA / Referer / Origin，能直接指出是谁干的。
 * @param req - HTTP 请求。
 */
function logToggleCall(req) {
  const line =
    new Date().toISOString() +
    ' ' +
    req.method +
    ' ua="' +
    (req.headers['user-agent'] ?? '') +
    '" ref="' +
    (req.headers.referer ?? '') +
    '" origin="' +
    (req.headers.origin ?? '') +
    '" from=' +
    (req.socket?.remoteAddress ?? '') +
    '\n'
  try {
    mkdirSync(FLAG_DIR, { recursive: true })
    appendFileSync(join(FLAG_DIR, 'toggle.log'), line, 'utf8')
  } catch {
    /* 记不上也无所谓 */
  }
}

/**
 * 这个 pid 现在是不是我们的外壳。
 *
 * 只看 pid 会出事：pid 会被系统复用，桌宠也跑 `electron.exe`，光凭这两点不足以认定
 * 「这就是我上次拉起的窗口」，误杀一个无辜进程比多起一个窗口严重得多。命令行里带着
 * 我们这个包的 `shell` 目录才算数。
 * @param pid - 待验证的进程号。
 * @returns 命令行确实指向本包外壳时为 true。
 */
function isOurShell(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '").CommandLine',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 },
    )
    return out.includes(SHELL_DIR)
  } catch {
    return false
  }
}

/** 句柄还活着吗（没退出、也没被信号终止）。 */
function shellChildAlive() {
  return shellChild !== null && shellChild.exitCode === null && shellChild.signalCode === null
}

/**
 * 串行执行一次「停旧 → 起新」。
 *
 * 前一个任务失败也要继续排后面的（否则一次异常会把重启队列永久卡死）；
 * 队列只负责排队，结果原样交给调用方。
 * @param task - 真正干活的任务。
 * @returns 任务自身的 Promise。
 */
function enqueueRestart(task) {
  const run = restartChain.then(task, task)
  restartChain = run.then(
    () => {},
    () => {},
  )
  return run
}

/**
 * 关掉正在运行的侧栏外壳。
 *
 * 外壳只在启动时读一次 shell.json，所以改完设置必须重启它才生效。
 * 优先用手上的句柄直接杀（微秒级）；句柄不在了才回落到「pid 文件 + 命令行校验」的冷路径
 * ——那条路上要同步起 powershell 查命令行，绝不能出现在热路径上。
 * @returns 是否真的杀掉了进程。
 */
function stopShell() {
  let killed = false
  if (shellChildAlive()) {
    try {
      shellChild.kill()
      killed = true
    } catch {
      /* 杀不动（已经退出）：交给下面的 pid 文件兜底 */
    }
    // 句柄立刻丢掉：kill 之后进程还在退出，但这次停止是确定的，
    // 不能让下一次 startShell 把「正在死」的外壳当成 already-running 而跳过拉起。
    if (killed) shellChild = null
  }
  if (!killed) {
    try {
      const pid = Number(readFileSync(join(FLAG_DIR, 'shell.pid'), 'utf8').trim())
      if (isOurShell(pid)) {
        execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
        killed = true
      } else if (Number.isFinite(pid) && pid > 0) {
        console.warn('[dsh-side-window] stale shell.pid ' + pid + ', not our process; dropping it')
      }
    } catch {
      /* 进程早就没了，或者 pid 文件是旧的 */
    }
  }
  try {
    rmSync(join(FLAG_DIR, 'shell.pid'), { force: true })
  } catch {
    /* 删不掉也不影响下一次拉起 */
  }
  return killed
}

/**
 * 拉起自写外壳（已在跑就跳过）。
 *
 * 运行时没就位时**不阻塞宿主**：先把下载挂上，装完自己再拉一次。
 * @param retried - 下载完成后回来的第二次调用，避免下载失败时无限递归。
 * @returns 是否真的拉起了、以及没拉起的原因。
 */
function startShell(retried = false) {
  // 插件已经卸载：下载完成、启动重试都不能再续命
  if (disposed) return { launched: false, reason: 'disposed' }
  // 手上有活着的句柄：直接判「已在跑」，不用再去查 pid 文件与命令行
  if (shellChildAlive()) return { launched: false, reason: 'already-running' }
  // 句柄不在（上一个宿主留下的外壳）：pid 文件 + 命令行双重确认，桌宠也跑 electron.exe，pid 还会被复用
  const running = (() => {
    try {
      return isOurShell(Number(readFileSync(join(FLAG_DIR, 'shell.pid'), 'utf8').trim()))
    } catch {
      return false
    }
  })()
  if (running) return { launched: false, reason: 'already-running' }

  const found = findElectron()
  if (found === null) {
    if (!retried) {
      void ensureElectron()
        .then(() => {
          try {
            startShell(true)
          } catch (cause) {
            console.warn('[dsh-side-window] relaunch after install failed: ' + messageOf(cause))
          }
        })
        .catch(() => {
          /* ensureElectron 已经把原因记进 runtimeInstall 和日志，这里不重复喊 */
        })
    }
    return { launched: false, reason: 'runtime-missing', exe: join(RUNTIME_DIR, 'electron.exe') }
  }

  // 关键：宿主进程可能带 ELECTRON_RUN_AS_NODE=1，继承下去会让 electron.exe 进 Node 模式，
  // 直接报 "Cannot find module 'electron'" 并退出（外壳就永远起不来）。显式剔除。
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  // 不传 detached：外壳不需要活过宿主崩溃。非 detached 的 Windows 子进程会落进宿主进程的
  // job 对象（宿主一退内核顺手杀掉），这是 owner 轮询之外的一层兜底；POSIX 没有这层，靠轮询。
  const child = spawn(found.exe, [SHELL_DIR, '--url-file', '--state-dir=' + FLAG_DIR], {
    stdio: 'ignore',
    windowsHide: true,
    env,
  })
  shellChild = child
  child.once('error', (error) => {
    if (shellChild === child) shellChild = null
    console.warn('[dsh-side-window] shell spawn failed: ' + messageOf(error))
  })
  child.once('exit', () => {
    if (shellChild === child) shellChild = null
  })
  child.unref()
  return { launched: true, reason: 'spawned', exe: found.exe }
}

/**
 * 注册宿主路由，并在配置允许时拉起外壳。
 * @param ctx - 宿主上下文。
 */
export function apply(ctx) {
  // 只支持 Windows：taskkill、user32 前台锁、focus.ps1 都是 Windows 语义。
  // pnpm 会按 package.json 的 os 字段拒绝安装，这里再兜一层，装进来也不会乱跑。
  if (process.platform !== 'win32') {
    console.warn('[dsh-side-window] Windows only; staying idle on ' + process.platform)
    return
  }

  ensureStateDir()
  // 插件重载会在同一个宿主进程里重新 apply：状态必须是这一代全新的，
  // 否则上一次卸载留下的 disposed 会把新实例的启动路径全部挡住。
  disposed = false
  const gen = ++applyGeneration

  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }

  /**
   * 身份校验：必须是登录了这个 DSH 的页面/API 调用方。
   *
   * 这些路由能吐出带 token 的登录地址、能杀进程、能写盘 —— 不校验就等于把
   * 127.0.0.1 上的接口开放给任何本机网页。`connection.requestRejection` 做的是
   * Host/Origin 校验加登录 cookie 验证，和服务自己那套 /api 用的是同一个门。
   * @returns 已经回写了拒绝响应时返回 true。
   */
  const rejectUnauthorized = (req, res) => {
    let rejection
    try {
      rejection = ctx.connection.requestRejection(req)
    } catch (cause) {
      // 拿不准就不放行：宁可 503，也不开门
      send(res, 503, { ok: false, message: 'connection unavailable: ' + messageOf(cause) })
      return true
    }
    if (rejection === undefined) return false
    send(res, rejection, { ok: false, message: rejection === 401 ? 'unauthorized' : 'forbidden' })
    return true
  }

  /**
   * 只拦「带真实来源的网页」，不做身份校验。
   *
   * 留给 `/toggle` 这种本来就没有凭证的入口。判断依据是 `Origin` 头：
   * - 普通网页的 fetch/XHR 一定会带自己的真实 Origin（`https://...`），不在本机就直接拒；
   * - 原生进程（脚本、curl）不带 Origin；
   * - **Electron 里 `loadFile` 打开的页面（桌宠 helper 就是）是 `file://`，发的是 `Origin: null`**，
   *   而且 `sec-fetch-site` 也是 `cross-site` —— 所以不能拿这两个头一刀切，否则桌宠点「侧栏」会被静默拒掉。
   *
   * 残留风险：网页里 `sandbox` 过的 iframe 也会发 `Origin: null`，它能做的最多是把侧栏叫出来/收起来。
   * @returns 已经回写了拒绝响应时返回 true。
   */
  const rejectCrossSite = (req, res) => {
    const origin = req.headers.origin
    // 没有来源、或来源是 null（file:// / sandbox）：不是网页发起的，放行
    if (typeof origin !== 'string' || origin === '' || origin === 'null') return false
    let expected = ''
    try {
      expected = ctx.webServer.getOrigin()
    } catch {
      /* 端口还没 bind，交给后面的逻辑 */
    }
    if (expected !== '' && origin.replace(/\/+$/, '') !== expected.replace(/\/+$/, '')) {
      logToggleCall(req)
      send(res, 403, { ok: false, message: 'foreign origin refused' })
      return true
    }
    return false
  }

  // 开合信号：写标记文件，外壳按 mtime 变化开合。这是唯一不带身份校验的入口
  // （已知调用方是 dsh-pet 的 electron-helper，没有 cookie），所以只做跨站拦截 ——
  // 它能做的也只是「把侧栏叫出来」。
  const toggleHandler = (req, res) => {
    try {
      if (rejectCrossSite(req, res)) return
      logToggleCall(req)
      send(res, 200, { ok: true, flag: touchFlag() })
    } catch (error) {
      send(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) })
    }
  }
  // 只有一个路径：dsh-pet 那边的桌宠菜单已经跟着改到新路径（同一作者维护，不留旧别名）。
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: '/dsh-side-window/toggle', handler: toggleHandler }),
    'dsh-side-window: toggle route',
  )

  // 重启外壳：设置页「重启侧栏窗口」按钮用。杀旧进程 → 重写带 token 的地址 → 重新拉起。
  // 整个动作进串行队列：连点两次不会出现「第二次杀掉第一次刚拉起的外壳」或两个外壳并存。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-side-window/restart',
        handler: async (req, res) => {
          if (rejectUnauthorized(req, res)) return
          try {
            const result = await enqueueRestart(async () => {
              // 排队期间插件可能已经被卸载：到点先确认这一代还活着，别替一个死掉的实例起外壳
              if (disposed || gen !== applyGeneration) return { skipped: true }
              const killed = stopShell()
              // 给被杀的进程一点收尾时间，否则新进程可能抢不到同一个窗口位置
              await new Promise((resolve) => setTimeout(resolve, 400))
              if (disposed || gen !== applyGeneration) return { skipped: true }
              const file = writeShellUrl(ctx)
              const start = startShell()
              return { killed, file, start }
            })
            if (result.skipped) {
              send(res, 503, { ok: false, message: 'plugin disposed' })
              return
            }
            send(res, 200, {
              ok: true,
              killed: result.killed,
              launched: result.start.launched,
              reason: result.start.reason,
              file: result.file,
              runtime: runtimeSnapshot(),
            })
          } catch (error) {
            send(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) })
          }
        },
      }),
    'dsh-side-window: restart route',
  )

  // 主窗口 → 侧栏的对话同步：主窗口 POST 当前 sessionId，侧栏 GET 取走并自己切。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-side-window/active-session',
        handler: async (req, res) => {
          if (rejectUnauthorized(req, res)) return
          try {
            if (req.method === 'GET') {
              send(res, 200, {
                ok: true,
                sessionId: activeSession.sessionId,
                at: activeSession.at,
                follow: followMainSession(),
              })
              return
            }
            if (req.method !== 'POST') {
              send(res, 405, { ok: false, message: 'method not allowed' })
              return
            }
            const chunks = []
            for await (const chunk of req) chunks.push(chunk)
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
            const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
            if (sessionId === '') {
              send(res, 400, { ok: false, message: 'sessionId required' })
              return
            }
            if (sessionId !== activeSession.sessionId) {
              activeSession.sessionId = sessionId
              activeSession.at = Date.now()
            }
            send(res, 200, { ok: true, sessionId: activeSession.sessionId, at: activeSession.at })
          } catch (error) {
            send(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) })
          }
        },
      }),
    'dsh-side-window: active session route',
  )

  // 主窗口右键「在侧栏窗口打开」：把资源地址交给外壳，由侧栏页面自己执行 openResource。
  //
  // 为什么绕这一圈：两个窗口是不同 Electron 进程（还不同 profile），没有直连通道；
  // 窗口开合本来就走「宿主写标记文件 → 外壳 120ms 看 mtime」，这里复用同一套，
  // 顺带把地址塞进文件，外壳读到就一边滑出窗口、一边把地址推给页面 —— 不新增任何轮询。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-side-window/open-resource',
        handler: async (req, res) => {
          if (rejectUnauthorized(req, res)) return
          try {
            if (req.method !== 'POST') {
              send(res, 405, { ok: false, message: 'method not allowed' })
              return
            }
            const chunks = []
            for await (const chunk of req) chunks.push(chunk)
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
            // 两种东西走同一条通道：文件资源地址，或链接的 href（原样）。
            // 链接**不判断内容** —— DSH 已经把本地文件链接归到 file 目标了，剩下给 url 的就是它
            // 认定要当链接打开的东西；我们只搬字符串，打开方式由侧边窗口那边的 DSH 决定。
            const address = typeof body.address === 'string' ? body.address.trim() : ''
            const url = typeof body.url === 'string' ? body.url.trim() : ''
            let target
            if (address !== '') {
              if (!address.startsWith('dsh-resource://file/') || address.length > 8192) {
                send(res, 400, { ok: false, message: 'file resource address required' })
                return
              }
              target = { address }
            } else if (url !== '') {
              // 只做卫生检查：太长、带控制字符的不收
              if (url.length > 8192 || /[\u0000-\u001f\u007f]/.test(url)) {
                send(res, 400, { ok: false, message: 'invalid url' })
                return
              }
              target = { url }
            } else {
              send(res, 400, { ok: false, message: 'address or url required' })
              return
            }
            // 只管把请求放进去，不判断外壳在不在、也不拉起它：
            // 外壳活着就会读到并打开；没活着就当这次点击没发生（不报错、不启动）。
            mkdirSync(FLAG_DIR, { recursive: true })
            const entry = {
              seq: ++openSeq,
              ...target,
              sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
              ...(Number.isInteger(body.line) ? { line: body.line } : {}),
              at: Date.now(),
            }
            writeFileSync(OPEN_FILE, JSON.stringify(entry), 'utf8')
            console.warn('[dsh-side-window] open-resource #' + entry.seq + ' -> ' + (target.address ?? target.url).slice(0, 96))
            send(res, 200, { ok: true, seq: entry.seq })
          } catch (error) {
            send(res, 500, { ok: false, message: messageOf(error) })
          }
        },
      }),
    'dsh-side-window: open resource route',
  )

  // 设置页读写：GET 取 shell.json，POST 合并并写回。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-side-window/config',
        handler: async (req, res) => {
          if (rejectUnauthorized(req, res)) return
          const cfgFile = join(FLAG_DIR, 'shell.json')
          // `enabled` = 「DSH 启动时把外壳拉起来」：拉起来是收起的，屏幕上看不到、不抢焦点。
          // 默认开启；只有显式关掉才不起进程。0.5.8 起不再暴露到设置页。
          // `autoShow` = 启动时是否直接滑出来：默认关，保持后台待命，按收拉快捷键才出来。
          const defaults = {
            enabled: true,
            autoShow: false,
            width: 460,
            autoHideOnBlur: true,
            // 跟随对话默认开启（0.5.8 起）：主窗口换对话时侧栏跟着换，反方向不影响主窗口。
            followMainSession: true,
            alwaysOnTop: false,
            // 呼出热键：默认 Ctrl+Shift+L，设置页可改。写 shell.json，外壳 500ms 轮询热切换。
            hotkey: DEFAULT_HOTKEY,
            // 画布不透明度（1 = 不透明）：只作用于侧栏窗口，客户端半侧把 --dsw-alias-bg-base
            // 换成 rgba，让外壳窗口透出桌面。其余 token 不动（文字/面板保持实心）。
            bgAlpha: 1,
            // 强制隐藏第三方背景层（默认关）：按结构识别 body 上铺满窗口、负 z-index 的层，
            // 它们是外观/壁纸插件挂的，会盖住桌面。开了会连壁纸一起藏掉。
            forceTransparentLayers: false,
          }
          try {
            mkdirSync(FLAG_DIR, { recursive: true })
            if (req.method === 'GET') {
              const stored = readShellConfig()
              const config = { ...defaults, ...stored }
              // 文件可能是手工编辑的：非法值不往外吐，否则设置页会显示一个"录不出来"的组合
              const normalized = hotkeyOr(config.hotkey)
              config.bgAlpha = clampBgAlpha(config.bgAlpha)
              config.forceTransparentLayers = config.forceTransparentLayers === true
              config.autoShow = config.autoShow === true
              if (normalized !== config.hotkey) {
                // 顺手写回文件：外壳是照着文件注册的，不写回就会出现「页面显示默认值、
                // 外壳仍按坏值注册并失败」这种哑巴状态（改完文件外壳 500ms 内自己跟上）
                config.hotkey = normalized
                try {
                  writeFileSync(cfgFile, JSON.stringify({ ...defaults, ...stored, hotkey: normalized }, null, 2), 'utf8')
                } catch (cause) {
                  console.warn('[dsh-side-window] hotkey sanitize write failed: ' + messageOf(cause))
                }
              }
              send(res, 200, { ok: true, config })
              return
            }
            if (req.method !== 'POST') {
              send(res, 405, { ok: false, message: 'method not allowed' })
              return
            }
            const chunks = []
            for await (const chunk of req) chunks.push(chunk)
            const patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
            // 单个字段非法就整单拒掉（400），别把一份半合法的配置写进盘里
            if (patch.hotkey !== undefined) {
              const check = normalizeHotkey(patch.hotkey)
              if (!check.ok) {
                send(res, 400, { ok: false, message: check.message })
                return
              }
              patch.hotkey = check.value
            }
            if (patch.bgAlpha !== undefined) {
              if (!Number.isFinite(Number(patch.bgAlpha))) {
                send(res, 400, { ok: false, message: 'bgAlpha 必须是数字' })
                return
              }
              patch.bgAlpha = clampBgAlpha(patch.bgAlpha)
            }
            if (patch.forceTransparentLayers !== undefined) {
              patch.forceTransparentLayers = patch.forceTransparentLayers === true
            }
            const next = { ...defaults, ...readShellConfig(), ...patch }
            next.hotkey = hotkeyOr(next.hotkey)
            // 写回时不带 BOM（BOM 会让别处的 JSON.parse 直接失败）
            writeFileSync(cfgFile, JSON.stringify(next, null, 2), 'utf8')
            send(res, 200, { ok: true, config: next })
          } catch (error) {
            send(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) })
          }
        },
      }),
    'dsh-side-window: config route',
  )

  // 录制快捷键时让外壳临时卸掉全局热键。
  //
  // 不卸会两头堵：globalShortcut 注册着的组合被操作系统截走，设置页收不到 keydown（录不到），
  // 而且按下去会把侧栏窗口叫出来抢走焦点（录制态假死）。这里只写一个状态文件，
  // 外壳 120ms 轮询自己卸/装，设置有 2 分钟的兜底，页面崩了也不会把热键永久停掉。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-side-window/hotkey-pause',
        handler: async (req, res) => {
          if (rejectUnauthorized(req, res)) return
          try {
            if (req.method !== 'POST') {
              send(res, 405, { ok: false, message: 'method not allowed' })
              return
            }
            const chunks = []
            for await (const chunk of req) chunks.push(chunk)
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
            const paused = body.paused === true
            const file = join(FLAG_DIR, 'hotkey.pause')
            mkdirSync(FLAG_DIR, { recursive: true })
            if (paused) writeFileSync(file, JSON.stringify({ paused: true, at: Date.now() }), 'utf8')
            else rmSync(file, { force: true })
            send(res, 200, { ok: true, paused })
          } catch (error) {
            send(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) })
          }
        },
      }),
    'dsh-side-window: hotkey pause route',
  )

  // 运行时状态：外壳要一个独立的 Electron。设置页拿它显示「就绪 / 下载中 / 失败」，
  // 也是这个插件唯一需要联网的一步。顺手带上外壳写下的热键注册结果 ——
  // 设置页本来就在轮询这条路由，不用为「快捷键被占用」再开一条。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-side-window/runtime',
        handler: (req, res) => {
          if (rejectUnauthorized(req, res)) return
          try {
            send(res, 200, { ok: true, runtime: runtimeSnapshot(), hotkey: readHotkeyStatus() })
          } catch (error) {
            send(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) })
          }
        },
      }),
    'dsh-side-window: runtime route',
  )

  // 手动安装/重试：POST 立即返回，下载在后台跑，设置页轮询上面的状态。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/dsh-side-window/runtime/install',
        handler: (req, res) => {
          if (rejectUnauthorized(req, res)) return
          try {
            if (req.method !== 'POST') {
              send(res, 405, { ok: false, message: 'method not allowed' })
              return
            }
            if (findElectron() === null) {
              void ensureElectron()
                .then(() => {
                  try {
                    // 装完直接把外壳拉起来，用户点一次就完事
                    if (autostartEnabled() && startShell(true).launched) {
                      console.warn('[dsh-side-window] shell started after install')
                    }
                  } catch (cause) {
                    console.warn('[dsh-side-window] start after install failed: ' + messageOf(cause))
                  }
                })
                .catch(() => {
                  /* 原因已经记在 runtimeInstall，设置页会显示 */
                })
            }
            send(res, 202, { ok: true, runtime: runtimeSnapshot() })
          } catch (error) {
            send(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) })
          }
        },
      }),
    'dsh-side-window: runtime install route',
  )

  // 插件被禁用 / 卸载 / 重载时，把外壳一起关掉。
  //
  // 不关会留下一个「没人管」的外壳：宿主还活着，外壳自己的 owner 轮询不会触发；页面继续连着
  // 旧端口和旧 token，而重新启用时 startShell 又会因 shell.pid 还活着跳过拉起 —— 侧栏连不上。
  // 正常 DSH 退出仍由外壳的 owner 轮询兜底（它比这里的 dispose 更早感知，也更可靠）。
  ctx.effect(
    () => () => {
      // 重载是「先 dispose 旧实例，再 apply 新实例」：旧实例不能把新一代拉起的外壳杀掉
      if (gen !== applyGeneration) return
      disposed = true
      const killed = stopShell()
      console.warn('[dsh-side-window] plugin disposed; shell ' + (killed ? 'stopped' : 'was not running'))
    },
    'dsh-side-window: dispose shell',
  )

  // 启动即拉起。apply 阶段端口常常还没 bind（getOrigin 会抛），所以按 500ms 重试，
  // 成功一次就停；30 次都失败只告警，不影响 DSH 本身。
  // 运行时缺失不算失败：ensureElectron 会在后台下载，装完自己再拉一次。
  // `DSH_SIDE_WINDOW_NO_AUTOSTART=1` 用于手动调试：宿主只起路由，不弹窗口。
  if (process.env.DSH_SIDE_WINDOW_NO_AUTOSTART === '1') return
  let attempts = 0
  const boot = () => {
    // 300ms 的延时里插件可能已经被卸载：卸载后不再续命
    if (disposed || gen !== applyGeneration) return
    attempts += 1
    try {
      // 默认在后台准备：外壳起来后是收起的，屏幕上不会出现任何东西。
      if (!autostartEnabled()) {
        console.warn('[dsh-side-window] autostart disabled; not launching the shell')
        return
      }
      writeShellUrl(ctx)
      const start = startShell()
      if (start.launched) {
        console.warn('[dsh-side-window] autostart ok, attempt ' + attempts + ' via ' + start.exe)
      } else if (start.reason === 'runtime-missing') {
        console.warn('[dsh-side-window] autostart: electron missing, downloading; shell starts when ready')
      } else {
        console.warn('[dsh-side-window] autostart skipped: ' + start.reason)
      }
    } catch (error) {
      if (attempts >= 30) {
        console.warn('[dsh-side-window] autostart gave up: ' + messageOf(error))
        return
      }
      setTimeout(boot, 500)
    }
  }
  setTimeout(boot, 300)
}
