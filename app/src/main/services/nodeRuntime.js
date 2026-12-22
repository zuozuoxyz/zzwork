// 本机 Node.js 运行时：检测 npm/Node，缺失时按官方二进制包自动安装到应用数据目录，
// 并把 bin 目录加入当前进程 PATH（不改用户 shell 配置），供后续安装/运行执行体使用。
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { app } = require('electron')
const { execFile } = require('child_process')
const { getStore } = require('./store')

const SETTING = 'env:nodeDir'
const NODE_MAJOR = '22'
const DIST = `https://nodejs.org/dist/latest-v${NODE_MAJOR}.x`

function managedDir() { return path.join(app.getPath('userData'), 'node') }
function binDir(dir) { return process.platform === 'win32' ? dir : path.join(dir, 'bin') }
function nodeExe(dir) { return process.platform === 'win32' ? path.join(dir, 'node.exe') : path.join(dir, 'bin', 'node') }
function npmExe(dir) { return process.platform === 'win32' ? path.join(dir, 'npm.cmd') : path.join(dir, 'bin', 'npm') }

function installedDir() {
  try {
    const d = String(getStore().getSetting(SETTING, '') || '')
    if (d && fs.existsSync(npmExe(d)) && fs.existsSync(nodeExe(d))) return d
  } catch {}
  const d = managedDir()
  if (fs.existsSync(npmExe(d)) && fs.existsSync(nodeExe(d))) return d
  return ''
}

function applyPath(dir) {
  if (!dir) return
  const bin = binDir(dir)
  const cur = String(process.env.PATH || '')
  const parts = cur.split(path.delimiter)
  if (parts.includes(bin)) return
  // Windows 上用户经常自装 Node 到 D 盘：托管 Node 只作为兜底，追加到 PATH 末尾，
  // 避免 AppData 里的 Managed Node 抢在用户 Node 前面导致 CLI 启动异常。
  process.env.PATH = process.platform === 'win32' && cur
    ? cur + path.delimiter + bin
    : bin + path.delimiter + cur
}

function applyInstalledPath() {
  const d = installedDir()
  if (d) applyPath(d)
  return d
}

function execFileP(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const done = (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code || 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') })
    }
    try {
      execFile(cmd, args, { timeout: 600000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...opts }, done)
    } catch (e) {
      // Windows 上 .cmd 脚本/损坏的 PATH 可能同步抛 spawn EINVAL；转成普通失败，让上层走兜底
      done(e)
    }
  })
}

// Windows 的 npm 是 npm.cmd，必须经 cmd.exe 启动，否则 spawn 会报 EINVAL
function isWinScript(cmd) {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(cmd || ''))
}
async function versionOf(exe, args = ['--version']) {
  const r = await execFileP(exe, args, { timeout: 10000, shell: isWinScript(exe) })
  return r.ok ? (r.stdout || r.stderr).trim() : ''
}

async function status() {
  const d = installedDir()
  if (!d) return { ok: false, dir: '', version: '', npm: '' }
  applyPath(d)
  const version = await versionOf(nodeExe(d))
  const npm = await versionOf(npmExe(d))
  return { ok: !!version && !!npm, dir: d, bin: binDir(d), version, npm }
}

function platformFile() {
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : ''
  if (!arch) throw new Error('不支持的 CPU 架构：' + process.arch)
  if (process.platform === 'darwin') return { plat: 'darwin-' + arch, ext: '.tar.gz' }
  if (process.platform === 'linux') return { plat: 'linux-' + arch, ext: '.tar.xz' }
  if (process.platform === 'win32') return { plat: 'win-' + arch, ext: '.zip' }
  throw new Error('暂不支持自动安装 Node.js 的系统：' + process.platform)
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}
async function powershellP(script, timeout) {
  let r = await execFileP(powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout })
  if (!r.ok) r = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout })
  return r
}

async function curlDownload(url, dest, proxy) {
  // Windows 优先 PowerShell：部分机器的 curl 是 .cmd shim 或被策略拦截，execFile 会直接 EINVAL
  if (process.platform === 'win32') {
    const ps = `Invoke-WebRequest -UseBasicParsing -Uri ${JSON.stringify(url)} -OutFile ${JSON.stringify(dest)}` +
      (proxy ? ` -Proxy ${JSON.stringify(proxy)}` : '')
    const p = await powershellP(ps, 900000)
    if (p.ok) return true
    const base = ['-fsSL', '--retry', '2', '--connect-timeout', '20', '--max-time', '900', '-o', dest]
    const c = await execFileP('curl.exe', proxy ? [...base, '--proxy', proxy, url] : [...base, url], { timeout: 900000 })
    if (c.ok) return true
    throw new Error('下载失败：' + (p.stderr || p.stdout || c.stderr || c.stdout || '未知错误').slice(0, 500))
  }
  const base = ['-fsSL', '--retry', '2', '--connect-timeout', '20', '--max-time', '900', '-o', dest]
  let r = await execFileP('curl', [...base, url], { timeout: 900000 })
  if (r.ok) return true
  if (proxy) {
    r = await execFileP('curl', [...base, '--proxy', proxy, url], { timeout: 900000 })
    if (r.ok) return true
  }
  throw new Error('下载失败：' + (r.stderr || r.stdout || '请检查网络或代理').slice(0, 500))
}

