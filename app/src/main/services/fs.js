// 任务目录文件操作：所有写操作必须落在某个任务根目录内
const fs = require('fs')
const path = require('path')
const { shell } = require('electron')
const { taskRoots } = require('./store')
const remotefs = require('./remotefs')
const { parseRemotePath } = require('../../core/envs')

function insideTaskRoot(target) {
  const abs = path.resolve(target)
  const lower = abs.toLowerCase()
  return taskRoots().some((root) => {
    const r = path.resolve(root || '').toLowerCase()
    return r && (lower === r || lower.startsWith(r + path.sep))
  })
}

function assertInside(target) {
  if (!insideTaskRoot(target)) throw new Error('路径不在任务目录内: ' + target)
  return path.resolve(target)
}

// 远程路径（ssh://）前缀必须落在某个远程任务根内
function assertRemoteInside(target) {
  const rp = parseRemotePath(target)
  if (!rp) return null
  const t = String(target)
  const roots = taskRoots().filter((r) => /^ssh:\/\//i.test(String(r)))
  const hit = roots.find((r) => t === r || t.startsWith(r.replace(/\/+$/, '') + '/'))
  if (!hit) throw new Error('路径不在任务目录内: ' + target)
  return rp
}

// 拖拽复制：把源文件/文件夹复制到任务目录内的目标目录；同名自动追加 (2)、(3)…
function uniqueCopyDest(dir, src) {
  const base = path.basename(src)
  const isDir = fs.statSync(src).isDirectory()
  const ext = isDir ? '' : path.extname(base)
  const stem = ext ? base.slice(0, -ext.length) : base
  let dest = path.join(dir, base)
  let i = 2
  while (fs.existsSync(dest)) dest = path.join(dir, `${stem} (${i++})${ext}`)
  return dest
}

function copyInto(payload) {
  const destDir = assertInside(payload && payload.destDir)
  let st = null
  try { st = fs.statSync(destDir) } catch {}
  if (!st || !st.isDirectory()) throw new Error('目标目录不存在')
  const list = Array.isArray(payload && payload.paths) ? payload.paths : []
  const result = { copied: 0, failed: [] }
  for (const raw of list) {
    try {
      const src = path.resolve(String(raw || ''))
      if (!src || !fs.existsSync(src)) throw new Error('源不存在')
      if (fs.statSync(src).isDirectory() && (destDir === src || destDir.startsWith(src + path.sep))) {
        throw new Error('不能复制到自身或子目录')
      }
      const dest = uniqueCopyDest(destDir, src)
      if (fs.statSync(src).isDirectory()) fs.cpSync(src, dest, { recursive: true })
      else fs.copyFileSync(src, dest)
      result.copied++
    } catch (e) {
      result.failed.push({ path: String(raw || ''), error: e.message })
    }
  }
  return result
}

function readDir(dir) {
  const abs = assertInside(dir)
  const names = fs.readdirSync(abs, { withFileTypes: true })
    .filter((d) => d.name !== '.zztask' && d.name !== '.git')
  names.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name))
  return names.slice(0, 200).map((d) => ({ name: d.name, path: path.join(abs, d.name), dir: d.isDirectory() }))
}

// 目录选择器用：只列出子目录，允许任意绝对路径（只读，不参与写操作校验）
async function browseDirs(dir) {
  const r = parseRemotePath(dir)
  if (r) {
    const list = await remotefs.readDir(r.envId, r.remotePath)
    return list.filter((x) => x.dir)
  }
  const abs = path.resolve(dir)
  const entries = fs.readdirSync(abs, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== '.git')
  entries.sort((a, b) => a.name.localeCompare(b.name))
  return entries.slice(0, 500).map((d) => ({ name: d.name, path: path.join(abs, d.name), dir: true }))
}

// 只读打开任务目录外的文件（如「转到定义」跳进的库文件）：不走 assertInside，但仅读、不提供越界写
function readFileExternal(target) {
  const r = parseRemotePath(target)
  if (r) return remotefs.readFile(r.envId, r.remotePath)
  const abs = path.resolve(String(target))
  const st = fs.statSync(abs)
  if (st.isDirectory()) throw new Error('目标是目录，无法作为文件打开')
  if (st.size > 20 * 1024 * 1024) throw new Error('文件超过 20MB，已取消打开')
  return fs.readFileSync(abs, 'utf8')
}

