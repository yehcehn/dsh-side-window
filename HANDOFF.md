# dsh-side-window 交接文档

> 版本 **0.5.8** ｜ 更新 2026-12-05 ｜ 仅 Windows x64
> **唯一维护文档**：现状、结构、设计要点、接线、验证、坑、待办都在这里。接手只看这一份。

![设置页](settings-page.png)

---

## 1. 现状一句话

把 DSH 做成「贴边侧栏窗口」：一个宿主插件 + 一个自写的 Electron 外壳。不依赖 Edge、不改 DSH 本体、迭代时不用重启 DSH。

插件已经**跨机器可用**：代码里没有绝对路径，Electron 运行时按需查找/复用/下载，`link:` 装进 profile 就能跑。
但**还没上架**：没有 npm 包、没有 locale/图标、没进精选列表，目前只能手动发 tgz。

| 能力 | 状态 |
|---|---|
| 宿主插件 + 客户端设置页 | ✅ 跑通 |
| 自定义呼出快捷键（默认 Ctrl+Shift+L） | ✅ 0.5.0 起，保存即生效 |
| 外壳（Electron）随包分发、包内相对路径 | ✅ |
| Electron 运行时自动定位 / 复用 dsh-pet 的 / 下载 | ✅ 端到端实测 |
| 启动即后台待命，不弹窗、不抢焦点 | ✅ 0.4.1 起 |
| 关 DSH / 关插件都自动关外壳 | ✅ 0.5.8 起（见第 4 节） |
| 顶部工具条（固定 / 退出） | ✅ 0.5.6 起 |
| 右键文件 / 链接 →「在侧边窗口打开」 | ✅ 0.5.7 起（见第 19 节；侧栏没在跑时点击无反应，不报错不启动） |
| 路由鉴权（除 `/toggle`） | ✅ 实测 401/403 |
| 上架市场 | ❌ 未做（见第 16 节） |

---

## 2. 运行前提

1. **Windows x64**：`package.json` 有 `os: ["win32"]`，`apply()` 里非 Windows 直接静默返回。
2. **DSH 0.2.x**（实测 **0.2.2-rc.5**）：用的是这版 `webServer.register` / `connection.requestRejection` / `authenticatedUrl`。运行时自带 node 24.21.0 / pnpm 11.28.5。
3. **一个 Electron 运行时**（347 MB，不进包）：按第 8 节顺序找；一个都没有才下载 137.7 MiB。

---

## 3. 目录与文件

```
E:\deepseek work\dsh-side-window\       ← 插件包。目录名 = 包名 = 客户端模块 id
  package.json                          包清单：name / version / os / files / dependencies / dsh.bundle+client
  cordis.patch.yml                      bundle patch：往里插一行 dsh-side-window
  index.js                              宿主半侧：8 条路由、配置、Electron 解析与下载、拉起/重启外壳、右键打开请求中转
  client.js                             客户端半侧：设置页（settings.section）、运行时状态、对话跟随
  shell/
    package.json                        Electron app 清单（name=dsh-shell → 决定 userData 目录）
    main.js                             窗口、贴边动画、热键、失焦收起、前台轮询、宿主存活监视
    marker.js                           preload：注入 __dshSidebar（标记 + 固定/软固定/退出的 IPC 通道）
    focus.ps1                           Windows 前台助手（**必须纯 ASCII**，见坑 4）
  HANDOFF.md                            本文（唯一维护文档）
  settings-page.png                     设置页截图（本文引用）
  node_modules/ pnpm-lock.yaml          本地 link 安装的开发依赖（发布不走这里）
```

`package.json` 的 `files` 只带 `index.js`、`client.js`、`cordis.patch.yml`、`shell`——文档和截图不进包。

---

## 4. 它是什么 / 怎么跑起来

- **宿主插件** `dsh-side-window`（`link:` 安装）跑在 DSH 进程里：路由、配置读写、拉起/重启外壳。
- **外壳** `dsh-shell` 是独立 Electron 进程：无边框、贴右、**本身不着色**（窗口透明、页面画什么就是什么；默认**不置顶**，可在设置里打开「窗口置顶」），加载带 token 的 DSH 页面。窗口顶部正中有一条**我们自己的把手**（0.5.6，页面的 `shell.overlay` 里画的），展开是「固定 / 退出」两个图标键。
- **生命周期两头都管**：宿主侧的 `ctx.effect` 在插件被禁用 / 卸载 / 重载时直接关掉外壳（手上句柄直杀，微秒级，不等它退出）；外壳自己盯住宿主进程（`--owner-pid`，没传时用 `process.ppid`），宿主异常退出后最多 1 秒自己退出并清掉自己的 `shell.pid`。外壳不再是 detached 子进程，Windows 上还能吃到宿主 job 对象的内核兜底。下次 DSH 启动由宿主重新拉起，拿的是新端口和新 token，不会留下连不上旧地址的死窗口。
- **侧栏窗口不弹系统通知**：主窗口和侧栏加载同一个页面、各跑一份 dsh-pet 客户端；dsh-pet 只按「本页是否可见且聚焦」决定弹不弹，不拦的话同一条「完成」会被两个页面各弹一次（侧栏隐藏时还会在你正看着主窗口时弹）。外壳把侧栏这个会话的 `notifications` 权限拒掉（页面里 `Notification.permission === 'denied'`，日志有 `notification permission=denied`），主窗口照常弹。
- 两个窗口同页面同源，靠 **preload 标记**区分「主窗口 / 侧栏窗口」。

```
DSH 主进程 ──webServer 路由──> /dsh-side-window/*
   │                              ▲        ▲
   │ spawn                        │        │ fetch
   ▼                              │        │
dsh-shell (Electron) ──load──> DSH 页面 ──┴── 客户端插件 dsh-side-window
   │  focus.ps1 (前台助手)          (主窗口 / 侧栏窗口 同一个 bundle)
   └─ shell.log / shell.pid
```

**启动时序**：

```
DSH 宿主进程
  └─ index.js apply()
       ├─ ensureStateDir()                    建 $DSH_HOME\side-window\state
       ├─ 注册 8 条 /dsh-side-window/* 路由
       └─ 300ms 后 boot()：enabled !== false → 写 shell.url → spawn 外壳
            （端口没 bind 就每 500ms 重试，最多 30 次；不阻塞 DSH 启动）

  └─ 外壳（独立 Electron 进程，pid 记进 shell.pid）
       ├─ 读 shell.url（带 token；最多重试 40×200ms）
       ├─ 建窗口：**屏幕外 + show:false + hidden=true** → 启动时不出现
       ├─ 加载页面 → 注入 CSS（只清 html/body/#root 背景 + 滚动条，不着色）→ 禁掉本会话的通知
       ├─ 注册呼出热键（shell.json 的 `hotkey`，默认 Ctrl+Shift+L）；每 120ms 看 toggle.flag 的 mtime → 开合，
       │  同一拍看 hotkey.pause → 设置页录制期间临时卸掉热键，结束再装回去
       ├─ 失焦收起：blur 事件 + 每 250ms 问 focus.ps1「现在前台是谁」
       ├─ 每 500ms 看 shell.json 的 mtime：alwaysOnTop / hotkey 变了 → 改窗口层级 / 重新注册热键
       └─ 每 1s 探宿主 pid，宿主退出后 ≤1s 自己退出

  └─ 页面里的客户端插件（主窗口、侧栏各跑一份，同一份 client.js）
       ├─ 设置页：读写 /config、显示 /runtime、调 /restart
       ├─ 主窗口：每 700ms 读 localStorage['dsh.sessions.current']，变了就 POST /active-session
       └─ 侧栏：每 900ms GET /active-session，变了才 uiWorkspace.openSession(id)
```

**窗口几何**：无边框、透明、`skipTaskbar`、`resizable:false`，宽 = `config.width`（320–900），高 = 当前显示器 workArea 高度，贴右边缘。
收起 = 滑到 `area.x + area.width`（屏幕外）后 `hide()`；展开 = `show()` + 滑回。动画 14 步 × 12ms。

