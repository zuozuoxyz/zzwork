// 新手指引：登录后从 vas-api 拉取引导配置（模型/智能体/Skills），
// 校验模型连通性、检测执行体与默认 Skills 是否安装、准备一个隐藏任务供大模型执行安装命令。
// 内容全部来自 vas-api（/api/zzwork/*），这里只负责框架与本地检测。
const http = require('http')
const https = require('https')
const tls = require('tls')
const fs = require('fs')
const os = require('os')
const path = require('path')
const secrets = require('./secrets')
const { getStore } = require('./store')

const VENDORS = { nio: { id: 'nio', name: 'NIO', apiBase: 'https://vas-api.nioint.com' } }
const DEFAULT_SKILL_IDS = ['lark-auth-check', 'meegle', 'jira-cli']

const vendorById = (id) => VENDORS[id] || null

function apiBaseOf(id) {
  const v = vendorById(id)
  let base = ''
  try { base = getStore().getSetting('auth:' + id + ':apiBase', '') } catch {}
  base = String(base || '').trim().replace(/\/+$/, '')
  return base || (v ? v.apiBase : '')
}
function tokenOf(id) {
  const raw = secrets.get('zzwork.sso.' + id)
  if (!raw) return ''
  try { return (JSON.parse(raw) || {}).access_token || '' } catch { return '' }
}
function getProxy() {
  try { return String(getStore().getSetting('net:proxy', '') || '').trim() } catch { return '' }
}

// ---- HTTP（支持经 http 代理重试；https 目标用 CONNECT 隧道 + TLS）----
function parseProxy(p) {
  const s = String(p || '').trim()
  if (!s) return null
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(s) ? s : 'http://' + s)
    return { host: u.hostname, port: parseInt(u.port, 10) || 80 }
  } catch { return null }
}

function requestOnce(target, { method = 'GET', headers = {}, body = null, timeout = 20000, proxy = '' } = {}) {
  const u = new URL(target)
  const isHttps = u.protocol === 'https:'
  const port = u.port || (isHttps ? 443 : 80)
  const reqPath = u.pathname + u.search
  const px = parseProxy(proxy)

  return new Promise((resolve, reject) => {
    let settled = false
    const done = (err, res) => { if (settled) return; settled = true; err ? reject(err) : resolve(res) }
    const onRes = (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { data += c })
      res.on('end', () => done(null, { status: res.statusCode, headers: res.headers, body: data }))
      res.on('error', done)
    }
    const fire = (req) => {
      req.on('error', done)
      req.setTimeout(timeout, () => req.destroy(new Error('请求超时')))
      if (body) req.write(body)
      req.end()
    }

    if (!px) {
      const mod = isHttps ? https : http
      fire(mod.request({ host: u.hostname, port, path: reqPath, method, headers }, onRes))
      return
    }
    if (!isHttps) {
      // HTTP 目标经代理：请求行使用绝对 URL
      fire(http.request({ host: px.host, port: px.port, path: target, method, headers: { ...headers, host: u.host } }, onRes))
      return
    }
    // HTTPS 目标经代理：先 CONNECT 建隧道，再做 TLS
    const cr = http.request({
      host: px.host, port: px.port, method: 'CONNECT',
      path: u.hostname + ':' + port, headers: { host: u.hostname + ':' + port }
    })
    cr.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return done(new Error('代理 CONNECT 失败：HTTP ' + res.statusCode)) }
      const tlsSocket = tls.connect({ socket, servername: u.hostname }, () => {
        const agent = new http.Agent({ maxSockets: 1 })
        agent.createConnection = () => tlsSocket
        fire(http.request({ host: u.hostname, port, path: reqPath, method, headers, agent }, onRes))
      })
      tlsSocket.on('error', done)
    })
    cr.on('error', done)
    cr.setTimeout(timeout, () => cr.destroy(new Error('代理连接超时')))
    cr.end()
  })
}

// 先直连；网络层失败且配置了代理时用代理重试
async function requestWithProxy(target, opts) {
  try {
    return await requestOnce(target, opts)
  } catch (e) {
    const proxy = getProxy()
    if (!proxy) throw e
    return requestOnce(target, { ...opts, proxy })
  }
}

function parseJson(text) {
  try { return JSON.parse(text) } catch { return null }
}

// ---- 引导配置 ----
async function guide(vendor) {
  const v = vendorById(vendor)
  if (!v) throw new Error('未知登录厂商：' + vendor)
  const base = apiBaseOf(vendor)
  const token = tokenOf(vendor)
  if (!token) throw new Error('尚未登录或登录已过期，请先重新登录')
  const r = await requestWithProxy(base + '/api/zzwork/onboarding/guide', {
    method: 'GET', headers: { authorization: 'Bearer ' + token, accept: 'application/json' }, timeout: 15000
  })
  const data = parseJson(r.body) || {}
  if (r.status >= 400) throw new Error(data.error_description || data.message || ('HTTP ' + r.status))
  return { ...data, _apiBase: base }
}