async function downloadText(url, proxy) {
  const dir = tmpDir('zzwork-node-meta-')
  const file = path.join(dir, 'meta.txt')
  try {
    await curlDownload(url, file, proxy)
    return fs.readFileSync(file, 'utf8')
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

async function extract(archive, dest) {
  if (process.platform === 'win32') {
    // 先试系统自带 tar.exe（固定绝对路径，避免 PATH 里的同名 shim），再走 PowerShell
    const tarExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    let r = await execFileP(tarExe, ['-xf', archive, '-C', dest], { timeout: 300000 })
    if (r.ok) return
    const ps = `Expand-Archive -LiteralPath ${JSON.stringify(archive)} -DestinationPath ${JSON.stringify(dest)} -Force`
    r = await powershellP(ps, 300000)
    if (r.ok) return
    throw new Error('解压 Node.js 失败：' + (r.stderr || r.stdout || '').slice(0, 500))
  }
  const r = await execFileP('tar', ['-xf', archive, '-C', dest], { timeout: 300000 })
  if (!r.ok) throw new Error('解压 Node.js 失败：' + (r.stderr || r.stdout || '').slice(0, 500))
}

async function install(opts = {}) {
  const existing = await status()
  if (existing.ok) { applyPath(existing.dir); return existing }
  const proxy = String(opts.proxy || '').trim()
  const notify = (phase, message) => {
    try {
      const { BrowserWindow } = require('electron')
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send('zz:env:nodeProgress', { phase, message })
      }
    } catch {}
  }
  let work = ''
  try {
    notify('resolve', '正在获取 Node.js 版本…')
    const sumsText = await downloadText(`${DIST}/SHASUMS256.txt`, proxy)
    const { plat, ext } = platformFile()
    const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp('^([a-f0-9]{64})\\s+(node-v\\S+-' + esc(plat) + esc(ext) + ')$', 'mi')
    const hit = sumsText.split(/\r?\n/).map((line) => re.exec(line.trim())).find(Boolean)
    if (!hit) throw new Error('未找到适配当前系统的 Node.js 安装包（' + plat + ext + '）')
    const [, sha, file] = hit
    work = tmpDir('zzwork-node-install-')
    const archive = path.join(work, file)
    const unpack = path.join(work, 'unpack')
    fs.mkdirSync(unpack, { recursive: true })
    notify('download', '正在下载 Node.js（约 50MB）…')
    await curlDownload(`${DIST}/${file}`, archive, proxy)
    notify('verify', '正在校验 Node.js 安装包…')
    const buf = fs.readFileSync(archive)
    const got = crypto.createHash('sha256').update(buf).digest('hex')
    if (got.toLowerCase() !== sha.toLowerCase()) throw new Error('Node.js 安装包校验失败（SHA256 不一致）')
    notify('extract', '正在解压 Node.js…')
    await extract(archive, unpack)
    const rootName = fs.readdirSync(unpack).find((n) => n.startsWith('node-'))
    if (!rootName) throw new Error('Node.js 安装包结构异常')
    const target = managedDir()
    fs.rmSync(target, { recursive: true, force: true })
    fs.mkdirSync(path.dirname(target), { recursive: true })
    try {
      fs.renameSync(path.join(unpack, rootName), target)
    } catch {
      fs.cpSync(path.join(unpack, rootName), target, { recursive: true })
    }
    // POSIX 包保留执行位；再确认一次关键文件
    if (!fs.existsSync(npmExe(target)) || !fs.existsSync(nodeExe(target))) throw new Error('Node.js 安装后缺少 node/npm')
    try { fs.chmodSync(nodeExe(target), 0o755) } catch {}
    try { fs.chmodSync(npmExe(target), 0o755) } catch {}
    applyPath(target)
    try { getStore().setSetting(SETTING, target) } catch {}
    const st = await status()
    if (!st.ok) throw new Error('Node.js 安装后无法运行（node/npm --version 失败）')
    notify('done', 'Node.js ' + (st.version || '') + ' 安装完成')
    return st
  } finally {
    if (work) { try { fs.rmSync(work, { recursive: true, force: true }) } catch {} }
  }
}

module.exports = {
  managedDir, binDir, installedDir, applyInstalledPath, applyPath, status, install
}
