const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('zzwork', {
  version: process.versions.electron,
  platform: process.platform,
  testMode: process.env.ZZWORK_TEST_AUTOCONFIRM === '1',
  invoke: (domain, method, payload) => ipcRenderer.invoke(`zz:${domain}:${method}`, payload),
  // 从系统拖入的文件：Electron 32+ 不再暴露 File.path，需经 webUtils 取真实路径
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || '' } catch { return '' }
  },
  on: (channel, cb) => {
    const listener = (_event, data) => cb(data)
    ipcRenderer.on(`zz:${channel}`, listener)
    return () => ipcRenderer.removeListener(`zz:${channel}`, listener)
  }
})