---

## 5. 失焦自动收起（最复杂的一块）

只有一条规则：**窗口不是系统前台 → 收起**。实现踩了两个坑。

1. **Windows 前台锁**：后台进程（路由 / 桌宠触发的显示）调 `SetForegroundWindow` 会被静默拒绝。Electron 仍会发 `focus`、`isFocused()` 也返回 true，但系统前台没变 → 用户之后点别处永远等不到 `blur`。
2. **`blur` 事件本身不可靠**：同一份代码实测有时 0.7s 就 blur，有时 72s 都没有。

现在的做法：

- `ensureFocus()`：`win.focus()` + 让 `focus.ps1` 强制切前台。
  - `focus.ps1` 走 `SwitchToThisWindow`，不行再 `AttachThreadInput(当前前台线程) → SetForegroundWindow → SetActiveWindow`。只靠前者实测「返回 ok 但前台没变」。
- 每 250ms 发一次 `fg` 问助手「现在前台是谁」：
  - 还没确认是自己的时候，每一拍都补一次 `force`（最多 30 次 ≈ 7 秒），成功后记 `foreground armed`；
  - 确认后连续两次不是自己 → `hideWindow('focus-left')`；
  - 刚抢到 800ms 内被抢走算「焦点拉锯」，补抢而不是收起（否则窗口会闪一下就没）；
  - 30 次还没抢到 → `foreground never armed`（此时只能靠热键或点一下窗口）。
- `blur` 事件保留为快路径（通常 200ms 内就收起）。
- 状态机：`hidden` 是**目标状态**，动画期间收到的收起请求进 `pendingHide`，动画结束后补做。旧版用 `animating` 直接丢弃，会把窗口卡在「已显示但失焦」。

实测时序：

```
03:02:49.787 shown (flag)
03:02:50.009 focus helper: force ok 1181974     ← 8~13ms 接管前台
03:02:50.017 foreground -> 10192 (us)
03:02:50.018 foreground armed after 0 force attempt(s)
03:03:01.151 evt blur
03:03:01.373 hidden (blur)                        ← 点别处 220ms 收起
```

热键行为有个特例：不置顶且窗口没焦点时，第一次按呼出热键（默认 `Ctrl+Shift+L`）是「提到前面」而不是「收起」，否则会看起来像失灵。

### 固定与软固定（0.5.6）

窗口顶部正中有一道把手，展开后是「固定 / 退出」。两个状态都只活在外壳内存里，重启外壳或 DSH 就回到设置值。

| 状态 | 含义 | 谁设 |
|---|---|---|
| `pinned` | 不自动收起 **+** 置顶 | 工具条上的「固定」 |
| `holdOpen` | 不自动收起（**不**动置顶） | 工具条展开时 |

- 守卫只有一处判断：`shouldAutoHide() = 配置开着 && !pinned && !holdOpen`。`blur`（`win.on('blur')`）、前台轮询（`startForegroundWatch`）、`onForeground`、`ensureFocus` 四处全走它，**别再各自写条件**。
- 置顶是**派生值**：`effectiveTop() = pinned || config.alwaysOnTop`，`syncTop()` 统一下发。`watchLiveSettings` 只写 `config.alwaysOnTop` 再 `syncTop()` —— 直接写 `topMost` 会让设置页的一次轮询把固定悄悄拉掉（这种情况日志记 `(pinned overrides)`）。
- **`hideWindow()` 里强制 `holdOpen = false`**：否则「展开工具条 → 热键收起 → 再呼出」会让窗口再也不自动收起。正常路径是页面收到 `visibilitychange` 自己收工具条，这条是兜底。
- 热键语义：固定着的时候按热键**只收起，不取消固定**；再呼出来还是钉着的。
- 通道：`marker.js` 用 `contextBridge` 暴露 `getPinned / setPinned / onPinnedChange / setHold / hide`；主进程 `ipcMain.handle('dsh-side-window:pin:get' / 'pin:set' / 'hold:set' / 'hide')`，每个都校验 `event.sender === win.webContents`（`fromSidebar()`）。改固定后外壳会 `webContents.send('dsh-side-window:pin', …)` 广播回页面，按钮状态以这里为准。

---

## 6. 跟随主窗口切换对话

打开「跟随主窗口切换对话」后：**主窗口换对话 → 侧栏跟着换；在侧栏里换对话不影响主窗口。**

| 角色 | 行为 |
|---|---|
| 主窗口 | 每 700ms 读 `localStorage['dsh.sessions.current']`，变化时 `POST /dsh-side-window/active-session` |
| 侧栏窗口 | 每 900ms `GET /dsh-side-window/active-session`，宿主上报的 id **变了**才动作，调用 `ctx.get('uiWorkspace').openSession(id)` |

关键点：

- 「当前对话」是 DSH 自己持久化的 `dsh.sessions.current`（`dsh-client-ui-workspace` 的 selection store，值是 `{"sessionId":"session-…"}`），**不是**我们造的。
- 切换走 DSH 公开的客户端服务 `uiWorkspace.openSession`，不刷新页面、不点 DOM。
- 只在**宿主上报值变化**时跟随 → 侧栏里手动切换不会被拉回去。
- 角色区分靠 `marker.js`（preload + `contextBridge`）。URL 参数不可靠：页面启动后会把 token 从地址栏抹掉。
- 日志：`shell.log` 里有 `page: [dsh-side-window] follow -> <id>` 与 `follow ok` / `follow failed`（切完 1.5s 回头核对 `dsh.sessions.current`）。

---

## 7. profile 接入方式

`C:\Users\<user>\.dsh\profiles\desktop\package.json`：

```json
"dependencies": {
  "dsh-side-window": "link:E:/deepseek work/dsh-side-window"
},
"dsh": { "profile": { "bundles": [ "...", "dsh-side-window" ] } }
```

- 是 **junction + `link:`** 安装（`node_modules\dsh-side-window` 是指向本项目目录的 junction），改工作区文件即刻生效，不用重装。
- 改目录名 / 包名要同时改**五处**：目录名、`package.json` 的 `name`、`cordis.patch.yml` 里的 `name`、`client.js` 里 `__ModuleLoader__.load({ id })`、`client.js` 里 `settings.section` 的 `id`。
  改完还要同步 profile 的 `link:`、`pnpm-lock.yaml`、`node_modules\.pnpm\lock.yaml`，并重建 junction。
- 客户端改动走 `dsh-client-hmr`（自动）；宿主改动要**重启 DSH**（或 profile 的 `cordis.patch.yml` 末尾加/删一行注释触发重组）。

---

## 8. 状态目录与 Electron 运行时

