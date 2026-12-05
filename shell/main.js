/**
 * dsh-shell —— 自写的极简 DSH 外壳（无边框 / 贴右 / 抽屉 / 热键 / 失焦收起）。
 *
 * 启动参数：--url-file[=路径] | --url=<地址> | --width=<像素> | --owner-pid=<宿主 pid>
 *           --state-dir=<目录>
 * 状态目录：宿主通过 `--state-dir=` 指定（`$DSH_HOME\side-window\state`）；
 *   单独手跑时退回同一个位置（`$DSH_HOME\side-window\state`，DSH_HOME 缺省 `~/.dsh`）。
 *   目录里是 shell.json / shell.url / shell.pid / shell.log / toggle.flag / hotkey.json。
 *   { "enabled": true, "width": 460, "autoHideOnBlur": true,
 *     "alwaysOnTop": false, "hotkey": "Ctrl+Shift+L" }
 *   hotkey.json 是**只读状态**（外壳写给人/设置页看），不是配置。
 *
 * 关于启动：进程起来后窗口**处于收起状态**（建在屏幕外、show:false），屏幕上不出现任何东西、
 * 不抢焦点；按呼出热键（默认 Ctrl+Shift+L）、设置页或桌宠菜单才滑出。配置只读不写，缺字段用内置默认值。
 * 关于置顶：默认**不**置顶。侧栏显示时会拿到焦点，普通窗口在获得焦点时本来就在最前，
 * 所以「绝大部分时候在最上面」成立，同时不会压住别的应用的置顶窗口；需要永远盖住
 * 其它窗口时，用设置页的「窗口置顶」开关（保存后立即生效，见 watchLiveSettings）。
 *
 * 关于生命周期：外壳盯住宿主进程（--owner-pid，没传时用 process.ppid）。DSH 退出后
 * 外壳最多 1 秒自己退出，不会留下一个连不上旧端口的死窗口；下次 DSH 启动由宿主重新拉起。
 */
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawn, execFileSync } = require('node:child_process')
const { app, BrowserWindow, screen, globalShortcut, ipcMain } = require('electron')

const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const dir =
  argValue('state-dir') ||
  path.join(dshHome, 'side-window', 'state')
const logFile = path.join(dir, 'shell.log')
const flagFile = path.join(dir, 'toggle.flag')
const openFile = path.join(dir, 'open.json')
const urlFile = path.join(dir, 'shell.url')
const cfgFile = path.join(dir, 'shell.json')
const hotkeyFile = path.join(dir, 'hotkey.json')
const pauseFile = path.join(dir, 'hotkey.pause')
/** 呼出热键的兜底值：shell.json 缺失或没写 hotkey 时用；正常以宿主写入的为准。 */
const DEFAULT_HOTKEY = 'Ctrl+Shift+L'
/** 暂停最长多久：设置页崩了/被关掉没来得及恢复时，外壳自己把热键装回去。 */
const HOTKEY_PAUSE_LIMIT_MS = 120000

function log(message) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(logFile, new Date().toISOString() + ' ' + message + '\n', 'utf8')
  } catch {
    /* 日志失败不影响主流程 */
  }
}

function readConfig() {
  const fallback = {
    width: 460,
    autoHideOnBlur: true,
    followMainSession: true,
    alwaysOnTop: false,
    autoShow: false,
    hotkey: DEFAULT_HOTKEY,
  }
  try {
    // 只读不写：文件缺失就用内存里的 fallback。
    // 以前这里会把 fallback 落盘，等于替宿主造了一份「没有 enabled」的壳配置，
    // 宿主再按「文件存在」判老用户，默认值就被悄悄翻转了。
    fs.mkdirSync(dir, { recursive: true })
    // 去 BOM：用记事本 / PowerShell 手改过的文件会带 BOM，JSON.parse 会直接抛
    const text = fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, '')
    return { ...fallback, ...JSON.parse(text) }
  } catch {
    return fallback
  }
}

function argValue(name) {
  const prefix = '--' + name + '='
  const hit = process.argv.find((a) => a.startsWith(prefix))
  return hit === undefined ? undefined : hit.slice(prefix.length)
}

function resolveUrl() {
  const direct = argValue('url')
  if (direct) return direct
  const file = argValue('url-file') || urlFile
  for (let i = 0; i < 40; i++) {
    try {
      const value = fs.readFileSync(file, 'utf8').trim()
      if (value.startsWith('http')) return value
    } catch {
      /* 文件还没写出来，稍后再读 */
    }
    const until = Date.now() + 200
    while (Date.now() < until) {
      /* 启动阶段同步等待，逻辑更简单 */
    }
  }
  return ''
}

