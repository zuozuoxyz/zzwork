// 版本更新：查内部分发页（public-report /zzwork/<平台>）的最新安装包 → 下载 → 交给系统 shell 启动安装程序
const { app, net, shell, BrowserWindow } = require('electron')
const path = require('path')
const fs = require('fs')

// 内部分发页：按平台列出可下载的安装包（报告页），从页面链接解析最新版本与资产
const BASE = 'https://public-report.nioint.com'
const PLATFORM_PAGE = {
  win32: BASE + '/zzwork/windows',
  darwin: BASE + '/zzwork/mac',
  linux: BASE + '/zzwork/linux'
}
const CHECK_TIMEOUT = 7000

let info = null
let seq = 0
let downloading = false
let percent = 0

function broadcast(payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('zz:update:event', payload)
  }
}

function parseVersion(s) {
  const m = String(s || '').match(/(\d+(?:\.\d+)*)/)
  return m ? m[1] : ''
}

function cmpVersion(a, b) {
  const pa = String(a).split('.').map(Number)
  const pb = String(b).split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0
    const y = pb[i] || 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

function pageUrlForPlatform() {
  return PLATFORM_PAGE[process.platform] || BASE + '/zzwork/linux'
}

function fetchText(url) {
  return new Promise((resolve, reject) => {
    let settled = false
    const req = net.request({ method: 'GET', url })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { req.abort() } catch {}
      reject(new Error('检查更新超时'))
    }, CHECK_TIMEOUT)
    const finish = (err, text) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(text)
    }
    req.on('response', (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        return finish(new Error('HTTP ' + res.statusCode))
      }
      let data = ''
      res.setEncoding && res.setEncoding('utf8')
      res.on('data', (c) => { data += c })
      res.on('end', () => finish(null, data))
      res.on('error', (e) => finish(e))
    })
    req.on('error', (e) => finish(e))
    req.end()
  })
}