**状态目录**：`$DSH_HOME\side-window\state\`（默认 `C:\Users\<user>\.dsh\side-window\state\`）

| 文件 | 用途 |
|---|---|
| `shell.json` | 设置；**不能带 BOM** |
| `shell.url` | 带 token 的入口地址，每次拉起/重启重写 |
| `shell.pid` | 外壳 pid（杀之前会验命令行） |
| `shell.log` | 外壳日志 + 页面里 `[dsh-side-window]` 前缀的日志 |
| `hotkey.json` | **外壳写给设置页看的只读状态**：要求的热键、实际注册上的、成功与否、失败原因、时间戳 |
| `hotkey.pause` | 设置页点「录制」时短暂存在：外壳据此临时卸掉全局热键；删掉即恢复。带 `at` 时间戳，超过 2 分钟不再理会（页面崩了不会把热键永久停掉） |
| `toggle.flag` | 开合信号：外壳每 120ms 看 mtime |
| `open.json` | 「在侧边窗口打开」的请求：`{ seq, address, sessionId, line?, at }`，外壳 120ms 拍子看 mtime，读到就滑出窗口 + 推给页面（0.5.7）。**没有消费者就只是一份没人读的文件** |
| `toggle.log` | 谁调过 `/toggle`（时间 / UA / Referer / Origin / 来源 IP） |

> **只认这一处**。0.3 时代的 `%LOCALAPPDATA%\dsh-sidebar\` 不读、不迁移（兼容代码已在 0.4.2 删除）。

**Electron 解析顺序**（只读探测，绝不写别人的目录）：

| 顺序 | 位置 | 说明 |
|---|---|---|
| 1 | `DSH_SIDE_WINDOW_ELECTRON` | 调试覆盖，指到任意 `electron.exe` |
| 2 | `$DSH_HOME\side-window\runtime\43.3.0\electron.exe` | 我们自己的（带版本号，可并存/回滚） |
| 3 | `$DSH_HOME\electron\electron.exe` | dsh-pet 装的，**只读复用**（要求 major ≥ 28） |
| 4 | 下载 | 解压到第 2 条的位置 |

- 下载源默认 `https://npmmirror.com/mirrors/electron/`，可用 `DSH_SIDE_WINDOW_MIRROR` / `ELECTRON_MIRROR` 换。
- 版本写死 `43.3.0`（zip 137.7 MiB，解压后 ~347 MB）。升级 = 改 `index.js` 的 `ELECTRON_VERSION` 并重测。
- 下载在**宿主里异步跑**，不阻塞 DSH 启动；完成后自动拉起外壳。设置页「窗口运行时」显示就绪/下载中/失败，失败可重试（目前没有百分比）。
- 依赖 `@electron/get` + `@electron-internal/extract-zip` 是**动态导入**：`link:` 的开发副本若没装依赖，只会报一条“在插件目录执行 pnpm install”，不会把宿主搞崩。

**调试用环境变量**：

| 变量 | 作用 |
|---|---|
| `DSH_HOME` | 状态目录与运行时的根（缺省 `~/.dsh`） |
| `DSH_SIDE_WINDOW_NO_AUTOSTART=1` | 宿主只注册路由、不拉起外壳（调路由时用） |
| `DSH_SIDE_WINDOW_ELECTRON` | 直接指定 `electron.exe`，跳过查找与下载 |
| `DSH_SIDE_WINDOW_MIRROR` / `ELECTRON_MIRROR` | 换下载源 |

---

## 9. 设置项

设置页：DSH「设置 → 侧栏窗口」。八项，全部落 `shell.json`。

| 控件 | 字段 | 范围 / 默认 | 生效方式 |
|---|---|---|---|
| 启动时在后台准备窗口 | `enabled` | 默认 `true` | 下次 DSH 启动 |
| 呼出快捷键 | `hotkey` | 默认 `Ctrl+Shift+L`；必须至少一个 Ctrl / Alt / Shift + 一个按键 | **保存即生效**（外壳 500ms 轮询，重新注册） |
| 窗口宽度 | `width` | 320–900，默认 460 | 重启外壳 |
| 画布不透明度 | `bgAlpha` | 40%–100%，默认 100% | **拖动即生效**（自动保存，侧栏 1 秒轮询） |
| 第三方背景层也变透明 | `forceTransparentLayers` | 默认 `false` | **保存即生效**（侧栏 1 秒轮询） |
| 点别处自动收起 | `autoHideOnBlur` | 默认 `true` | 重启外壳 |
| 窗口置顶 | `alwaysOnTop` | 默认 `false` | **保存即生效**（500ms 轮询） |
| 跟随主窗口切换对话 | `followMainSession` | 默认 `false` | **保存即生效**（每次请求重读） |

- `保存`：只写 `shell.json`。`保存并重启`：写文件 + `POST /dsh-side-window/restart`。
- 外壳**启动时读一次** `shell.json`，所以尺寸/自动收起必须重启外壳（会闪一下）；`hotkey`、`alwaysOnTop` 例外，外壳 500ms 轮询自己热切换。
- `enabled: false` 只是「启动时不起进程」；「保存并重启」仍会拉起一次（按钮无条件 `startShell()`）。
- 默认值只在宿主 `/config` 里定义一份；外壳 `readConfig()` 有一份只读 fallback（文件缺失时用），客户端只有渲染兜底。
- 写盘是**合并写回**（`{...defaults, ...现有, ...patch}`），所以文件里的旧字段（例如已删除的 `hideSidebars`）不会被自动清理，无害。

> **呼出快捷键怎么校验**：设置页「录制」抓的是物理键位（`event.code`），产出 `Ctrl+Shift+K` 这种写法；宿主 `normalizeHotkey` 再校验一遍（大小写、修饰键顺序、合法按键名），非法值直接 400，不落盘。`GET /config` 会把文件里手改坏的 hotkey 折回默认值**并写回文件**，免得页面显示一个值、外壳按另一个值注册。只放行 **Ctrl / Alt / Shift**：Win 的组合基本被系统占用（Win+L 直接锁屏），界面上不提供。
>
> **录制期间热键是卸掉的**：点「录制」→ 设置页 POST `/hotkey-pause` 写 `hotkey.pause` → 外壳 120ms 内 `unregister` 当前热键。否则按「当前生效的组合」会被操作系统截走（页面收不到 keydown，还顺手把侧栏叫出来抢焦点）。录完/取消/失焦/关掉设置页都会删掉这个文件把热键装回去；页面崩了没删，外壳 2 分钟后自己恢复。
>
> **画布不透明度（`bgAlpha`，40%–100%，默认 100%）**：只作用于侧栏窗口 —— 客户端半侧把 **`body`** 上的 `--dsw-alias-bg-base` 换成同色带 alpha 的 rgba（先删自己的覆盖再读主题色，否则会把自己上一轮写的 rgba 当源色越叠越黑），左侧栏的 `--dsw-specific-sidebar-fill` 不碰。**必须写在 body 上**：DSH 的 `theme-presenter` 把主题 token 以 body 内联样式下发，写到 `html` 会被压掉（0.5.1 就栽在这，token 读到空串）。
>
> 这一项是**拖动即生效**（防抖 250ms 自动 POST `{bgAlpha}`），没跟其它设置一样等「保存」；侧栏窗口 1 秒轮询 `/config` 拿到新值。为什么不是零延迟：设置页在主窗口，侧栏是另一个 Electron 进程，没有直连通道 —— 要 0 延迟得加跨窗口 IPC，不值当。
>
> **第三方背景层也变透明（`forceTransparentLayers`，默认关）**：外观/壁纸插件会在 `body` 上挂一层铺满窗口、负 z-index 的背景层，盖在桌面和我们之间。这一项**按结构识别、不认插件名**：`body` 直接子元素 + `position:fixed` + 铺满视口（≥90%）+ `z-index < 0` + 不是 `#root` → 把它的 `opacity` 设成**和 `bgAlpha` 同一个值**（内联 `!important`，压过插件自己的声明）。注意是**调透明度，不是删**：壁纸还在，只是变淡、桌面能透出来；`bgAlpha = 100%` 时摘掉覆盖、`opacity` 回 1。body 子节点变化时 MutationObserver 补扫，关掉开关立即恢复。对方升级换了结构可能不再命中；日志会打 `third-party bg layer <tag>#<id>.<class> z=` 便于排查。\n>\n> **画布透明度管不到别的插件**：第三方外观插件如果自己铺了一层不透明画布（例如 `dsh-ui-appearance` 的 `#dsw-appearance-bg`，`position:fixed; z-index:-1`，默认纯白），桌面还是透不出来。那是它的**功能基座**，**不要替它改** —— 用户去那个插件里调，或者两个功能不要同时开。壁纸引擎类插件（`dsh-plugin-wallpaper-engine`）更讲道理：只在**壁纸在场**时（`body[data-we-wallpaper]`）用 `!important` 把 `--dsw-alias-bg-base` 设成 transparent 并接管页面底色，同时给 `html` 刷一个不透明的"壁纸代表色"（`--we-wallpaper-underlay`，防窗口恢复时白闪）；没有壁纸时它不接管，`bgAlpha` 照常生效。我们只动自己的窗口（透明 + 清 `html/body/#root` 背景 + `bgAlpha`）。
>
> **注册失败怎么办**：外壳按「上一个能用的 → 默认值」顺序兜底，保证任何时候至少有一条能呼出的路；失败原因写 `hotkey.json`，设置页那一行变红提示（否则按下去毫无反应，看起来像功能坏了）。同一个失败值再保存一次也会重试 —— 外壳是按 `shell.json` 的 **mtime** 判断“改过没有”，不是比较值。