// 写二进制图片（dataURL → 文件）：本地直接写；远程经 SFTP。落点必须落在任务根内
async function writeBase64File(target, dataUrl) {  const m = /^data:([^;]+);base64,([\s\S]+)$/.exec(String(dataUrl || ''))
  if (!m) throw new Error('无效的图片数据')
  const mime = m[1].toLowerCase()
  const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[mime]
  if (!ext) throw new Error('不支持的图片类型')
  const buf = Buffer.from(m[2], 'base64')
  if (buf.length > 8 * 1024 * 1024) throw new Error('图片超过 8MB')
  const r = assertRemoteInside(target)
  if (r) { await remotefs.writeBase64(r.envId, r.remotePath, buf.toString('base64')); return { size: buf.length } }
  const abs = assertInside(target)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, buf)
  return { size: buf.length }
}

const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8', '.yaml': 'text/yaml; charset=utf-8', '.yml': 'text/yaml; charset=utf-8',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.wasm': 'application/wasm', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav'
}
const PREVIEW_LIMIT = 50 * 1024 * 1024
const notFound = () => new Response('not found', { status: 404 })

// 外部 HTML/PDF 预览：用户显式打开任务目录外的文件时，只放行它所在目录的一小段 web 资源，
// 避免 zzwork-file 变成一个可读取任意本地文件的通道。仅当前进程会话有效。
const externalPreviewRoots = new Map()   // realpath(dir) -> allowedAt
const EXTERNAL_PREVIEW_EXT = new Set([
  '.html', '.htm', '.css', '.js', '.mjs', '.json', '.xml', '.svg',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.wasm',
  '.mp4', '.webm', '.mp3', '.wav', '.pdf'
])
const EXTERNAL_ROOT_LIMIT = 80

function allowExternalPreview(target) {
  const abs = path.resolve(String(target || ''))
  const st = fs.statSync(abs)
  if (!st.isFile()) throw new Error('不是文件')
  const ext = path.extname(abs).toLowerCase()
  if (ext !== '.html' && ext !== '.htm' && ext !== '.pdf') throw new Error('只有 HTML/PDF 需要外部预览授权')
  const real = fs.realpathSync(abs)
  const dir = path.dirname(real)
  externalPreviewRoots.set(dir, Date.now())
  // 限制条目数量，防止长时间运行后无限增长
  if (externalPreviewRoots.size > EXTERNAL_ROOT_LIMIT) {
    const oldest = [...externalPreviewRoots.entries()].sort((a, b) => a[1] - b[1]).slice(0, externalPreviewRoots.size - EXTERNAL_ROOT_LIMIT)
    for (const [k] of oldest) externalPreviewRoots.delete(k)
  }
  return { ok: true, root: dir }
}

function insideExternalPreviewRoot(real) {
  for (const root of externalPreviewRoots.keys()) {
    if (real === root || real.startsWith(root + path.sep)) return true
  }
  return false
}
// 跨源 iframe 里父页面读不到滚动位置：给预览的 HTML 尾部注入一段桥接脚本，
// 由子页面把 scrollY 用 postMessage 报给父页面，并接收父页面的恢复指令。
const PREVIEW_SCROLL_BRIDGE = Buffer.from(
  '<script>(function(){var r=0;function s(){r=0;try{parent.postMessage({__zzpv:1,type:"scroll",y:window.scrollY||document.documentElement.scrollTop||0},"*")}catch(e){}}' +
  'addEventListener("scroll",function(){if(!r)r=requestAnimationFrame(s)},{passive:true});' +
  'addEventListener("message",function(e){var d=e.data||{};if(d&&d.__zzpv===1&&d.type==="restore"){window.scrollTo(0,Number(d.y)||0)}});' +
  'try{parent.postMessage({__zzpv:1,type:"ready"},"*")}catch(e){}})();</script>', 'utf8')
