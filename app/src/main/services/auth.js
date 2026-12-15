// 厂商 SSO 登录：OAuth2 公共客户端 + PKCE(S256)，VS Code 式「系统浏览器授权 → 本地回环回调 → 换 token」。
// 本期只接入 NIO（复用 vas-api 的 /api/oauth/*），只做身份登录，不涉及模型推理。
// token 经 safeStorage 加密保存到 secrets.json；「服务地址」可在设置里覆盖（本地当天联调 :8003）。
const http = require('http')
const crypto = require('crypto')
const { shell, BrowserWindow } = require('electron')
const secrets = require('./secrets')
const { getStore } = require('./store')

const CALLBACK_PATH = '/callback'
const LOGIN_TIMEOUT = 5 * 60 * 1000
const REFRESH_SKEW = 60 * 1000 // 距过期不足 1 分钟即视为需要刷新

const VENDORS = [
  {
    id: 'nio',
    name: 'NIO',
    clientId: 'zzwork-desktop',
    scope: 'openid profile',
    apiBase: 'https://vas-api.nioint.com'
  }
]

const vendorById = (id) => VENDORS.find((v) => v.id === id) || null
const secretKey = (id) => 'zzwork.sso.' + id
const baseSettingKey = (id) => 'auth:' + id + ':apiBase'

function apiBaseOf(id) {
  const v = vendorById(id)
  let base = ''
  try { base = getStore().getSetting(baseSettingKey(id), '') } catch {}
  base = String(base || '').trim().replace(/\/+$/, '')
  return base || (v ? v.apiBase : '')
}

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

function makePkce() {
  const verifier = b64url(crypto.randomBytes(32))
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}
const makeState = () => b64url(crypto.randomBytes(16))

// ---- token 持久化 ----
function readToken(id) {
  const raw = secrets.get(secretKey(id))
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}
function writeToken(id, rec) { secrets.set(secretKey(id), JSON.stringify(rec)) }

function normalizeToken(data) {
  const t = data || {}
  const now = Date.now()
  const expiresIn = Number(t.expires_in) || 0
  return {
    access_token: t.access_token || '',
    refresh_token: t.refresh_token || '',
    token_type: t.token_type || 'Bearer',
    scope: t.scope || '',
    expires_at: expiresIn ? now + expiresIn * 1000 : 0,
    obtained_at: now
  }
}

function status(id) {
  const v = vendorById(id)
  if (!v) throw new Error('未知登录厂商：' + id)
  const rec = readToken(id)
  const now = Date.now()
  return {
    vendor: id,
    name: v.name,
    clientId: v.clientId,
    scope: v.scope,
    apiBase: apiBaseOf(id),
    loggedIn: !!(rec && rec.access_token),
    expired: !!(rec && rec.expires_at && now >= rec.expires_at - REFRESH_SKEW),
    expiresAt: rec && rec.expires_at ? rec.expires_at : 0,
    user: rec && rec.user ? rec.user : null,
    hasRefresh: !!(rec && rec.refresh_token)
  }
}

function list() { return Promise.all(VENDORS.map((v) => ensureFresh(v.id))) }

// ---- HTTP ----
async function postJson(url, obj) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(obj)
  })
  const text = await r.text()
  let data = {}
  try { data = JSON.parse(text) } catch {}
  if (!r.ok) {
    const e = new Error(data.error_description || data.error || data.msg || ('HTTP ' + r.status))
    e.status = r.status
    e.code = data.error || ''
    throw e
  }
  return data
}

async function fetchUserinfo(apiBase, rec) {
  const r = await fetch(apiBase + '/api/oauth/userinfo', {
    headers: { authorization: (rec.token_type || 'Bearer') + ' ' + rec.access_token, accept: 'application/json' }
  })
  if (!r.ok) throw new Error('userinfo HTTP ' + r.status)
  const d = (await r.json()) || {}
  // 只保留展示所需字段，避免无关信息落盘
  return {
    sub: d.sub || d.id || '',
    name: d.name || d.username || d.nickname || '',
    email: d.email || '',
    employee_no: d.employee_no || '',
    department: d.department || '',
    avatar_url: d.avatar_url || ''
  }
}

function authorizeUrl(apiBase, v, redirectUri, challenge, state) {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: v.clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state
  })
  if (v.scope) q.set('scope', v.scope)
  return apiBase + '/api/oauth/authorize?' + q.toString()
}

// ---- 授权窗口 ----
// 用应用自控的 BrowserWindow 承载整个 SSO 授权链路（而不是系统浏览器）：
// 只有这样，授权完成回到回环回调后，应用才能把这个窗口真正关掉
// （系统浏览器的标签页受浏览器安全模型限制，window.close() 关不掉）。
let authWin = null
let authWinClosing = false