> **置顶怎么选**：默认不置顶。侧栏显示时会拿到焦点，普通窗口获得焦点本来就在最前，所以「绝大部分时候在最上面」成立，同时不会压住别的应用的置顶窗口（悬浮视频、桌宠等）。只有需要「永远盖住一切」时才打开。副作用：关掉「点别处自动收起」又不置顶时，被最大化窗口盖住只能靠热键——热键会先把它提到前面。
>
> **顶部工具条的「固定」会临时覆盖它**：固定 = 不自动收起 + 置顶，只活在外壳内存里，重启外壳/DSH 后回到这里的设置值。固定期间在设置页翻「窗口置顶」不会把固定拉掉，日志记 `alwaysOnTop -> … (pinned overrides)`。详见第 5 节「固定与软固定」。

---

## 10. 路由与鉴权

除 `/toggle` 外**全部要求登录态**：`ctx.connection.requestRejection(req)`（Host/Origin 校验 + 登录 cookie，和 DSH 自己的 `/api` 同一道门）。拿不到 `connection` 服务时返回 503，绝不放行。

| 路由 | 鉴权 | 作用 |
|---|---|---|
| `/dsh-side-window/config` | 登录 | GET 读 / POST 合并写 `shell.json` |
| `/dsh-side-window/runtime` | 登录 | 运行时状态（就绪/来源 `env`/`own`/`shared`、版本、下载状态与错误）+ 外壳写下的热键注册结果（`hotkey.json`） |
| `/dsh-side-window/hotkey-pause` | 登录 | POST `{paused}`：写/删 `hotkey.pause`，录制快捷键时临时卸掉全局热键 |
| `/dsh-side-window/runtime/install` | 登录 | POST：手动下载/重试；立即返回，装完自动拉起外壳 |
| `/dsh-side-window/restart` | 登录 | 验进程身份 → 杀旧 → 重写 url → 拉起 |
| `/dsh-side-window/active-session` | 登录 | POST 上报当前对话 id；GET 侧栏读取（含 `follow` 开关） |
| `/dsh-side-window/open-resource` | 登录 | POST `{address, sessionId, line?}`（文件）或 `{url, sessionId}`（链接）：只写 `open.json`，外壳读到就滑出侧栏窗口并把请求推给页面（0.5.7；放行 `dsh-resource://file/` 地址与 `http(s)` 链接）。**不判断外壳在不在、不拉起、不报错** |
| `/dsh-side-window/toggle` | 只拦网页 | 写 `toggle.flag`（外部工具/热键用） |

`active-session` 只放内存（DSH 重启后由主窗口重新上报）。

> 顶部工具条的「固定 / 退出」**不走 HTTP 路由**，走 preload 的 IPC 通道（见第 5 节）：路由要过登录态、请求还得带 cookie，而这条通道只挂在侧栏窗口那一个 `webContents` 上，更窄也更即时。以后要给桌宠/外部工具一个「固定」入口，再考虑加 `/pin` 路由。

`/toggle` 的已知调用方是**桌宠菜单**（我们给 dsh-pet 打的补丁，`dsh-pet\runtime\electron-helper\sprite\menu.js`）。它从 `file://` 页面发请求，`Origin` 是 `null`、`sec-fetch-site` 是 `cross-site`，所以这条**只按 Origin 判**：`null`/缺省放行，真实外来 Origin 才 403。

---

## 11. 改代码 → 怎么生效

| 改了什么 | 生效方式 |
|---|---|
| `client.js`（设置页、跟随） | **自动**：`dsh-client-hmr` 轮询 mtime 推新 revision，页面热替换模块 |
| `index.js`（路由、配置、宿主逻辑） | **重启 DSH**，或临时在 profile 的 `cordis.patch.yml` 末尾加一行注释触发重组（几秒后删掉） |
| `shell/main.js`、`marker.js`、`focus.ps1` | 设置页「保存并重启」→ `POST /dsh-side-window/restart`，不用重启 DSH |
| `shell.json` | 尺寸/自动收起要重启外壳；`alwaysOnTop`、`followMainSession`、`hotkey` 立即生效 |

> 不要用「重启 DSH」去验证外壳改动——那会连当前对话一起没。
>
> **HMR 只换页面代码**：`client.js` 改了会自动热替换，但 `marker.js`（preload）和 `main.js` 的改动**必须重启外壳**。HMR 先于新 preload 生效时，工具栏靠 `ready === false` 整块不渲染，不会留下半残 UI（点了没反应那种）。

---

## 12. 验证与排查

```powershell
$node = 'C:\Users\<user>\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$root = 'E:\deepseek work\dsh-side-window'

# 1) 语法
& $node --check "$root\index.js"; & $node --check "$root\client.js"; & $node --check "$root\shell\main.js"

# 2) 打包内容里有没有 shell/
cd $root; pnpm pack          # tar -tzf 里应有 package/shell/*

# 3) 干净环境安装（真机模拟）：新 DSH_HOME + 新 profile + pnpm add <tgz>
#    确认 node_modules 里出现 @electron/get、@electron-internal/extract-zip
```

运行中的实例可以直接探接口（不带 cookie 应该 401）：

```powershell
try { Invoke-WebRequest 'http://127.0.0.1:<端口>/dsh-side-window/config' -UseBasicParsing } catch { $_.Exception.Response.StatusCode.value__ }
Get-Content "$env:USERPROFILE\.dsh\side-window\state\shell.log" -Tail 30
```

端口见 `shell.url`（每次 DSH 启动会变）。

**按现象查**：

| 现象 | 先看 | 关键字段 |
|---|---|---|
| 设置页空白 | 页面 Console | `slot entry crashed in 'settings.section'`；`client.js` 模块 id 是否等于包名（坑 1、2） |
| 点别处收不起来 | `shell.log` | 有没有 `foreground armed` / `foreground -> <pid>` / `focus helper: force ok` |
| 窗口自己弹出来 | `toggle.log` | 谁在调 `/toggle`（UA / Referer） |
| 桌宠点「侧栏」没反应 | `toggle.log` | 有没有新记录：没有 = 被拦（坑 7）；有但窗口不动 = 外壳没在跑，或 flag 目录与 `--state-dir` 不一致 |
| 起不来 | `shell.log` | `missing url file` / `load failed` / 卡在 `ELECTRON_RUN_AS_NODE`（坑 5） |
| 跟随不生效 | `shell.log` | 有没有 `page: [dsh-side-window] follow -> …`；`active-session` 的 `follow` 是否为 true |
| 右键菜单里没有「在侧边窗口打开」 | 主窗口 Console | `服务 contextMenus 不可用`：HMR 时它还没加载（内部最多重试 5 秒）；长期没有就查 `dsh.client.inject` 漏没漏 context-menu |
| 点「在侧边窗口打开」没反应 | `shell.log` 有没有新行 | **先确认侧栏外壳在跑**（没跑就是设计行为：不启动、不报错）。在跑的话看 `open request #n ->`（外壳收到了）和 `page: [dsh-side-window] opened in side window ->`（页面执行了）；宿主侧 404 = DSH 还没重启，路由不存在 |
| 设置改了没反应 | `shell.json` | 是否带 BOM（坑 3）；窗口类设置是否重启过外壳 |
| 顶部看不到把手 | `shell.log` + 页面 Console | 重启过外壳没有（preload 改动必须重启）；Console 里 `window.__dshSidebar` 应该有 `getPinned` 等函数 |
| 工具条位置偏了/跑到页面中间 | 页面 Console | `shell.overlay` 的祖先上有 `transform` 时 `position: fixed` 会失效，改成绝对定位 |
| 窗口再也不自动收起 | `shell.log` | 找 `hold -> true` 之后有没有 `hold -> false`；`hideWindow()` 里已强制复位 |
| 固定了还是被盖住 | `shell.log` | 有没有 `pinned -> true (topmost=true)`；对方也是置顶窗口时看谁最后被激活 |
| 热键没反应 | `shell.log` + `hotkey.json` | `hotkey <组合> -> registered` 还是 `-> failed`；失败时 `hotkey.json` 的 `ok` 是 false，`message` 说明被谁占用/写法非法 |
| 禁用再启用插件后侧栏没了 | DSH 终端日志 | `plugin disposed; shell stopped`（旧外壳被收掉，正常）；`autostart skipped: disposed` = 被闸门挡住，看坑 24 |
| 启动后没有任何窗口 | — | 正常，按 `Ctrl+Shift+L`；仍无 → `shell.log` 有没有 `window created` |