const config = readConfig()
const width = Number(argValue('width')) || config.width
/**
 * 要盯着的宿主进程 pid。
 *
 * 显式参数优先；没传时用 process.ppid —— 外壳是宿主 spawn 出来的，父进程就是 DSH 宿主本身
 * （Windows 上父进程退出后 ppid 不会被改写成别人，所以这个值一直指向当初拉起我们的进程）。
 * 因此这一步不需要宿主配合，重启外壳即可生效。
 */
const ownerPid = Number(argValue('owner-pid')) || process.ppid
/**
 * 当前是否置顶。
 *
 * 默认 false：不抢 topmost 层，靠「显示时拿到焦点」自然排在普通窗口前面，
 * 别的应用的置顶窗口（悬浮视频、桌宠之类）仍然可以盖住它。
 */
let topMost = config.alwaysOnTop === true
let win = null
/**
 * 用户点了「固定」：不自动收起 + 置顶。
 *
 * 只在内存里，外壳重启（含「保存并重启」）或 DSH 重启后失效 —— 这是刻意的：
 * 固定是「我现在要它钉住」，不是长期偏好；长期偏好是设置页那两个开关。
 */
let pinned = false
/**
 * 工具条展开期间的软固定：窗口不因失焦收起，但**不动**置顶。
 *
 * 没有它的话，点开工具条后手一离开窗口，窗口就滑走了，工具条跟着没。
 */
let holdOpen = false
/** 目标状态：true = 应收起。动画开始时就置位，别等动画结束（否则动画期间的 blur 会被当成「还没收起」而丢掉）。 */
let hidden = false
/** 正在做进出动画。 */
let busy = false
/** 动画期间收到的收起请求：动画结束后补做，不然窗口会卡在「显示但失焦」。 */
let pendingHide = null
/**
 * 宿主转来的「在侧栏窗口打开」请求：页面还没装好监听时先存着，页面 ready 后自己来取。
 * 只放内存，不落盘 —— 请求是一次性的，外壳重启就没了（宿主那边也不会重放）。
 */
let pendingOpen = null
/** 常驻的 focus.ps1 子进程（读 stdin，收到 force <pid> 就切前台，收到 fg 就报前台）。 */
let focusHelper = null
let helperRestarts = 0
/** 助手 stdout 的行缓冲。 */
let helperOut = ''
/** 已经确认过「系统前台是本窗口」——只有确认过才敢按前台变化来收起。 */
let foregroundArmed = false
/** 武装后连续几次发现前台不是我们。 */
let foregroundMisses = 0
/** 本次显示已经强制切前台几次。 */
let forceAttempts = 0
/** 上一次看到的前台 pid，用来只在变化时记一行日志。 */
let lastForegroundPid = -1
/** 确认拿到前台的时刻：刚拿到的 800ms 内被别人抢走算拉锯，补抢而不是收起。 */
let armedAt = 0
/** 正在退出：别再拉起助手。 */
let quitting = false
let lastFlag = 0
/** shell.json 里要求的呼出热键（可能还没注册上）与当前**确实注册成功**的热键。 */
let hotkeyRequested = ''
let hotkeyActive = ''
/** shell.json 上次处理过的 mtime：变了才重跑即时生效的设置。 */
let lastCfgMtime = 0
/** 设置页正在录制快捷键：热键临时卸掉，恢复时要装回去的那个组合放 pausedHotkey。 */
let hotkeyPaused = false
let pausedHotkey = ''

function workArea() {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
}

function ease(t) {
  return 1 - Math.pow(1 - t, 3)
}

async function slideTo(targetX) {
  if (!win || win.isDestroyed()) return
  const area = workArea()
  const from = win.getBounds().x
  for (let i = 1; i <= 14; i++) {
    if (!win || win.isDestroyed()) return
    const x = Math.round(from + (targetX - from) * ease(i / 14))
    win.setBounds({ x, y: area.y, width, height: area.height })
    await new Promise((r) => setTimeout(r, 12))
  }
}

async function hideWindow(reason) {
  if (!win || win.isDestroyed() || hidden) return
  if (busy) {
    pendingHide = reason
    return
  }
  // 收起时一定松开软固定：否则下次呼出来会「再也不自动收起」（页面那边也会自己收工具条）
  holdOpen = false
  hidden = true
  busy = true
  try {
    const area = workArea()
    await slideTo(area.x + area.width)
    if (!win || win.isDestroyed()) return
    win.hide()
    log('hidden (' + reason + ')')
  } finally {
    busy = false
  }
}