// ---- 模型连通性测试（Anthropic 消息协议）----
async function testModel(p) {
  const baseUrl = String((p && p.baseUrl) || '').trim()
  const apiKey = String((p && p.apiKey) || '').trim()
  const modelId = String((p && p.modelId) || '').trim()
  if (!baseUrl) return { ok: false, message: '请填写 Base URL' }
  if (!apiKey) return { ok: false, message: '请填写 API Key' }
  if (!modelId) return { ok: false, message: '请填写模型 ID' }
  const root = baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '')
  const url = root + '/v1/messages'
  const body = JSON.stringify({ model: modelId, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] })
  const headers = {
    'content-type': 'application/json', accept: 'application/json',
    'x-api-key': apiKey, 'anthropic-version': '2023-06-01'
  }
  const proxy = String((p && p.proxy) || '').trim()
  const opts = { method: 'POST', headers, body, timeout: 20000 }
  try {
    let r
    try { r = await requestOnce(url, opts) }
    catch (e) { if (!proxy) throw e; r = await requestOnce(url, { ...opts, proxy }) }
    if (r.status >= 200 && r.status < 300) return { ok: true, status: r.status, message: '连接成功' }
    const d = parseJson(r.body) || {}
    let msg = (d.error && (d.error.message || d.error)) || d.message || ('HTTP ' + r.status)
    if (r.status === 401 || r.status === 403) msg = 'API Key 无效或无权限：' + msg
    else if (r.status === 404) msg = '接口不存在（请确认 Base URL）：' + msg
    return { ok: false, status: r.status, message: msg }
  } catch (e) {
    return { ok: false, message: '网络错误：' + (e.message || String(e)) }
  }
}

// ---- 默认 Skills 检测：检查 ~/.agents/skills/<id>（兼容 ~/.claude/skills、~/.zzwork/skills）----
function skillRoots() {
  const home = os.homedir()
  return [path.join(home, '.agents', 'skills'), path.join(home, '.claude', 'skills'), path.join(home, '.zzwork', 'skills')]
}
function detectSkills(p) {
  const ids = (p && Array.isArray(p.ids) && p.ids.length) ? p.ids : DEFAULT_SKILL_IDS
  const roots = skillRoots()
  const installed = {}
  for (const id of ids) {
    const name = String(id || '').replace(/[^A-Za-z0-9._-]/g, '')
    installed[id] = roots.some((root) => {
      try { return !!name && fs.existsSync(path.join(root, name)) } catch { return false }
    })
  }
  return { installed, roots }
}

// ---- 供大模型执行 skill 安装命令的隐藏任务（不出现在项目列表）----
function parseMeta(meta) {
  if (!meta) return {}
  if (typeof meta === 'object') return meta
  try { return JSON.parse(meta) } catch { return {} }
}
function ensureRunnerTask() {
  const S = getStore()
  const existing = (S.listTasks() || []).find((t) => parseMeta(t.meta).onboarding === true)
  if (existing) return { taskId: existing.id }
  const base = path.join(S.workdir || path.join(os.homedir(), '.zzwork'), 'onboarding')
  try { fs.mkdirSync(base, { recursive: true }) } catch {}
  const t = S.createTask({
    name: '新手指引', type: 'onboard', scope: 'onboard', status: 'active',
    path: base, agentId: 'claude-code', meta: { onboarding: true }
  })
  return { taskId: (t && t.id) || (typeof t === 'string' ? t : '') }
}

// ---- 完成状态 ----
function status(vendor) {
  let done = false
  try { done = getStore().getSetting('onboard:done:' + vendor, '') === '1' } catch {}
  return { vendor, done }
}
function markDone(p) {
  const vendor = (p && p.vendor) || 'nio'
  const done = p && p.done === false ? false : true
  try { getStore().setSetting('onboard:done:' + vendor, done ? '1' : '') } catch {}
  return status(vendor)
}

function register(ipcMain) {
  ipcMain.handle('zz:onboard:guide', (_e, p) => guide((p && p.vendor) || 'nio'))
  ipcMain.handle('zz:onboard:testModel', (_e, p) => testModel(p || {}))
  ipcMain.handle('zz:onboard:detectSkills', (_e, p) => detectSkills(p || {}))
  ipcMain.handle('zz:onboard:runnerTask', () => ensureRunnerTask())
  ipcMain.handle('zz:onboard:status', (_e, p) => status((p && p.vendor) || 'nio'))
  ipcMain.handle('zz:onboard:done', (_e, p) => markDone(p || {}))
}

module.exports = { register, guide, testModel, detectSkills, ensureRunnerTask, status, markDone, DEFAULT_SKILL_IDS }