本机 `pnpm` 不在 PATH 上（桌面版自带），要跑 `pnpm pack/install` 用运行时里那份：
`node "...\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs" pack`。

---

## 13. 已知限制

- **单向**：只有主窗口 → 侧栏。侧栏换对话不会影响主窗口（按需求如此）。
- **延迟约 0.7–1.5s**：上报 700ms + 跟随 900ms 两道轮询。
- **主窗口页面必须开着**：`localStorage` 只在页面存活时更新；主窗口关掉后侧栏不再跟随。
- **多个主窗口**（例如同时开了 Edge 应用模式）时「后上报的为准」，不做仲裁。
- **改宽度要重启外壳**（会闪一下）。
- **DSH 退出后外壳最多 1 秒才消失**：靠 1s 一次的 `kill(pid, 0)` 轮询，不是系统事件；退出时窗口直接关，没有滑出动画。
- **插件被禁用 / 卸载 / 重载时外壳由宿主直接杀掉**（0.5.8）：`ctx.effect` 的清理里走句柄直杀，没有滑出动画、也不等进程退出。重新启用后由新的 `apply` 重新拉起（新端口 + 新 token）。
- **固定不跨重启**：工具条上的「固定」只活在外壳内存里，重启外壳或 DSH 后失效——这是刻意的，长期偏好请用设置页的「窗口置顶」和「点别处自动收起」。
- **只关 DSH 主窗口、后台还在跑时侧栏不会关**：盯的是宿主进程，宿主还活着说明 web 服务和页面都还在。
- **快速重启竞态**：宿主启动时只按 `shell.pid` 是否存活决定要不要拉起。若 DSH 重启得极快、旧外壳还在那 1 秒窗口里，这次启动会跳过拉起（旧外壳随后自己退出），需要再启动一次 DSH。实测 DSH 启动约 8 秒，正常撞不上；要彻底消除可加「启动对账」（`shell.owner` 记宿主 pid + url，不匹配就杀掉重开）。
- **侧栏窗口没有任何系统通知**（包括 dsh-pet 设置页的「测试通知」）；测试请在主窗口做。
- **置顶打开时**窗口在 `floating` 层，会盖住普通窗口；别的应用同样置顶的窗口谁在上面取决于谁最后被激活。
- **仅支持 Windows**（`focus.ps1` 用 user32；整条链路依赖 Windows 前台锁语义）。
- **首次使用要下一次 Electron**（zip 137.7 MiB → 解压 347 MB）；已有 dsh-pet 那份时直接复用、不下载。离线机器第一次用不了。
- **启动后窗口是收起的**：进程在后台待命，屏幕上看不到、不抢焦点，按呼出热键（默认 `Ctrl+Shift+L`，可在设置里改）或桌宠菜单才滑出。
- **呼出热键只支持 Ctrl / Alt / Shift 组合**，且必须带一个修饰键；Win 键（`Super`）不提供。热键被别的程序占用时外壳会退回上一个能用的组合，并把失败写进 `hotkey.json`——此时设置页那行会显示「注册失败」，换个组合再存即可。
- **录制期间没有全局热键**：那一小会儿按热键不会开合窗口（这是故意的，否则录不到）。此时拉出侧栏请用桌宠菜单。
- **录制时网格外的副作用**：录制期间页面会吞掉所有按键（避免 Ctrl+F 之类误触），Esc 一律取消。

---

## 14. 最容易踩的坑

1. **客户端模块 id 必须等于包名**，否则设置页整片空白（slot 运行时把贡献丢掉，只在 Console 报错）。
2. **`react/jsx-runtime` 的 `jsx` 不能当 `createElement` 用**：`jsx(type, null, child)` 会让 React 内部读 `config.key` 时抛 `Cannot read properties of null (reading 'key')`，slot 捕获后丢掉整条贡献——表现是「导航里有这一项，点进去整片空白」。统一用 `React.createElement`。
3. **`shell.json` 不能带 BOM**：`JSON.parse` 直接抛，配置静默退回默认值（现象是「设置没生效」）。宿主和外壳都先剥 BOM 再解析，写文件不写 BOM。
4. **`focus.ps1` 必须纯 ASCII**：PowerShell 5.1 把无 BOM 的 `.ps1` 按 ANSI 读，中文注释紧挨换行会把换行吃掉，内嵌 C# 编译失败（`找不到类型 [DshFocus]`）。任何被 `-File` 拉起的 ps1 同理。
5. **必须剔除 `ELECTRON_RUN_AS_NODE`**：宿主进程带这个变量，`spawn` 继承后 electron 会进 Node 模式直接退出（报 `Cannot find module 'electron'` 且不写日志）。拉起外壳前显式 `delete`。
6. **PID 会被复用**：只按 `shell.pid` 的数字 `taskkill`，迟早杀掉无辜进程（桌宠也跑 `electron.exe`）。先读命令行确认带着本包的 `shell` 目录才动手；确认不了就只丢 pid 文件。
7. **`file://` 页面发请求时 `Origin` 是 `null`**：按 `sec-fetch-site: cross-site` 一刀切会把桌宠菜单静默吃掉。正确判法只看 Origin：`null`/缺省放行，真实外来 Origin 才拒。
8. **Windows 前台锁 + `blur` 不可靠**（见第 5 节）。热键触发的窗口有前台权限所以正常，路由/桌宠触发的不一定——这就是「时好时坏」的来源。
9. **路由必须自己鉴权**：DSH 的 `webServer` 不做统一鉴权。`/restart` 能杀进程、`/config` 能写盘、`/runtime` 能吐路径——不校验等于把 127.0.0.1 开放给任何本机网页。
10. **隐藏窗口的定时器会被节流**：`show:false` 时 Chromium 默认把定时器压到几乎不触发；收着也要跑（跟随/轮询）必须 `backgroundThrottling: false`。
11. **初始收起状态要自己置位**：窗口建好不会自动进「收起」，`createWindow()` 里必须 `hidden = true` 并放到屏幕外，否则第一次 `Ctrl+Shift+L` 会把「显示」当「收起」。
12. **没有 0.3 兼容**：旧状态目录不读、不迁移，旧外壳不自动回收。留着兼容代码只会越拖越像史山。
13. **窗口自己弹回来** = 有人在反复打 `/toggle`，`toggle.log` 里点名。
14. **全局热键改不了、只能“重注册”**：`globalShortcut` 没有 `update`，必须先 `unregister(旧)` 再 `register(新)`；新组合失败时按「上一个能用的 → 默认值」兜底，否则用户彻底失去呼出窗口的手段。结果要写盘（`hotkey.json`），不然“按了没反应”完全看不出原因。
15. **`globalShortcut` 在 OS 层截键**：注册着的组合，页面/其它程序都收不到。所以设置页录制时必须先让外壳卸掉（`hotkey.pause`），否则按当前组合既录不到、还会把侧栏叫出来抢焦点、录制态假死。
16. **“值没变”不等于“不用处理”**：注册失败后用户原样再保存一遍是常态，外壳若只比较 `hotkey` 的值就会永远停在失败态。按 `shell.json` 的 mtime 判断“文件被改过”，才能重试。
17. **软固定（hold）会泄漏**：工具条展开时置 `holdOpen`，如果窗口被热键收起而页面没收到 `visibilitychange`，窗口就再也不自动收起。`hideWindow()` 里必须强制复位，页面侧也要在卸载/`document.hidden` 时释放。
18. **preload 的改动 HMR 带不过去**：热替换可能先于新 preload 生效。用到新 API 的组件必须在 `ready === false` 时整块不渲染，否则表现就是“按钮在、点了没反应”。
19. **`shell.overlay` 里用 `position: fixed` 之前先看祖先有没有 `transform`**：有的话 fixed 会退化成相对那个祖先定位，现象是“工具条跑到页面中间去”。
20. **窗口没有标题栏，也就没有真正的窗口按钮区**：右上角早被 DSH 自己占了（`conversation.session.header.corner` 是右侧栏展开按钮，`utilities` 里是 `⋯` 菜单），所以窗口级控件只能自己画浮层；放在头部标题行的空白处，别去挤两侧。
21. **两个窗口不是同一个进程，连 localStorage 都不通**：主窗口和侧栏是两个 Electron 应用（不同 userData、不同 origin 存储）。任何「主窗口 → 侧栏」的传递只能走「宿主路由 → 状态文件 → 外壳 IPC」这一条链，BroadcastChannel、storage 事件、`postMessage` 全部无效。
22. **侧栏宽度 ≥ 768 时右栏会变成分栏而不是全屏**：DSH 的规则是 `autoFullscreen = viewportWidth < 768`（`ui-sidebar-right/src/client/shell/SidebarRight.tsx`）。默认 460 必然全屏，把宽度调到 900 就变成「聊天 + 预览」挤在一个窗口里 —— 这是宽度设置和这个功能的隐性耦合。
23. **热路径上不要判断「外壳在不在」**：`isOurShell` 为了防误杀（pid 复用 + 桌宠也跑 electron.exe）会同步起 `powershell.exe Get-CimInstance` 查命令行，**实测 0.55 秒，而且 `execFileSync` 阻塞宿主事件循环**；它只该出现在「真要 taskkill」和「真要从头起一个外壳」的冷路径上。0.5.7 的第一版为了「没启动就顺手拉起」在右键路由里调了 `startShell()`，等于每点一次卡半秒、整机还顿一下。**最后一版直接取消了自动拉起**：不判断、不启动、不报错，没在跑就当成这次点击没发生 —— 比任何廉价探测都省事。
24. **模块级 `disposed` 必须在新一次 apply 里复位**：插件「禁用再启用」是在同一个宿主进程里重新 apply，ESM 模块还是缓存的那一份；不复位的话新实例的启动路径会被上一次卸载留下的闸门全部挡住（现象：重新启用后侧栏永远不出现，日志里 `autostart skipped: disposed`）。配合 `applyGeneration` 代次判断，旧实例的 dispose 才不会误杀新一代拉起的外壳。
25. **「本宿主拉起的外壳」和「上个宿主留下的外壳」要分开处理**：前者手上有 `ChildProcess` 句柄，`kill()` 微秒级；后者只能读 `shell.pid` + 命令行校验，那条路很贵。`stopShell()` 先看句柄，句柄不在才走冷路径 —— 不要为了图省事每次都读 pid 文件。