async function showWindow(reason) {
  if (!win || win.isDestroyed() || !hidden || busy) return
  hidden = false
  pendingHide = null
  foregroundArmed = false
  foregroundMisses = 0
  forceAttempts = 0
  lastForegroundPid = -1
  armedAt = 0
  busy = true
  try {
    const area = workArea()
    win.show()
    win.setBounds({ x: area.x + area.width, y: area.y, width, height: area.height })
    await slideTo(area.x + area.width - width)
    log('shown (' + reason + ')')
  } finally {
    busy = false
  }
  if (!win || win.isDestroyed()) return
  // 滑动这几百毫秒里用户已经点到别处了：直接收起，别把窗口晾在屏幕上。
  if (pendingHide !== null) {
    const why = pendingHide
    pendingHide = null
    void hideWindow(why)
    return
  }
  ensureFocus()
}

/**
 * 清掉上一次留下的助手进程。
 *
 * 外壳被 taskkill 强杀时，助手偶尔来不及收到 stdin EOF 就活成了孤儿；
 * 每次重启留一个 powershell 不划算，所以启动时按「命令行里带 focus.ps1 且父进程不是自己」扫一遍。
 */
function killStaleHelper() {
  const script = path.join(__dirname, 'focus.ps1')
  // 只认这个脚本的完整路径：命令行里只是提过 focus.ps1 的进程（例如排查用的 pwsh）不能被误杀。
  const sweep = [
    'Get-CimInstance Win32_Process -Filter "Name=\'powershell.exe\'"',
    "| Where-Object { $_.CommandLine -like '*" + script + "*' -and $_.ParentProcessId -ne " + process.pid + ' }',
    '| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
  ].join(' ')
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', sweep], {
      stdio: 'ignore',
      windowsHide: true,
    })
  } catch (error) {
    log('stale helper sweep failed: ' + (error && error.message))
  }
}

/**
 * 拉起常驻的前台助手（focus.ps1）：它读 stdin，收到 `force <pid>` 就调 SwitchToThisWindow。
 *
 * Windows 的前台锁会静默拒绝后台进程的 SetForegroundWindow，而 `autoHideOnBlur` 只有 blur
 * 一个触发点 —— 窗口没真正成为系统前台，用户点别处就不会产生 blur，于是「点别处收不起来」。
 * 热键触发时进程有前台权限所以正常，路由/flag 触发就不一定，这就是问题时好时坏的原因。
 */
function startFocusHelper() {
  const script = path.join(__dirname, 'focus.ps1')
  if (!fs.existsSync(script)) {
    log('focus helper missing: ' + script)
    return
  }
  focusHelper = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script],
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
  )
  focusHelper.stdout.setEncoding('utf8')
  focusHelper.stdout.on('data', (chunk) => {
    helperOut += chunk
    let cut = helperOut.indexOf('\n')
    while (cut >= 0) {
      const line = helperOut.slice(0, cut).trim()
      helperOut = helperOut.slice(cut + 1)
      if (line !== '') onHelperLine(line)
      cut = helperOut.indexOf('\n')
    }
  })
  focusHelper.on('error', (error) => {
    log('focus helper error: ' + (error && error.message))
    focusHelper = null
  })
  focusHelper.on('exit', (code) => {
    log('focus helper exit ' + code)
    focusHelper = null
    // 助手意外退出就补一次；失败太多次就别再折腾，退回「只靠 blur」的行为。
    if (!quitting && helperRestarts < 3) {
      helperRestarts += 1
      setTimeout(startFocusHelper, 1000)
    }
  })
}

/** 让 focus.ps1 把本进程的窗口切到系统前台（期望一行回执，写进日志）。 */
function forceForeground() {
  if (focusHelper === null || focusHelper.killed) return
  try {
    focusHelper.stdin.write('force ' + process.pid + '\n')
  } catch (error) {
    log('force foreground failed: ' + (error && error.message))
  }
}

/**
 * 显示后把焦点落实：先走 Electron 的 focus()，再交给 focus.ps1 强制切前台。
 * 不做「focus() 失败就最小化再还原」那套 —— 那样会闪一下，而且 SetForegroundWindow 照样被拒。
 */
function ensureFocus() {
  if (!win || win.isDestroyed() || hidden) return
  win.focus()
  if (!shouldAutoHide()) return
  forceForeground()
}

/**
 * 前台监听：每 250ms 问一次 focus.ps1「现在前台是谁」。
 *
 * 这是 autoHideOnBlur 的主力。Electron 的 blur 事件在这种场景下不可靠
 * （实测同一份代码，有时候 0.7 秒就 blur，有时候 72 秒都没有），
 * 所以不猜事件，直接看系统前台的 pid：
 *   1. 先确认过「前台是我们」才武装；
 *   2. 武装后连续两次不是我们 → 收起。
 * 没武装之前反复强制切前台（最多 12 次 ≈ 3 秒），避免显示出来却没有焦点。
 */