function parseAssets(html, pageUrl) {
  const out = []
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  let m
  while ((m = re.exec(String(html || '')))) {
    const href = m[1]
    const name = String(m[2] || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim()
    const version = parseVersion(name) || parseVersion(href)
    if (!version) continue
    let url = href
    try { url = new URL(href, pageUrl).toString() } catch {}
    out.push({ name, url, version })
  }
  return out
}

function assetScore(asset) {
  const n = String(asset.name || '').toLowerCase()
  if (process.platform === 'win32') {
    if (n.endsWith('-setup.exe')) return 100
    if (n.endsWith('.exe') && !n.includes('portable')) return 80
    if (n.endsWith('.exe')) return 40
    return 0
  }
  if (process.platform === 'darwin') {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
    if (n.endsWith('.dmg') && n.includes(arch)) return 100
    if (n.endsWith('.dmg')) {
      // 页面只有另一种架构时不要误下（如 x64 机器下 arm64 包）
      if (/-(arm64|x64|x86_64)\.dmg$/i.test(n)) return 0
      return 60
    }
    if (n.endsWith('.zip') && n.includes(arch)) return 30
    return 0
  }
  if (n.endsWith('.appimage')) return 100
  if (n.endsWith('.deb')) return 80
  if (n.endsWith('.tar.gz')) return 60
  return 0
}

function pickBestAsset(assets) {
  const valid = (assets || []).filter((a) => assetScore(a) > 0)
  if (!valid.length) return null
  valid.sort((a, b) => cmpVersion(b.version, a.version) || assetScore(b) - assetScore(a))
  return valid[0]
}

async function check(payload) {
  const current = app.getVersion()
  const my = ++seq
  const pageUrl = pageUrlForPlatform()
  let version = payload && payload.latest ? parseVersion(payload.latest) : ''
  let asset = null
  let error = ''
  try {
    const html = await fetchText(pageUrl)
    const all = parseAssets(html, pageUrl).filter((a) => assetScore(a) > 0)
    if (!version && all.length) {
      version = all.reduce((best, a) => cmpVersion(a.version, best) > 0 ? a.version : best, all[0].version)
    }
    const same = version ? all.filter((a) => a.version === version) : all
    asset = pickBestAsset(same)
    if (!version && asset) version = asset.version
  } catch (e) {
    error = String((e && e.message) || e)
  }
  const res = {
    current,
    latest: version ? 'v' + version : '',
    version,
    hasUpdate: !!version && !error && cmpVersion(version, current) > 0,
    error,
    assetUrl: asset ? asset.url : '',
    assetName: asset ? asset.name : '',
    pageUrl
  }
  if (my === seq) {
    info = res
    broadcast({ type: 'status', ...res })
  }
  return res
}

function download(url, file) {
  return new Promise((resolve, reject) => {
    const req = net.request({ method: 'GET', url })
    req.setHeader('User-Agent', 'zzwork-updater')
    let last = -1
    req.on('response', (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        reject(new Error('HTTP ' + res.statusCode))
        return
      }
      const total = Number(res.headers['content-length'] || 0)
      let received = 0
      let done = false
      const out = fs.createWriteStream(file)
      const fail = (e) => {
        if (done) return
        done = true
        out.destroy()
        reject(e)
      }
      res.on('data', (chunk) => {
        received += chunk.length
        if (!total) return
        const pct = Math.min(99, Math.floor((received * 100) / total))
        if (pct === last) return
        last = pct
        percent = pct
        broadcast({ type: 'progress', percent: pct, version: info && info.version })
      })
      res.on('error', fail)
      res.on('aborted', () => fail(new Error('下载中断')))
      res.pipe(out)
      out.on('error', fail)
      out.on('finish', () => {
        if (done) return
        // 连接中途断开时 content-length 与实际写入不符，避免把残缺安装包当成功
        if (total && received !== total) return fail(new Error(`安装包不完整（${received}/${total}）`))
        done = true
        out.close(() => {
          percent = 100
          broadcast({ type: 'progress', percent: 100, version: info && info.version })
          resolve()
        })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

async function installWin(setup) {
  // 关键：安装包必须由「不属于 zzwork 进程树」的方式启动。
  // 之前用 detached powershell 拉起安装包，但本进程退出时整棵子进程树会被回收，
  // 在 powershell 真正执行 Start-Process 之前就跟着退出（杀软拖慢 powershell 启动时更明显），
  // 表现就是「下载完自动关闭后什么都不发生」。改由系统 shell(ShellExecute) 启动安装包，
  // 让安装程序立刻、独立地跑起来，再退出本进程让出文件锁。
  // 安装器是 assisted 安装（electron-builder oneClick:false），安装完成后会自动拉起新版本。
  const err = await shell.openPath(setup).catch((e) => String((e && e.message) || e))
  if (err) {
    broadcast({ type: 'error', message: '启动安装程序失败：' + err })
    return false
  }
  // 先让安装窗口弹出，再退出以释放文件锁；避免「应用关了但安装器还没起来」的观感
  // 更新重启不弹退出确认，直接放行关闭拦截
  setTimeout(() => { try { require('../lifecycle').allowQuit(); app.quit() } catch {} }, 1200)
  return true
}

async function install() {
  if (downloading) return { ok: false, reason: 'busy' }
  if (!info || !info.hasUpdate) return { ok: false, reason: 'latest' }
  if (!app.isPackaged) return { ok: false, reason: 'dev' }
  // Linux 暂无稳定的静默自更新通道：打开当前平台的下载页由用户下载替换
  if (process.platform === 'linux') {
    try { await shell.openExternal(info.assetUrl || info.pageUrl || pageUrlForPlatform()) } catch {}
    return { ok: false, reason: 'linux', message: '已在浏览器打开下载页，请下载新版安装包替换后重启' }
  }
  const version = info.version
  const url = info.assetUrl
  const asset = info.assetName || path.basename(String(url || '')) || ('zzwork-' + version)
  if (!url) {
    const message = '未找到适配当前平台的升级包，请打开下载页手动下载'
    broadcast({ type: 'error', message })
    return { ok: false, reason: 'asset', message }
  }
  const dir = path.join(app.getPath('temp'), 'zzwork-update', 'v' + version)
  const file = path.join(dir, asset)
  downloading = true
  percent = 0
  broadcast({ type: 'progress', percent: 0, version })
  try {
    fs.mkdirSync(dir, { recursive: true })
    await download(url, file)
  } catch (e) {
    downloading = false
    const message = '下载升级包失败：' + String((e && e.message) || e)
    broadcast({ type: 'error', message })
    return { ok: false, reason: 'download', message }
  }
  downloading = false
  if (process.platform === 'win32') {
    broadcast({ type: 'installing', version })
    const ok = await installWin(file)
    if (!ok) return { ok: false, reason: 'install', message: '启动安装程序失败' }
  } else {
    // macOS 未签名，无法静默替换：挂载 dmg 让用户拖入「应用程序」
    try { await shell.openPath(file) } catch {}
    broadcast({ type: 'manual', version, file })
  }
  return { ok: true, version }
}

module.exports = {
  register(ipcMain) {
    ipcMain.handle('zz:update:check', (_e, p) => check(p || {}))
    ipcMain.handle('zz:update:install', () => install())
    ipcMain.handle('zz:update:version', () => app.getVersion())
  }
}