function openAuthWindow(url, onUserClose) {
  try {
    if (authWin && !authWin.isDestroyed()) {
      authWinClosing = false
      authWin.loadURL(url)
      authWin.show()
      authWin.focus()
      return
    }
    authWinClosing = false
    const parent = typeof getMainWin === 'function' ? getMainWin() : null
    const win = new BrowserWindow({
      width: 520, height: 720, center: true, autoHideMenuBar: true,
      title: '登录', backgroundColor: '#17181c',
      parent: parent && !parent.isDestroyed() ? parent : undefined,
      modal: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, partition: 'persist:auth' }
    })
    authWin = win
    try { win.webContents.setWindowOpenHandler(() => ({ action: 'deny' })) } catch {}
    win.on('closed', () => {
      if (authWin === win) authWin = null
      // 用户手动关掉授权窗（而非应用在完成/取消时程序化关闭）→ 视为取消登录
      if (!authWinClosing) { try { onUserClose && onUserClose() } catch {} }
    })
    win.loadURL(url)
  } catch (e) {
    // 兜底：万一无法创建窗口，退回系统浏览器（此时无法自动关闭，就是旧行为）
    try { shell.openExternal(url) } catch {}
  }
}

function closeAuthWindow() {
  const w = authWin
  if (!w || w.isDestroyed()) { authWin = null; return }
  authWinClosing = true
  authWin = null
  try { w.close() } catch { try { w.destroy() } catch {} }
}

function openBrowser(url, onUserClose) {
  // 回归测试：由主进程代替浏览器走一次授权跳转（跟随 302 到本地回环），不真的弹窗口
  if (process.env.ZZWORK_TEST_AUTH_NOBROWSER) {
    fetch(url, { redirect: 'follow' }).catch(() => {})
    return
  }
  openAuthWindow(url, onUserClose)
}

function callbackPage(ok, message) {
  const color = ok ? '#2dd4bf' : '#f14c4c'
  // 页面不再自行 window.close()：内嵌授权窗由主进程在登录完成/取消时关闭（可靠），
  // 系统浏览器兜底路径本就关不掉标签页。此页仅作过程反馈。
  const hint = ok ? '已返回 zzwork，可关闭本页' : '可以关闭此页面，返回 zzwork'
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>zzwork 登录</title></head>
<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#17181c;color:#c8cdd2;font-family:system-ui,-apple-system,'Segoe UI',sans-serif">
<div style="text-align:center">
  <div style="font-size:20px;font-weight:600;color:${color}">${ok ? '登录成功' : '登录失败'}</div>
  <div style="margin-top:8px;font-size:13px;color:#8b8f93">${message || ''}</div>
  <div style="margin-top:18px;font-size:12px;color:#666">${hint}</div>
</div></body></html>`
}

// 主窗口句柄（由 register 注入）：回调到达时把应用拉回前台，用户无需手动切换
let getMainWin = null
function focusApp() {
  try {
    const w = typeof getMainWin === 'function' ? getMainWin() : null
    if (!w || (w.isDestroyed && w.isDestroyed())) return
    if (w.isMinimized()) w.restore()
    w.show()
    w.focus()
    // Windows 下 focus() 常只闪烁任务栏，短暂置顶再取消可强制抢占前台
    if (process.platform === 'win32' && !process.env.ZZWORK_TEST_AUTH_NOBROWSER) {
      w.setAlwaysOnTop(true)
      w.setAlwaysOnTop(false)
    }
  } catch {}
}

// ---- 登录 ----
const pending = new Map() // vendor -> { close() }

function cancelPending(id) {
  const p = pending.get(id)
  if (p) { try { p.close() } catch {} }
}

function login(id) {
  const v = vendorById(id)
  if (!v) return Promise.reject(new Error('未知登录厂商：' + id))
  const apiBase = apiBaseOf(id)
  if (!apiBase) return Promise.reject(new Error('未配置登录服务地址'))
  cancelPending(id)
  closeAuthWindow()

  const { verifier, challenge } = makePkce()
  const state = makeState()

  return new Promise((resolve, reject) => {
    let settled = false
    let redirectUri = ''
    let timer = null
    const finish = (err, data) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      pending.delete(id)
      closeAuthWindow()
      try { server.close() } catch {}
      if (err) reject(err)
      else resolve(data)
    }

    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname !== CALLBACK_PATH) { res.writeHead(404); res.end(); return }
      const error = url.searchParams.get('error')
      const code = url.searchParams.get('code')
      const gotState = url.searchParams.get('state')
      if (error) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(callbackPage(false, url.searchParams.get('error_description') || error))
        finish(new Error(url.searchParams.get('error_description') || ('授权失败：' + error)))
        return
      }
      if (!code) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(callbackPage(false, '回调缺少授权码'))
        finish(new Error('回调缺少 code'))
        return
      }
      if (gotState !== state) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(callbackPage(false, 'state 校验失败'))
        finish(new Error('state 校验失败（可能被 CSRF 攻击）'))
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(callbackPage(true, '已获取授权，正在完成登录…'))
      focusApp()
      postJson(apiBase + '/api/oauth/token', {
        grant_type: 'authorization_code',
        client_id: v.clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier
      })
        .then((data) => {
          const rec = normalizeToken(data)
          if (!rec.access_token) throw new Error('登录服务未返回 access_token')
          return fetchUserinfo(apiBase, rec).catch(() => null).then((user) => {
            if (user) rec.user = user
            writeToken(id, rec)
            finish(null, status(id))
          })
        })
        .catch((e) => finish(e))
    })

    pending.set(id, { close: () => finish(new Error('登录已取消')) })
    server.on('error', (e) => finish(e))
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`
      timer = setTimeout(() => finish(new Error('登录超时，请重试')), LOGIN_TIMEOUT)
      openBrowser(authorizeUrl(apiBase, v, redirectUri, challenge, state), () => finish(new Error('登录已取消')))
    })
  })
}

