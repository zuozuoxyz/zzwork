// IPC 总注册：各服务挂到 zz:<domain>:<method> 频道
const store = require('../services/store')
const secrets = require('../services/secrets')
const dialog = require('../services/dialog')
const fsService = require('../services/fs')
const env = require('../services/env')
const mcp = require('../services/mcp')
const chat = require('../services/chat')
const inbox = require('../services/inbox')
const proactive = require('../services/proactive')
const board = require('../services/board')
const terminal = require('../services/terminal')
const lsp = require('../services/lsp')
const featuremap = require('../services/featuremap')
const notes = require('../services/notes')
const update = require('../services/update')
const share = require('../services/share')
const auth = require('../services/auth')
const onboard = require('../services/onboard')
const orchestrator = require('../services/orchestrator')
const browser = require('../services/browser')
const shareRelay = require('../services/shareRelay')
const backup = require('../services/backup')
const { clipboard, nativeImage, protocol } = require('electron')

// core/agentRunner 不能直接 require main/services（打包后相对路径失效），由主进程注入远程文件实现
require('../../core/remoteBridge').setRemoteFs(require('../services/remotefs'))

function registerAll(ipcMain, getWin) {
  store.register(ipcMain)
  secrets.register(ipcMain)
  dialog.register(ipcMain)
  fsService.register(ipcMain, getWin)
  fsService.registerProtocol(protocol)
  env.register(ipcMain)
  mcp.register(ipcMain)
  chat.register(ipcMain, getWin)
  inbox.register(ipcMain)
  proactive.register(ipcMain)
  board.register(ipcMain)
  terminal.register(ipcMain, getWin)
  lsp.register(ipcMain)
  featuremap.register(ipcMain)
  notes.register(ipcMain)
  update.register(ipcMain)
  share.register(ipcMain)
  auth.register(ipcMain, getWin)
  onboard.register(ipcMain)
  orchestrator.register(ipcMain)
  browser.register(ipcMain, getWin)
  shareRelay.register(ipcMain)
  backup.register(ipcMain, getWin)
  // 复制聊天里的图片到系统剪贴板
  ipcMain.handle('zz:app:copyImage', (_e, p) => {
    const url = String((p && p.dataUrl) || '')
    if (!/^data:image\//.test(url)) return false
    const img = nativeImage.createFromDataURL(url)
    if (!img || img.isEmpty()) return false
    clipboard.writeImage(img)
    return true
  })
}

module.exports = { registerAll }