---

## 15. 变更记录

| 日期 | 内容 |
|---|---|
| 2026-12-01 | 初版：路由 + Edge 外壳 + 拖拽抽屉；设置页空白问题未解决 |
| 2026-12-02 上午 | 定位并修复设置页空白（`jsx` 传 `null`）；设置页重写为真控件；新增 `/restart` |
| 2026-12-02 中午 | 修复「点别处收不起来」：`focus.ps1`（AttachThreadInput 切前台）+ 250ms 前台轮询；状态机修复动画期丢 blur |
| 2026-12-02 中午 | 新增「跟随主窗口切换对话」：`active-session` 路由 + preload 角色标记 + 设置项 |
| 2026-12-02 下午 | 默认取消置顶（靠焦点自然在最前）；新增「窗口置顶」开关（保存即生效，外壳 500ms 轮询）；不置顶且失焦时热键改为「先提到前面」 |
| 2026-12-02 晚 | 生命周期跟 DSH 走：外壳盯宿主进程（`--owner-pid`，缺省 `process.ppid`），DSH 退出后 1s 内自退并清掉 `shell.pid`；不再留下连不上旧地址的死窗口 |
| 2026-12-02 晚 | 侧栏窗口禁掉系统通知（拒绝该会话 `notifications` 权限），消除主窗口 + 侧栏各弹一遍 |
| 2026-12-02 深夜 | 外壳不再依赖包外的 `dsh-shell`：`shell/` 随包分发、按包内相对路径定位；Electron 改为「环境变量 → 自己的版本目录 → 复用 dsh-pet 的（只读）→ 懒下载」，新增 `/runtime` 与 `/runtime/install`，设置页加「窗口运行时」一行 |
| 2026-12-03 | **0.4.0**：包名改 `dsh-side-window`（模块 id / patch / 包名三处一致）；状态目录迁到 `$DSH_HOME\side-window\state`；除 `/toggle` 外全部路由要登录；杀进程前验命令行；删抽屉代码与 `/drawer`；`os: win32` + 非 Windows 静默退出 |
| 2026-12-03 下午 | 清理：删 `drawer.ps1`、Edge 应用模式（`/open`）、`/url`、`/shell`、无用包装；`hideDrawer/showDrawer` → `hideWindow/showWindow`；路由前缀统一 `/dsh-side-window/*`、日志标签 `[dsh-side-window]`；客户端删掉自带 `DEFAULTS`，默认值只留宿主一份；桌宠菜单补丁同步改路径 |
| 2026-12-03 傍晚 | **0.4.1**：外壳启动即收起（屏幕外 + `show:false` + `backgroundThrottling:false`），启动不再弹窗抢焦点；删除「隐藏右侧栏」（`hideSidebars`，靠猜类名注入 CSS）；`enabled` 不再按「配置文件是否存在」判老用户（会翻转默认值）；外壳不再写 `shell.json` |
| 2026-12-03 晚 | **0.4.2**：目录改名 `dsh-sidebar` → `dsh-side-window`（profile `link:` / 两处 lock / junction 同步，设置页槽位 id 一起改）；**删除全部 0.3 兼容代码**（`LEGACY_FLAG_DIR`、`shell.json` 迁移、`closeLegacyShell`）；文档合并为这一份 |
| 2026-12-03 深夜 | **0.5.0**：新增「呼出快捷键」设置项（`hotkey`，默认 `Ctrl+Shift+L`）：设置页录制物理键位 → 宿主 `normalizeHotkey` 校验（只放行 Ctrl/Alt/Shift，非法值 400 且不落盘、`GET` 把坏值折回默认并写回文件）→ 外壳按 `shell.json` 的 mtime 热切换（失败按「上一个能用的 → 默认值」兜底，一个好不了就换下一个；结果写 `hotkey.json`，经 `/runtime` 透传到设置页红字）；录制期间走新增的 `/hotkey-pause` 让外壳临时卸掉热键（`hotkey.pause`，2 分钟兜底），否则按当前组合录不到还把侧栏叫出来抢焦点；`watchAlwaysOnTop` 更名为 `watchLiveSettings`（同一拍处理置顶与热键） |
| 2026-12-03 深夜 | **0.5.1**：取消外壳的着色层 —— `injectStyle()` 不再给 `body` 刷 `rgba(24,24,28,α)`，只保留「清掉 html/body/#root 背景 + 滚动条」，窗口真正由页面/换肤插件决定透出什么；删除设置里的「背景不透明度」（`opacity`）与控制它的滑块。旧 `shell.json` 里残留的 `opacity` 字段不再读取（合并写回不会清理旧字段，无害） |
| 2026-12-03 深夜 | **0.5.2**：新增隐藏配置 `bgAlpha`（1 = 不透明，暂无界面）：侧栏窗口把 `body` 上的 `--dsw-alias-bg-base` 换成同色 rgba，实现"只透画布"；踩坑记录见 §9（必须写 body、第三方画布层不归我们管）。实验期间"替 `dsh-ui-appearance` 清背景"的那段已回退 |
| 2026-12-03 深夜 | **0.5.3**：`bgAlpha` 进设置页（「画布不透明度」40%–100%，拖动即自动保存，侧栏 1 秒轮询跟上；宿主夹紧范围、非法值 400、`GET` 把坏值折回 100%）；侧栏轮询从 3 秒改 1 秒 |
| 2026-12-03 深夜 | **0.5.4**：新增「强制隐藏第三方背景层」（`forceTransparentLayers`，默认关）：按结构识别 body 上铺满窗口的负层级背景层并 `display:none`，开关即时生效、关闭即恢复；实测命中 `#dsh-wallpaper-engine-layer`/`.we-scrim` 与一个无名的 `div z=-1` |
| 2026-12-04 凌晨 | **0.5.5**：把 0.5.4 的「强制隐藏」改成「**调透明度**」（按 `bgAlpha` 设 `opacity`，不删元素）：壁纸保留、只是变淡，桌面透出来；开关改名「第三方背景层也变透明」 |
| 2026-12-04 晚 | **0.5.6**：新增顶部工具条（`shell.overlay`，只在侧栏窗口渲染）：把手是一道扁平 ∧、底色全透明，点开翻成 ∨ 并摊开「固定 / 退出」；展开即**软固定**（`holdOpen`），关闭只有再点把手和点外面（**不接管 Esc**）。`pinned` 只活在外壳内存：不自动收起 + 置顶；置顶改为派生值 `effectiveTop()`，`watchLiveSettings` 不再直接写 `topMost`；收起时强制复位 `holdOpen`。通道走 preload `contextBridge` + `ipcMain.handle`（`pin:get/set`、`hold:set`、`hide`，全部校验 `event.sender`），改固定后广播回页面校正按钮状态 |
| 2026-12-04 深夜 | **0.5.7**：新增「右键 → 在侧边窗口打开」，覆盖两类 target：`file`（@文件 chip、工具行、交付物、预览标题）与 `url`（Markdown 链接、web 工具行）。点击 → `POST /open-resource` → 宿主写 `open.json` → 外壳 120ms 拍子读到就滑出窗口并 `webContents.send` 请求 → 侧栏页面（必要时先 `uiWorkspace.openSession`）走 `sidebarRight.openResource`（文件）或 `openTabIn(sessionId, 'browser', …)`（链接）。侧栏宽 460 < 768，右栏自动全屏，所以内容铺满侧栏窗口、主窗口一点不占。**外壳没在跑时不做任何事**：不判断、不拉起、不报错，点击等于没发生（第一版曾为了「顺手拉起」在热路径上调 `startShell()`，把 `isOurShell` 的 0.55 秒同步 powershell 查询带进了每次点击，既慢又阻塞宿主事件循环；后来加的 30ms 拍子和 `shell.alive` 心跳也一并删掉了，重新回到「零新增定时器」） |
| 2026-12-05 | **0.5.8**：生命周期对齐 dsh-pet。① **插件卸载清理**：`ctx.effect` 里在禁用 / 卸载 / 重载时直接关外壳（`plugin disposed; shell stopped`）；`disposed` 闸门挡住 Electron 下载完成、启动重试、排队重启这些「续命」路径；`applyGeneration` 代次保证旧实例的 dispose 不会误杀新一代拉起的外壳。② **句柄直杀**：`spawn` 时存下 `ChildProcess`，`stopShell()` 先看句柄，停止路径不再同步跑 450ms 的 `Get-CimInstance`；只有跨宿主遗留的外壳才走 pid + 命令行冷路径。③ **去掉 `detached: true`**：外壳落进宿主 job 对象，Windows 上多一层内核兜底（owner 轮询保留为 POSIX / 失效时的退路）。④ **`/restart` 串行队列**：连点「保存并重启」只跑一次，不会撞出两个外壳。⑤ **owner 轮询保持 1s**：`kill(pid,0)` 实测 1.3µs/次，没有优化的必要。**未做** `stopAndWait`：重启仍是「kill + sleep 400ms」 |