function probeForeground() {
  if (focusHelper === null || focusHelper.killed) return
  try {
    focusHelper.stdin.write('fg\n')
  } catch {
    /* 助手刚死，下一拍会重连 */
  }
}

function onForeground(pid) {
  if (!win || win.isDestroyed() || hidden || busy) return
  // 固定 / 工具条展开期间不看前台：看也不收，省得白记日志
  if (!shouldAutoHide()) return
  if (pid !== lastForegroundPid) {
    lastForegroundPid = pid
    log('foreground -> ' + pid + (pid === process.pid ? ' (us)' : ''))
  }
  if (pid === process.pid) {
    if (!foregroundArmed) {
      foregroundArmed = true
      armedAt = Date.now()
      log('foreground armed after ' + forceAttempts + ' force attempt(s)')
    }
    foregroundMisses = 0
    return
  }
  if (!foregroundArmed) {
    // 还没拿到前台：每一拍都补一脚，别等；超过 30 次（约 7 秒）就认输并记日志。
    if (forceAttempts < 30) {
      forceAttempts += 1
      forceForeground()
    } else if (forceAttempts === 30) {
      forceAttempts += 1
      log('foreground never armed')
    }
    return
  }
  // 刚抢到就被别人抢走：当成焦点拉锯，补一脚而不是收起（否则窗口会闪一下就没）。
  if (Date.now() - armedAt < 800) {
    forceForeground()
    return
  }
  foregroundMisses += 1
  if (foregroundMisses >= 2) {
    foregroundMisses = 0
    foregroundArmed = false
    void hideWindow('focus-left')
  }
}

function onHelperLine(line) {
  if (line.startsWith('fg ')) {
    const parts = line.slice(3).split(' ')
    const pid = Number(parts[1])
    onForeground(Number.isFinite(pid) ? pid : -1)
    return
  }
  log('focus helper: ' + line)
}

function startForegroundWatch() {
  setInterval(() => {
    if (!win || win.isDestroyed() || hidden || busy) return
    if (!shouldAutoHide()) return
    probeForeground()
  }, 250)
}

/**
 * 宿主存活：DSH 退出后外壳自己退出。
 *
 * 为什么必须这样做：DSH 每次启动都换端口和 token，外壳只会在启动时读一次 shell.url。
 * 旧外壳如果活到下一次启动，页面就永远连的是死地址；而宿主启动时看到 shell.pid 还活着
 * 又会跳过拉起，于是「侧栏连不上」。
 *
 * 判定只认 ESRCH（进程确实不存在）：EPERM 等一律当存活，宁可多留一秒也不误退。
 * 宿主退出后最多 1 秒收敛；退出时窗口直接关掉，不做滑出动画（DSH 都没了，动画没有意义）。
 */
function startOwnerWatch() {
  if (!(ownerPid > 0)) {
    log('owner watch skipped (ownerPid=' + ownerPid + ')')
    return
  }
  log('owner watch pid=' + ownerPid)
  setInterval(() => {
    try {
      process.kill(ownerPid, 0)
    } catch (error) {
      if (error && error.code === 'ESRCH') {
        log('owner gone (pid ' + ownerPid + ') -> quit')
        app.quit()
      }
    }
  }, 1000).unref?.()
}

async function toggle(reason) {
  if (!win || win.isDestroyed()) return
  if (hidden) {
    await showWindow(reason)
    return
  }
  // 不置顶时窗口可能被别的窗口整个盖住：热键先把窗口提到前面（再按一次才收起），
  // 否则「按呼出热键把它拉回来」会变成「先把它藏起来」，看起来像失灵。
  if (!topMost && !win.isFocused()) {
    ensureFocus()
    log('raised (hotkey, not topmost)')
    return
  }
  await hideWindow(reason)
}

/** 应用置顶状态：true 用 floating 层，false 回到普通层。 */
function applyAlwaysOnTop(on) {
  if (!win || win.isDestroyed()) return
  if (on) win.setAlwaysOnTop(true, 'floating')
  else win.setAlwaysOnTop(false)
}

/**
 * 有效置顶 = 固定 或 设置里的置顶。
 *
 * 置顶只能是派生值：设置页每 500ms 把文件里的 alwaysOnTop 同步过来，
 * 要是直接赋给 topMost，固定就会被一次设置轮询悄悄拉掉。
 */
function effectiveTop() {
  return pinned || config.alwaysOnTop === true
}

/** 把有效置顶同步到窗口和 topMost（别处不要直接写 topMost）。 */
function syncTop() {
  topMost = effectiveTop()
  applyAlwaysOnTop(topMost)
}