// ---- 刷新（single-flight：轮换语义下并发刷新会产生一次 invalid_grant，故串行化）----
const refreshing = new Map()
function refresh(id) {
  if (refreshing.has(id)) return refreshing.get(id)
  const v = vendorById(id)
  if (!v) return Promise.reject(new Error('未知登录厂商：' + id))
  const rec = readToken(id)
  if (!rec || !rec.refresh_token) return Promise.reject(new Error('没有可用的 refresh_token，请重新登录'))
  const apiBase = apiBaseOf(id)
  const p = postJson(apiBase + '/api/oauth/token', {
    grant_type: 'refresh_token',
    client_id: v.clientId,
    refresh_token: rec.refresh_token
  }).then((data) => {
    const next = normalizeToken(data)
    if (!next.access_token) throw new Error('刷新未返回 access_token')
    if (!next.refresh_token) next.refresh_token = rec.refresh_token
    if (!next.scope) next.scope = rec.scope
    if (rec.user) next.user = rec.user
    writeToken(id, next)
    return status(id)
  })
  refreshing.set(id, p)
  const done = () => refreshing.delete(id)
  p.then(done, done)
  return p
}

// 凭据类错误（refresh_token 失效/过期）：清本地令牌，回到未登录，提示重新登录
function isCredentialError(e) {
  return !!e && (e.code === 'invalid_grant' || e.code === 'invalid_request' || e.status === 400 || e.status === 401)
}

// 需要时静默刷新 access_token：所有读取登录态（列表/详情/后台巡检）都走它，
// 用户无需手动点「刷新令牌」；仅在临期且存在 refresh_token 时才触网。
const lastRefreshAttempt = new Map() // id -> ts，失败后冷却，避免离线时反复打点
const REFRESH_RETRY_MIN = 60 * 1000
async function ensureFresh(id) {
  const rec = readToken(id)
  if (!rec || !rec.access_token || !rec.refresh_token) return status(id)
  const now = Date.now()
  const need = rec.expires_at && now >= rec.expires_at - REFRESH_SKEW
  if (!need) return status(id)
  if (now - (lastRefreshAttempt.get(id) || 0) < REFRESH_RETRY_MIN) return status(id)
  lastRefreshAttempt.set(id, now)
  try {
    return await refresh(id)
  } catch (e) {
    if (isCredentialError(e)) secrets.delete(secretKey(id))
    return status(id)
  }
}

// 给其他主进程服务使用：确保 token 新鲜并返回 apiBase + access_token
async function access(id = 'nio') {
  const v = vendorById(id)
  if (!v) throw new Error('未知登录厂商：' + id)
  await ensureFresh(id)
  const rec = readToken(id)
  if (!rec || !rec.access_token) throw new Error('尚未登录 ' + v.name + ' 账号')
  return { vendor: id, apiBase: apiBaseOf(id), token: rec.access_token, user: rec.user || null }
}

function logout(id) {
  if (!vendorById(id)) return Promise.reject(new Error('未知登录厂商：' + id))
  cancelPending(id)
  secrets.delete(secretKey(id))
  return status(id)
}

function configSet(id, apiBase) {
  if (!vendorById(id)) throw new Error('未知登录厂商：' + id)
  const base = String(apiBase || '').trim().replace(/\/+$/, '')
  getStore().setSetting(baseSettingKey(id), base)
  return status(id)
}

// 后台巡检：临近过期就提前静默刷新，应用长时间开着也不会掉登录
let autoTimer = null
function startAutoRefresh() {
  if (autoTimer) return
  const tick = () => { for (const v of VENDORS) ensureFresh(v.id).catch(() => {}) }
  autoTimer = setInterval(tick, 30 * 1000)
  if (autoTimer.unref) autoTimer.unref()
  const seed = setTimeout(tick, 3000)
  if (seed.unref) seed.unref()
}

function register(ipcMain, winGetter) {
  if (typeof winGetter === 'function') getMainWin = winGetter
  ipcMain.handle('zz:auth:list', () => list())
  ipcMain.handle('zz:auth:status', (_e, p) => ensureFresh(p.vendor))
  ipcMain.handle('zz:auth:login', (_e, p) => login(p.vendor))
  ipcMain.handle('zz:auth:refresh', (_e, p) => refresh(p.vendor))
  ipcMain.handle('zz:auth:logout', (_e, p) => logout(p.vendor))
  ipcMain.handle('zz:auth:config.set', (_e, p) => configSet(p.vendor, p.apiBase))
  startAutoRefresh()
}

module.exports = { register, list, status, login, refresh, logout, access }