---

## 16. 下一轮待办

**已知问题（按优先级）**

1. Electron 下载只有“下载中”，没有百分比/速度，也没有超时/卡死检测；真卡住只能重启 DSH。
2. `enabled` 只在下一次 DSH 启动生效，不能即时开/关。
3. 重启外壳固定 `sleep 400ms`：旧进程还没死干净就起新的，慢机器上可能短暂双窗口。
4. 跟随依赖 `localStorage['dsh.sessions.current']` 这个 DSH 内部键（**已决定：先保留**，DSH 真改了再说；失效是静默的）。
5. 默认值仍有三处（宿主 / 外壳 fallback / 客户端渲染兜底），建议收敛到宿主唯一来源。
6. `/toggle` 无身份校验（**已决定：不改**。端口每次随机，只有本机主动扫端口的程序能碰到，影响只是开合窗口）。
7. 顶部工具条还没验证「没开对话时」的表现：把手和会话标题在同一行，长标题可能压到；浮层坐标是按 460px 调的，改宽度后要复看。
8. 「退出」目前是**收起窗口**（热键可召回），不是结束外壳进程；要不要改没定。
9. 工具条里只有两个按钮，若要加（跟随主窗口 / 重启外壳 / 调透明度）得先定状态同步方式（现在 pin 走 IPC，其余只能走 `/config` 轮询）。

**发布元数据（B 组）**

- 去 `private`，补 `license` / `repository` / `homepage` / `keywords`
- `locale/en.json` + `locale/zh.json`（`meta.title` / `meta.description`，写清 Windows only、首次下 138 MiB、第二个页面会再跑一份客户端插件）
- `icon.svg`（≤256 KiB）+ `exports["./icon"]`；`docs/DETAIL.md` + 一张 640×300 图
- **对外 README**（安装/用法/限制）——发布时要单独写一份，不能直接把本文丢上去
- `engines.dsh` 或 `dsh.compatibility.dshReleases`（实测 0.2.2-rc.5）

**外部动作（C 组，只有作者能做）**

- GitHub 仓库 + `dsh-plugin` topic（**创建满 1 天才过审，越早建越好**）
- npm 账号 + `npm publish`
- 给 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 提一个 `data/plugins/<owner>__<name>.yml`（字段：`url` / `name` / `category` / `description.en`、`description.zh`）

---

## 17. 风险与注意事项

- **没有版本控制**：这个目录目前不是 git 仓库。定稿后应该 `git init` + 首个提交，否则改坏了没有对照。
- **桌宠菜单是打在 dsh-pet 里的补丁**：`node_modules\dsh-pet\runtime\electron-helper\sprite\menu.js` 的「侧栏」项调 `/dsh-side-window/toggle`。dsh-pet 升级或重装会覆盖这个文件，需要重新打（补丁只有一行 URL + 一行注释）。改之前先备份该文件。
- **没有 0.3 兼容**：旧状态目录不读、旧外壳不回收。从 0.3 过来要手动关掉旧窗口、重设一次。
- **旧外壳代码仍在** `E:\deepseek work\dsh-shell\`（未删除），但已经没有任何代码会自动回收它。
- **改目录名/包名**：见第 7 节的五处 + profile 两处 lock + junction，漏一处就是设置页空白或模块加载失败。

---

## 18. 接手后 10 分钟检查清单

```powershell
$node = 'C:\Users\<user>\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
cd 'E:\deepseek work\dsh-side-window'

# 1) 目录/包名/模块 id 三处一致
Select-String -Path index.js,client.js -Pattern "dsh-side-window" | Select-Object -First 3
Get-Content package.json | Select-String '"name"'

# 2) profile 链接指对了、junction 能读到文件
Get-Item "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-side-window" -Force | Select-Object Target

# 3) 三个 JS 语法通过
& $node --check index.js; & $node --check client.js; & $node --check shell\main.js