/** 该不该因为失焦而收起：设置里关了、用户固定了、工具条还开着，三种情况都不收。 */
function shouldAutoHide() {
  return config.autoHideOnBlur !== false && !pinned && !holdOpen
}

/** 注册一个全局热键；非法写法或被别的程序占用时 Electron 返回 false（也可能直接抛）。 */
function registerHotkey(accelerator) {
  try {
    return (
      globalShortcut.register(accelerator, () => {
        void toggle('hotkey')
      }) === true
    )
  } catch (error) {
    log('hotkey register threw: ' + (error && error.message))
    return false
  }
}

/**
 * 把热键注册结果写成 hotkey.json，供设置页显示「已生效 / 注册失败」。
 *
 * 外壳**不写** shell.json（那是宿主的配置），只写这份自己的状态，所以宿主/设置页怎么读都不会
 * 反向改配置。失败信息很重要：被别的程序占用的组合按下去毫无反应，不说清楚就像功能坏了。
 */
function writeHotkeyStatus(requested, active, ok, message) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      hotkeyFile,
      JSON.stringify({ requested, active, ok, message, at: Date.now() }, null, 2),
      'utf8',
    )
  } catch (error) {
    log('hotkey status write failed: ' + (error && error.message))
  }
}

/**
 * 切换呼出热键：先卸旧的，再注册新的。
 *
 * 新组合注册失败（写法非法 / 被其它程序占用）时必须兜底：先装回上一个能用的，再退到默认值。
 * 启动时（previous 为空）尤其重要 —— 文件里存着一个被占用的组合，不能因此一条热键都没有。
 * @returns 是否注册成功。
 */
function applyHotkey(target) {
  const next = typeof target === 'string' && target.trim() !== '' ? target.trim() : DEFAULT_HOTKEY
  // 录制期间暂停：只记下要求，等恢复时再注册（否则刚卸掉又被这里装回去）
  if (hotkeyPaused) {
    hotkeyRequested = next
    return true
  }
  if (next === hotkeyActive) return true
  const previous = hotkeyActive
  if (previous !== '') {
    try {
      globalShortcut.unregister(previous)
    } catch {
      /* 已经不在注册表里了 */
    }
    hotkeyActive = ''
  }
  if (registerHotkey(next)) {
    hotkeyActive = next
    log('hotkey ' + next + ' -> registered')
    writeHotkeyStatus(next, next, true, '')
    return true
  }
  const fallbacks = []
  if (previous !== '' && previous !== next) fallbacks.push(previous)
  if (DEFAULT_HOTKEY !== next && DEFAULT_HOTKEY !== previous) fallbacks.push(DEFAULT_HOTKEY)
  log('hotkey ' + next + ' -> failed' + (fallbacks.length === 0 ? ', no fallback available' : ''))
  for (const candidate of fallbacks) {
    if (!registerHotkey(candidate)) continue
    hotkeyActive = candidate
    log('hotkey fell back to ' + candidate)
    writeHotkeyStatus(next, candidate, false, '该组合可能被其它程序占用，仍在使用 ' + candidate)
    return false
  }
  writeHotkeyStatus(next, '', false, '该组合可能被其它程序占用，现在没有可用的呼出快捷键')
  return false
}

/**
 * 录制期间临时卸掉全局热键（`hotkey.pause` 由宿主按设置页的请求写入）。
 *
 * 为什么必须卸：`globalShortcut` 注册着的组合会被操作系统截走，页面收不到 keydown，
 * 用户照着字段里那个值按一遍既录不到、还会把侧栏窗口叫出来抢走焦点。卸掉之后录制就和
 * 普通输入框一样。恢复时装回 `hotkeyRequested`（录制期间改过值就以新值为准）。
 *
 * 兜底：设置页崩了/被关掉没来得及恢复时，`hotkey.pause` 里的时间戳超过 2 分钟就不再理会，
 * 免得一条热键被永久停掉。
 */
function pollHotkeyPause() {
  let paused = false
  try {
    const parsed = JSON.parse(fs.readFileSync(pauseFile, 'utf8').replace(/^\uFEFF/, ''))
    const at = Number(parsed.at) || 0
    paused = parsed.paused === true && Date.now() - at < HOTKEY_PAUSE_LIMIT_MS
  } catch {
    paused = false // 文件不存在 = 没在录制
  }
  if (paused === hotkeyPaused) return
  hotkeyPaused = paused
  if (paused) {
    if (hotkeyActive === '') {
      log('hotkey paused (none active)')
      return
    }
    pausedHotkey = hotkeyActive
    try {
      globalShortcut.unregister(hotkeyActive)
    } catch {
      /* 已经不在注册表里了 */
    }
    hotkeyActive = ''
    log('hotkey paused ' + pausedHotkey)
    return
  }
  const target = hotkeyRequested !== '' ? hotkeyRequested : pausedHotkey
  pausedHotkey = ''
  log('hotkey resume -> ' + target)
  if (target !== '') applyHotkey(target)
}

