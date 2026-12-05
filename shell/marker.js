/**
 * 侧栏窗口的标记 preload。
 *
 * 主 DSH 窗口和侧栏窗口加载的是同一个页面、同一个源，靠 URL 或 localStorage 都分不出来
 * （token 还会在启动后被页面从地址栏抹掉）。这里用 preload 在页面脚本之前注入一个只读标记，
 * 页面里的插件据此判断「我这一侧是不是侧栏」：
 *   - 侧栏窗口：跟随主窗口切换对话；
 *   - 主窗口：只上报自己的当前对话，不跟随。
 *
 * 除了标记，这里还给页面一条到外壳的窄通道（只有侧栏窗口有）：
 *   - 固定（pin）：不自动收起 + 置顶，状态只活在外壳内存里；
 *   - 软固定（hold）：顶部工具条展开期间别收起窗口，收起工具条即释放；
 *   - 收起（hide）：工具条上的「退出」，等于按热键收起，可再叫回来。
 * 通道走 ipcRenderer，所以是即时的，不用像设置那样靠 500ms 轮询文件。
 */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('__dshSidebar', {
  marker: true,
  getPinned: () => ipcRenderer.invoke('dsh-side-window:pin:get'),
  setPinned: (on) => ipcRenderer.invoke('dsh-side-window:pin:set', on === true),
  // 外壳改动固定状态后广播回来，页面据此校正按钮（比如别的地方把它取消了）
  onPinnedChange: (callback) => {
    const handler = (_event, on) => callback(on === true)
    ipcRenderer.on('dsh-side-window:pin', handler)
    return () => ipcRenderer.removeListener('dsh-side-window:pin', handler)
  },
  setHold: (on) => ipcRenderer.invoke('dsh-side-window:hold:set', on === true),
  hide: () => ipcRenderer.invoke('dsh-side-window:hide'),
  // 主窗口右键「在侧栏窗口打开」：宿主把地址转过来，外壳在这里转给页面。
  // 页面还没装好监听时先存在外壳内存里，页面启动后自己调 takePendingOpen() 取一次。
  onOpenResource: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('dsh-side-window:open', handler)
    return () => ipcRenderer.removeListener('dsh-side-window:open', handler)
  },
  takePendingOpen: () => ipcRenderer.invoke('dsh-side-window:open:take'),
})