# 4) 外壳在跑、日志最后一行是什么
Get-Content "$env:USERPROFILE\.dsh\side-window\state\shell.log" -Tail 5

# 5) 状态目录里没有 BOM（首字节应是 0x7B，即 { ）
[System.IO.File]::ReadAllBytes("$env:USERPROFILE\.dsh\side-window\state\shell.json")[0] -eq 0x7B

# 6) 工具条 / 固定相关的日志（最近几条）
Select-String -Path "$env:USERPROFILE\.dsh\side-window\state\shell.log" -Pattern "pinned ->|hold ->|pinned overrides" | Select-Object -Last 5

# 7) 「在侧边窗口打开」整条链（三条日志各一处，缺哪条就断在哪）
Select-String -Path "$env:USERPROFILE\.dsh\side-window\state\shell.log" -Pattern "open request #|opened in side window" | Select-Object -Last 5
Get-Content "$env:USERPROFILE\.dsh\side-window\state\open.json" -ErrorAction SilentlyContinue

# 8) 插件卸载清理：在设置里禁用再启用本插件，外壳应在 1 秒内消失、启用后重新出现
#    （DSH 终端里应有 plugin disposed; shell stopped 与 autostart ok 两条；没有第二条就是踩了坑 24）
```

---

## 19. 右键「在侧边窗口打开」（0.5.7）

**要解决的问题**：点对话里的文件会打开主窗口右栏，把聊天挤窄；点链接也一样。想让它们跑到贴边那个小窗口里去。

**做法的关键事实**（都是 DSH 自己的规则，我们没改它）：

- 右键菜单是一等公民扩展点，两类 target 各注册一次就覆盖全站：
  - `target: 'file'`：`@文件` chip、工具行（读/改/office）、交付物卡片、预览标题栏 → `openResource(dsh-resource://file/session/<sid>/<path>)`；
  - `target: 'url'`：消息里的 Markdown 链接（`ChatView.tsx` 把 `[x](url)` 归到 `kind: 'url'`）、web 工具行的链接 → `openTabIn(sessionId, 'browser', { params: { url } })`，就是 DSH 自己「在侧边栏打开」用的那个 tab 类型，只是开在这个窗口里。
- **侧栏窗口宽 460 < 768，右栏自动全屏**（`autoFullscreen = viewportWidth < 768`），所以内容铺满侧栏窗口，不跟聊天抢地方。

**链路**（实测约 0.35 秒到窗口滑出，其中 278ms 是共用的滑出动画）：

```
主窗口 右键「在侧边窗口打开」
  └─ POST /dsh-side-window/open-resource { address | url, sessionId, line? }
       └─ 宿主校验 → 写 state/open.json（不判断外壳在不在，也不拉起它）
            └─ 外壳 120ms 那一拍看到 mtime 变了
                 ├─ 收起状态 → showWindow('open-resource')（走原来的贴边滑出）
                 └─ webContents.send('dsh-side-window:open', entry) ── preload ──> 页面
                      └─ 需要切对话就先 uiWorkspace.openSession(sessionId)
                           ├─ 文件 → ctx.sidebarRight.openResource(address, { params: { line } })
                           └─ 链接 → ctx.sidebarRight.openTabIn(sessionId, 'browser', { params: { url } })
                                └─ 460px → 右栏自动全屏 → 内容铺满侧栏窗口
```

**为什么是「状态文件 + 外壳 IPC」而不是别的**：

| 方案 | 为什么不选 |
|---|---|
| 页面直接开两条窗口之间的通道 | 两个窗口是两个 Electron 应用（不同进程、不同 profile），localStorage / BroadcastChannel / postMessage 全不通 |
| 侧栏页面轮询宿主 | 要多一条常驻轮询；现在这条链**复用外壳已有的 120ms 开合节拍**，点击时只多一个 POST |
| 长轮询 / SSE | 效果一样但要多维护一条长连接；除非以后要推更多东西，否则不值当 |
| 主窗口直接 `window.open` 一个预览页面 | 要自己重做预览（markdown/代码/PDF/Excel/图片），而且拿不到 Session 的读权限 |

**外壳没在跑时**：什么也不做。宿主只把请求写进 `open.json`，不判断外壳在不在、也不拉起它；没有进程去读那个文件，于是这次点击等于没发生 —— **不弹提示、不报错、不启动**。页面侧留了一次 `takePendingOpen()`，只用在「外壳刚起来、页面还没装好监听」的那一两秒。

**行为细节**：

- 只在**主窗口**注册菜单项（侧栏窗口里注册没意义，`isSidebarWindow()` 直接跳过）。
- 地址由客户端自己拼（`fileResourceAddress`），不引 `@deepseek-ai/dsh-util-workspace-path`：格式是稳定公开字面量，少一个版本耦合。已和 DSH 的 `fileAddressFor` 逐例比对过（绝对路径、反斜杠、`#`/`?`/空格/中文、`./` 前缀、相对路径全一致）。
- 宿主放行两种：`dsh-resource://file/` 开头的地址，或链接的 href **原样**（只查长度和控制字符）。**不要**再按协议过滤一遍 —— DSH 已经把本地文件链接归到 `file` 目标了，剩下给 `url` 的就是它认定要当链接打开的东西；按 `http(s)` 过滤会让本地路径链接被 400 掉、而客户端是静默的，表现就是「菜单点了没反应」（0.5.7 踩过）。
- **外壳的 `readOpenRequest()` 必须同时认 `address` 和 `url`**：早期版本只认 `address`，链接请求会被静默丢掉，现象和上一条一模一样（0.5.7 踩过，两层同时中）。
- 文件不属于侧栏当前对话时**先切过去再开**，否则 tab 会挂到别的 Session 的停靠面上。
- 请求是一次性的：外壳内存里最多留 8 秒（给页面来取），过期丢弃；`open.json` 本身不清理，也没有「多久算旧」的判断 —— 没有外壳时它就是一份没人读的文件。

**已知取舍**：

- 只做了 `file` 和 `url` 两类。目录（`directory`）、图片（`image`）没做。
- 链接用的是 DSH 自己的 `browser` tab（和主窗口那条「在侧边栏打开」同一个类型），能不能嵌进去由 DSH 那个 tab 决定，不归我们管。
- 侧栏宽度改到 ≥768 就不是全屏而是分栏了（见坑 22）。
- 预览开着时按热键收起、再呼出来，预览还在（右栏状态活在侧栏页面的 localStorage 里）；要回到对话就点右栏的折叠按钮（窄屏退出全屏会自动收起右栏）。
- 点回主窗口会因失焦收起侧栏 —— 想边看边打字就按「固定」。

**验证**：右键文件 chip / 工具行里的文件 / 交付物卡片 / 消息里的链接 → 应看到「在侧边窗口打开」（文件那条排在「打开方式」「下载」前面）。点了之后 `shell.log` 里依次出现 `open request #n -> dsh-resource://…`（或 `-> https://…`）与 `page: [dsh-side-window] opened in side window -> …` / `opened link in side window -> …`，主窗口右栏不动、侧栏窗口滑出并显示内容。

**延迟拆解（0.5.7 实测，5 次点击的日志）**：

| 环节 | 实测 | 处理 |
|---|---|---|
| 宿主 `isOurShell()`（同步 powershell 查命令行） | **552ms**，且阻塞宿主事件循环 | **从这条路上拿掉了**：路由里不再判断外壳在不在，也不再拉起它（见坑 23） |
| 外壳轮询量化 | 0–120ms（均 60） | 没动。可以换成 30ms 或 `fs.watch`，但要新加定时器，不值 |
| IPC + 页面 `openResource()` | **11ms** | 不用动 |
| 滑出动画（14 步 × 12ms） | **278ms** | 属于所有呼出路径共用的手感，没动 |
| 预览自身渲染（挂 tab + 取字节 + 高亮） | 未测 | —— |

现在从点击到窗口滑出约 **0.35 秒**（60 + 5 + 11 + 278），**没有新增任何定时器**：请求文件挂在原有的 120ms 开合拍子上。