/**
 * 即时生效的设置：窗口置顶 + 呼出热键。
 *
 * 其余窗口类设置（宽度、自动收起）仍然只在启动时读一次，改完要重启外壳；
 * 这两个是纯 z-order / 键盘注册操作，改一下没有布局代价，所以做成 500ms 轮询即时生效。
 *
 * 判断依据是**文件 mtime**而不是「值变了」：上一次注册失败的组合，用户原样再保存一遍
 * （或者手动改回同一个值）必须能再试一次 —— 只比较值的话它会永远停在失败态。
 */
function watchLiveSettings() {
  setInterval(() => {
    if (!win || win.isDestroyed()) return
    let stat
    let parsed
    try {
      stat = fs.statSync(cfgFile)
      parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, ''))
    } catch {
      // 文件正在被写（读到半截）或还没建出来：这一拍跳过，下一拍再试
      return
    }
    if (parsed === null || typeof parsed !== 'object') return
    if (stat.mtimeMs === lastCfgMtime) return
    lastCfgMtime = stat.mtimeMs
    const nextTop = parsed.alwaysOnTop === true
    if (config.alwaysOnTop !== nextTop) {
      config.alwaysOnTop = nextTop
      // 置顶是派生值：固定着的时候，改设置不能把固定悄悄拉掉
      syncTop()
      log('alwaysOnTop -> ' + nextTop + (pinned ? ' (pinned overrides)' : ''))
    }
    const nextHotkey = typeof parsed.hotkey === 'string' ? parsed.hotkey.trim() : ''
    // 空值当作「文件里没写」：别因为手改坏一个字段就把热键卸掉
    if (nextHotkey !== '') {
      hotkeyRequested = nextHotkey
      applyHotkey(nextHotkey)
    }
  }, 500)
}

/**
 * 注入的只有「结构透明」：把 html / body / #root 的背景清掉，让页面自己画的面
 * （或者将来换肤插件铺的壁纸/玻璃）决定看见什么。
 *
 * 以前这里还会给 body 刷一层 rgba(24,24,28,α) 当"透明度"，但那层在页面自己的容器下面，
 * 调 α 几乎看不出变化（0.5 的下限更是白设），所以 0.5.1 直接删掉：壳不再着色。
 */
function injectStyle() {
  if (!win || win.isDestroyed()) return
  const css = [
    'html, body, #root { background: transparent !important; }',
    '::-webkit-scrollbar { width: 6px; }',
    '::-webkit-scrollbar-thumb { background: rgba(255,255,255,.18); border-radius: 3px; }',
  ].join('\n')
  win.webContents.insertCSS(css).catch((e) => log('css failed: ' + (e && e.message)))
  log('css injected (structural transparency, no tint)')
}

/**
 * 侧栏窗口不弹系统通知：通知由 DSH 主窗口负责。
 *
 * 主窗口和侧栏加载同一个页面，各跑一份 dsh-pet 客户端；dsh-pet 的 toast() 只看「本页是否可见且聚焦」，
 * 于是同一条「完成」会被两个页面各弹一次 —— 侧栏隐藏时它甚至会在你正看着主窗口时也弹。
 * 这里直接把这个 Electron 会话的 notifications 权限拒掉：页面里 Notification.permission 变成 denied，
 * dsh-pet 自己就跳过了。侧栏是独立进程、独立 session，主窗口不受影响。
 */
function denyNotifications(target) {
  const session = target.webContents.session
  session.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(permission !== 'notifications')
  })
  session.setPermissionCheckHandler((webContents, permission) => permission !== 'notifications')
}

/** 启动时记一行页面看到的通知权限，方便确认上面那道闸真的生效了。 */
function reportNotificationPermission() {
  if (!win || win.isDestroyed()) return
  win.webContents
    .executeJavaScript('typeof Notification === "undefined" ? "missing" : Notification.permission', true)
    .then((permission) => log('notification permission=' + permission))
    .catch((error) => log('notification permission check failed: ' + (error && error.message)))
}