function injectPreviewBridge(rel, buf) {
  if (!/\.html?$/i.test(rel)) return buf
  try { return Buffer.concat([buf, PREVIEW_SCROLL_BRIDGE]) } catch { return buf }
}

// HTML/PDF 预览协议：zzwork-file://local/<路径>，以便页面里的相对 css/js/图片也走同一协议正常加载。
// pathname 去掉前导 / 后按前缀路由：
//   C:/dir/a.html            本地盘（相对资源同样走本协议）
//   Users/me/dir/a.html      macOS/Linux 本地盘（前导 / 在 URL 构造时被去掉，这里补回）
//   wsl$/Ubuntu/dir/a.html   WSL（经 UNC 由本地 fs 直接读）
//   ssh/<envId>/dir/a.html   远程 SSH（经 SFTP 读原始字节）
function mimeOf(p) {
  return MIME_BY_EXT[path.extname(p).toLowerCase()] || 'application/octet-stream'
}

async function servePreviewFile(rel) {
  const headers = { 'content-type': mimeOf(rel), 'cache-control': 'no-store' }
  const ssh = /^ssh\/([^/]+)(\/.*)$/i.exec(rel)
  if (ssh) {
    let rp
    try { rp = assertRemoteInside('ssh://' + ssh[1] + ssh[2]) } catch { return new Response('forbidden', { status: 403 }) }
    try {
      const buf = await remotefs.readBuffer(rp.envId, rp.remotePath, PREVIEW_LIMIT)
      return new Response(injectPreviewBridge(rp.remotePath, buf), { headers })
    } catch (e) {
      const msg = String((e && e.message) || e)
      if (/超过|too large|limit/.test(msg)) return new Response('too large', { status: 413 })
      return notFound()
    }
  }
  let abs
  if (/^[\\/]{2}wsl/i.test(rel) || /^wsl[$.]/i.test(rel) || /^wsl\//i.test(rel)) {
    // 还原成 UNC：wsl$/Ubuntu/... → \\wsl$\Ubuntu\...
    abs = '\\\\' + rel.replace(/^[\\/]+/, '').replace(/\//g, '\\')
  } else if (/^[a-zA-Z]:[\\/]/.test(rel)) {
    abs = path.resolve(rel)
  } else if (process.platform !== 'win32') {
    // macOS / Linux：URL 里前导 / 已去掉，补回后按绝对路径解析
    abs = path.resolve('/', rel)
  } else {
    return notFound()
  }
  let real = abs
  if (!insideTaskRoot(abs)) {
    // 任务目录外：必须是用户显式打开过的 HTML/PDF 所在目录，且只放行 web 资源后缀
    try { real = fs.realpathSync(abs) } catch { return notFound() }
    if (!insideExternalPreviewRoot(real)) return new Response('forbidden', { status: 403 })
    if (!EXTERNAL_PREVIEW_EXT.has(path.extname(real).toLowerCase())) return new Response('forbidden', { status: 403 })
  }
  const st = fs.statSync(real)
  if (!st.isFile()) return notFound()
  if (st.size > PREVIEW_LIMIT) return new Response('too large', { status: 413 })
  return new Response(injectPreviewBridge(rel, fs.readFileSync(real)), { headers })
}

// ---- 任务目录文件监听：磁盘改动后通知渲染层刷新文件树 / 重读已打开文件 ----
const WATCH_IGNORE_RE = /(^|[\\/])(\.git|node_modules|\.zzwork)([\\/]|$)/
const watchers = new Map()
let watchWinGetter = null

function stopWatch(root) {
  const key = path.resolve(String(root || ''))
  const w = watchers.get(key)
  if (!w) return false
  if (w.timer) { try { clearTimeout(w.timer) } catch {} }
  try { w.handle.close() } catch {}
  watchers.delete(key)
  return true
}

function startWatch(payload) {
  const root = path.resolve(String((payload && payload.root) || ''))
  if (!root || !fs.existsSync(root)) return { ok: false, error: '目录不存在' }
  if (watchers.has(root)) return { ok: true, root }
  const w = { handle: null, timer: null, pending: new Set() }
  const onEvent = (_evt, filename) => {
    const rel = String(filename || '')
    // 忽略点目录/依赖目录：git 自己的索引写入、node_modules 安装噪音不应触发刷新
    if (rel && WATCH_IGNORE_RE.test(rel)) return
    if (rel) w.pending.add(rel)
    if (w.timer) return
    w.timer = setTimeout(() => {
      w.timer = null
      const paths = [...w.pending]
      w.pending.clear()
      try {
        const win = watchWinGetter && watchWinGetter()
        if (win && !win.isDestroyed()) win.webContents.send('zz:fs:changed', { root, paths })
      } catch {}
    }, 200)
  }
  try {
    w.handle = fs.watch(root, { recursive: true }, onEvent)
  } catch {
    // 个别平台/文件系统不支持 recursive：退化为只监听根目录
    try { w.handle = fs.watch(root, onEvent) } catch (e) { return { ok: false, error: e.message } }
  }
  w.handle.on('error', () => stopWatch(root))
  watchers.set(root, w)
  return { ok: true, root }
}

function registerProtocol(protocol) {
  protocol.handle('zzwork-file', async (req) => {
    try {
      const u = new URL(req.url)
      if (u.hostname !== 'local') return notFound()
      let p = decodeURIComponent(u.pathname || '')
      if (!p.startsWith('/')) return notFound()
      return await servePreviewFile(p.slice(1))
    } catch { return notFound() }
  })
}

module.exports = {
  readDir,
  readFileExternal,
  writeBase64File,
  registerProtocol,
  register(ipcMain, getWin) {
    watchWinGetter = getWin || null
    ipcMain.handle('zz:fs:watch', (_e, p) => startWatch(p || {}))
    ipcMain.handle('zz:fs:unwatch', (_e, p) => stopWatch(p && p.root))
    ipcMain.handle('zz:fs:copyInto', (_e, p) => copyInto(p || {}))
    ipcMain.handle('zz:fs:readDir', (_e, p) => {
      const r = parseRemotePath(p.path)
      if (r) return remotefs.readDir(r.envId, r.remotePath)
      return readDir(p.path)
    })
    ipcMain.handle('zz:fs:browse', (_e, p) => browseDirs(p.path))
    ipcMain.handle('zz:fs:readFile', (_e, p) => {
      const r = parseRemotePath(p.path)
      if (r) return remotefs.readFile(r.envId, r.remotePath)
      const abs = assertInside(p.path)
      const st = fs.statSync(abs)
      if (st.size > 20 * 1024 * 1024) throw new Error('文件超过 20MB，已取消打开')
      return fs.readFileSync(abs, 'utf8')
    })
    ipcMain.handle('zz:fs:extractText', (e, p) => {
      if (parseRemotePath(p.path)) throw new Error('远程文档暂不支持抽取')
      const abs = assertInside(p.path)
      return require('./docExtract').extractText(abs)
    })
    ipcMain.handle('zz:fs:readFileExternal', (_e, p) => readFileExternal(p.path))
    ipcMain.handle('zz:fs:allowPreview', (_e, p) => allowExternalPreview(p && p.path))
    ipcMain.handle('zz:fs:readBase64', (_e, p) => {
      if (parseRemotePath(p.path)) throw new Error('远程图片暂不支持预览')
      const abs = assertInside(p.path)
      const mime = MIME_BY_EXT[path.extname(abs).toLowerCase()]
      if (!mime || !mime.startsWith('image/')) throw new Error('不是可预览的图片文件')
      const st = fs.statSync(abs)
      if (st.size > 8 * 1024 * 1024) throw new Error('图片超过 8MB')
      const buf = fs.readFileSync(abs)
      return { dataUrl: `data:${mime};base64,` + buf.toString('base64'), size: st.size }
    })
    ipcMain.handle('zz:fs:writeBase64', (_e, p) => writeBase64File(p.path, p.dataUrl))
    ipcMain.handle('zz:fs:writeFile', (_e, p) => {
      const r = assertRemoteInside(p.path)
      if (r) return remotefs.writeFile(r.envId, r.remotePath, p.content)
      const abs = assertInside(p.path)
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, p.content, 'utf8')
      try { require('./notes').noteChanged(abs) } catch {}
      return true
    })
    ipcMain.handle('zz:fs:mkdir', (_e, p) => {
      const r = assertRemoteInside(p.path)
      if (r) return remotefs.mkdir(r.envId, r.remotePath)
      const abs = assertInside(p.path)
      fs.mkdirSync(abs, { recursive: true })
      return true
    })
    ipcMain.handle('zz:fs:rename', (_e, p) => {
      const rf = assertRemoteInside(p.from)
      if (rf) {
        const rt = assertRemoteInside(p.to)
        return remotefs.rename(rf.envId, rf.remotePath, rt.remotePath)
      }
      const from = assertInside(p.from)
      const to = assertInside(p.to)
      fs.renameSync(from, to)
      try { const n = require('./notes'); n.noteChanged(from); n.noteChanged(to) } catch {}
      return true
    })
    ipcMain.handle('zz:fs:delete', (_e, p) => {
      const r = assertRemoteInside(p.path)
      if (r) return remotefs.remove(r.envId, r.remotePath)
      const abs = assertInside(p.path)
      fs.rmSync(abs, { recursive: true, force: true })
      try { require('./notes').noteChanged(abs) } catch {}
      return true
    })
    ipcMain.handle('zz:fs:stat', (_e, p) => {
      const r = parseRemotePath(p.path)
      if (r) return remotefs.stat(r.envId, r.remotePath)
      const abs = assertInside(p.path)
      const st = fs.statSync(abs)
      return { size: st.size, mtime: st.mtimeMs, dir: st.isDirectory() }
    })
    ipcMain.handle('zz:fs:gitStatus', async (_e, p) => {
      const { getStore } = require('./store')
      const { resolveTaskEnv } = require('../../core/envs')
      const S = getStore()
      const task = p.taskId ? S.getTask(p.taskId) : null
      const fakeTask = task || { path: p.path }
      const env = resolveTaskEnv(S, fakeTask)
      return require('./changes').repoStatus(fakeTask, env, p.path || fakeTask.path)
    })
    // 文件树：聚合根/祖先仓与子目录仓库的改动条目
    ipcMain.handle('zz:fs:gitStatusTree', async (_e, p) => {
      const { getStore } = require('./store')
      const { resolveTaskEnv } = require('../../core/envs')
      const S = getStore()
      const task = p.taskId ? S.getTask(p.taskId) : null
      const fakeTask = task || { path: p.path }
      const env = resolveTaskEnv(S, fakeTask)
      return require('./changes').repoStatusDeep(fakeTask, env, p.path || fakeTask.path, { force: !!(p && p.force) })
    })
    // 编辑器：某文件相对其仓库 HEAD 的行内改动（按文件就近找仓库，支持子目录子仓）
    ipcMain.handle('zz:fs:fileDiff', async (_e, p) => {
      const { getStore } = require('./store')
      const { resolveTaskEnv } = require('../../core/envs')
      const S = getStore()
      const task = p.taskId ? S.getTask(p.taskId) : null
      const fakeTask = task || { path: p.path }
      const env = resolveTaskEnv(S, fakeTask)
      return require('./changes').fileDiff(fakeTask, env, p.path, p.text)
    })
    ipcMain.handle('zz:fs:exists', (_e, p) => {
      const r = parseRemotePath(p.path)
      if (r) return remotefs.exists(r.envId, r.remotePath)
      try { return fs.existsSync(p.path) } catch { return false }
    })
    ipcMain.handle('zz:fs:reveal', (_e, p) => {
      if (parseRemotePath(p.path)) throw new Error('远程文件不支持在本地资源管理器中显示')
      shell.showItemInFolder(path.resolve(p.path))
      return true
    })
    ipcMain.handle('zz:fs:openPath', (_e, p) => {
      if (parseRemotePath(p.path)) throw new Error('远程目录不支持在本地打开')
      return shell.openPath(path.resolve(p.path))
    })
  }
}