function createWindow(url) {
  const area = workArea()
  // 启动即**收起**：建在屏幕外、不显示、不抢焦点。
  // 以前窗口一创建就显示在右边缘，于是每次 DSH 启动都会「弹出来一次」再被失焦收起。
  hidden = true
  win = new BrowserWindow({
    x: area.x + area.width,
    y: area.y,
    width,
    height: area.height,
    show: false,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: topMost,
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // 收着的时候页面也要能跑：跟随对话、状态轮询、日志转发都是定时器，
      // 默认的后台节流会把隐藏窗口的定时器压到几乎不触发。
      backgroundThrottling: false,
      // 给页面注入「这是侧栏窗口」的标记，插件靠它决定要不要跟随主窗口切对话
      preload: path.join(__dirname, 'marker.js'),
    },
  })
  applyAlwaysOnTop(topMost)
  denyNotifications(win)
  win.loadURL(url).then(() => log('url loaded')).catch((e) => log('load failed: ' + (e && e.message)))
  win.webContents.on('did-finish-load', injectStyle)
  win.webContents.once('did-finish-load', reportNotificationPermission)
  // 「启动弹出」：勾上后 DSH 启动时直接滑出来；不勾就保持后台待命（= 0.4.1 起的行为）。
  // 排在 injectStyle 之后注册，保证动画开始时页面底色已经被清过，不会闪一下白窗。
  if (config.autoShow === true) {
    win.webContents.once('did-finish-load', () => {
      log('auto-show requested')
      void showWindow('auto-show')
    })
  }
  // 把页面里带 [dsh-side-window] 前缀的日志转到 shell.log，排查「跟随切换对话」这类窗口内行为时用得上。
  // 事件签名跨 Electron 版本不同：老版 (event, level, message)，新版 (event, details)。
  win.webContents.on('console-message', (event, levelOrDetails, maybeMessage) => {
    const message = levelOrDetails !== null && typeof levelOrDetails === 'object'
      ? levelOrDetails.message
      : maybeMessage
    if (typeof message === 'string' && message.indexOf('[dsh-side-window]') >= 0) log('page: ' + message)
  })
  win.on('focus', () => log('evt focus'))
  win.on('blur', () => log('evt blur (hidden=' + hidden + ' busy=' + busy + ')'))
  win.on('blur', () => {
    if (shouldAutoHide()) void hideWindow('blur')
  })
  win.on('closed', () => {
    win = null
  })
  log('window created width=' + width + ' alwaysOnTop=' + topMost + ' hidden=' + hidden)
}

/**
 * 页面通道：只认侧栏窗口自己发来的请求。
 *
 * 主窗口、别的标签页、任何网页都碰不到这条 IPC —— 页面只能通过 preload 暴露的三个函数
 * 把话递进来，而 preload 只挂在侧栏窗口上。
 */
function fromSidebar(event) {
  return win !== null && !win.isDestroyed() && event.sender === win.webContents
}

/** 设置「固定」：不自动收起 + 置顶。返回当前值，页面拿它校正乐观更新。 */
function setPinned(next) {
  const value = next === true
  if (value === pinned) return pinned
  pinned = value
  syncTop()
  log('pinned -> ' + pinned + ' (topmost=' + topMost + ')')
  // 广播回去：按钮的状态以这里为准，页面自己那点本地 state 只是先手显示
  if (win !== null && !win.isDestroyed()) win.webContents.send('dsh-side-window:pin', pinned)
  return pinned
}

/** 工具条展开/收起：展开期间不收起窗口（软固定），收起后恢复正常。 */
function setHold(next) {
  const value = next === true
  if (value === holdOpen) return holdOpen
  holdOpen = value
  log('hold -> ' + holdOpen)
  return holdOpen
}

/** 请求文件的 mtime；没有文件时返回 0。 */
function openMtime() {
  try {
    return fs.statSync(openFile).mtimeMs
  } catch {
    return 0
  }
}

/**
 * 读一条「在侧栏窗口打开」请求。
 *
 * 两种形状都收：`{ address, … }`（文件）和 `{ url, … }`（链接）。只认 address 的话，
 * 链接请求会被静默丢掉 —— 现象就是「菜单点了没反应」。
 * @returns 请求对象；没有或读不懂时返回 null。
 */
function readOpenRequest() {
  try {
    const parsed = JSON.parse(fs.readFileSync(openFile, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    const address = typeof parsed.address === 'string' ? parsed.address : ''
    const url = typeof parsed.url === 'string' ? parsed.url : ''
    if (address === '' && url === '') return null
    return parsed
  } catch {
    return null
  }
}

/**
 * 把一条请求变成动作：滑出窗口，再把地址推给页面。
 *
 * 页面可能还没装好监听（外壳刚起来、页面还在加载的那一两秒），所以同时留一份 pendingOpen，
 * 页面就绪后用 `open:take` 再来取一次；两种投递重复到达也无害，侧栏只会聚焦已开的 tab。
 * @param entry - 宿主写的请求对象。
 */
function pushOpen(entry) {
  if (entry === null || typeof entry !== 'object') return
  const target = typeof entry.address === 'string' && entry.address !== '' ? entry.address : entry.url
  if (typeof target !== 'string' || target === '') return
  pendingOpen = entry
  log('open request #' + entry.seq + ' -> ' + target.slice(0, 96))
  // 正在做进出动画时 showWindow 会自己放弃（它只认稳定态），滑完再说一次
  const show = () => {
    if (win === null || win.isDestroyed() || !hidden) return
    void showWindow('open-resource')
  }
  show()
  if (busy) setTimeout(show, 400)
  if (win !== null && !win.isDestroyed()) win.webContents.send('dsh-side-window:open', entry)
  // 8 秒够页面来取；之后清掉，免得一次 HMR 重载又把同一个文件重开一遍
  const seq = entry.seq
  setTimeout(() => {
    if (pendingOpen !== null && pendingOpen.seq === seq) pendingOpen = null
  }, 8000)
}

ipcMain.handle('dsh-side-window:pin:get', () => pinned)
ipcMain.handle('dsh-side-window:pin:set', (event, on) => (fromSidebar(event) ? setPinned(on) : pinned))
ipcMain.handle('dsh-side-window:hold:set', (event, on) => (fromSidebar(event) ? setHold(on) : holdOpen))
ipcMain.handle('dsh-side-window:hide', (event) => {
  if (!fromSidebar(event)) return false
  // 先松开软固定再收起，否则下次呼出来会「再也不自动收起」
  setHold(false)
  void hideWindow('toolbar')
  return true
})
// 「在侧栏窗口打开」：页面 ready 后自己来取还没送到的请求（冷启动那次多半走这条）
ipcMain.handle('dsh-side-window:open:take', (event) => {
  if (!fromSidebar(event)) return null
  const entry = pendingOpen
  pendingOpen = null
  return entry
})

app.whenReady().then(() => {
  const url = resolveUrl()
  if (url === '') {
    log('missing url file=' + urlFile)
    app.quit()
    return
  }
  log('url=' + url.slice(0, 56))
  try {
    fs.writeFileSync(path.join(dir, 'shell.pid'), String(process.pid), 'utf8')
    log('pid file written ' + process.pid)
  } catch (error) {
    log('pid file failed: ' + (error && error.message))
  }
  createWindow(url)
  killStaleHelper()
  startFocusHelper()
  startForegroundWatch()
  startOwnerWatch()
  watchLiveSettings()

  // 呼出热键来自 shell.json（默认 Ctrl+Shift+L）：注册成功与否都写进 hotkey.json，
  // 设置页据此提示「已生效 / 被别的程序占用」。之后改设置由 watchLiveSettings 热切换。
  hotkeyRequested =
    typeof config.hotkey === 'string' && config.hotkey.trim() !== '' ? config.hotkey.trim() : DEFAULT_HOTKEY
  applyHotkey(hotkeyRequested)

  fs.mkdirSync(dir, { recursive: true })
  if (!fs.existsSync(flagFile)) fs.writeFileSync(flagFile, 'init', 'utf8')
  lastFlag = fs.statSync(flagFile).mtimeMs
  let lastOpen = openMtime()
  setInterval(() => {
    try {
      const m = fs.statSync(flagFile).mtimeMs
      if (m !== lastFlag) {
        lastFlag = m
        void toggle('flag')
      }
    } catch {
      /* 跳过这一拍 */
    }
    // 宿主写的「在侧栏窗口打开」请求：mtime 变了就读一条。
    // 和开合同一个节拍，不新增定时器。
    try {
      const m = openMtime()
      if (m === lastOpen) return
      lastOpen = m
      const entry = readOpenRequest()
      if (entry !== null) pushOpen(entry)
    } catch {
      /* 跳过这一拍 */
    }
  }, 120)
  // 和开合信号同一个节拍：录制快捷键时临时卸掉热键，结束再装回去
  setInterval(pollHotkeyPause, 120)
})

app.on('before-quit', () => {
  quitting = true
  try {
    if (focusHelper !== null) focusHelper.kill()
  } catch {
    /* 已经退出了 */
  }
  // 清掉自己的 pid 文件：留着一个已经死掉的 pid，下次宿主启动时可能被系统复用后误判「外壳还活着」
  try {
    const pidFile = path.join(dir, 'shell.pid')
    if (fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) fs.rmSync(pidFile, { force: true })
  } catch {
    /* 文件已经被删或读不到 */
  }
})

app.on('window-all-closed', () => {
  app.quit()
})
