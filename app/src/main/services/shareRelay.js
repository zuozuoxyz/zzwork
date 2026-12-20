// zzwork task 分享（vas-api 纯中转）：owner 心跳/长轮询 + 访问者远端 ask。
// 本文件只保存分享关系；task 正文/对话/文件不落 vas-api。
const { app, BrowserWindow } = require('electron')
const { getStore } = require('./store')
const secrets = require('./secrets')
const auth = require('./auth')
const chat = require('./chat')
const share = require('./share')

const LOCAL_KEY = 'share.relay.shares'
const WORKER_SECRET = 'zzwork.share.worker'
const HEARTBEAT_MS = 10 * 1000
const JOB_WAIT_SECONDS = 25
const ASK_MAX_MS = 600 * 1000

let started = false
let heartbeatTimer = null
let jobRunning = false
let jobAbort = null
let sharedCache = { at: 0, list: [] }
let workerBusy = false

function getStoreS() { return getStore() }

function localMap() {
  try { return JSON.parse(getStoreS().getSetting(LOCAL_KEY, '{}')) || {} } catch { return {} }
}
function setLocalMap(map) {
  getStoreS().setSetting(LOCAL_KEY, JSON.stringify(map || {}))
}
function getLocal(taskId) { return localMap()[taskId] || null }

function notify(taskId) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('zz:share:changed', { taskId: taskId || '' })
  }
}

async function api(base, path, opts = {}) {
  const url = String(base || '').replace(/\/+$/, '') + path
  const controller = opts.signal ? null : new AbortController()
  const timer = opts.timeoutMs && controller ? setTimeout(() => controller.abort(), opts.timeoutMs) : null
  try {
    const res = await fetch(url, {
      method: opts.method || 'GET',
      headers: {
        accept: 'application/json',
        ...(opts.body ? { 'content-type': 'application/json' } : {}),
        ...(opts.token ? { authorization: 'Bearer ' + opts.token } : {})
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal || (controller && controller.signal)
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    if (!res.ok) {
      const err = new Error((json && (json.msg || json.detail || json.message)) || ('HTTP ' + res.status))
      err.status = res.status
      err.body = json
      throw err
    }
    if (json && typeof json === 'object' && Object.prototype.hasOwnProperty.call(json, 'data')) {
      return json.data
    }
    return json
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function oauth() {
  return auth.access('nio')
}

function readWorker() {
  try { return JSON.parse(secrets.get(WORKER_SECRET) || 'null') } catch { return null }
}
function writeWorker(v) { secrets.set(WORKER_SECRET, JSON.stringify(v)) }

async function ensureWorker(force) {
  const a = await oauth()
  const cur = readWorker()
  if (!force && cur && cur.apiBase === a.apiBase && cur.token) return cur
  const data = await api(a.apiBase, '/api/zzwork/share-workers', {
    method: 'POST', token: a.token, timeoutMs: 15000,
    body: { name: 'zzwork · ' + ((a.user && (a.user.name || a.user.email)) || '用户'), app_version: app.getVersion() }
  })
  const rec = { apiBase: a.apiBase, workerId: data.worker_id, token: data.token, at: Date.now() }
  writeWorker(rec)
  return rec
}

async function loggedIn() {
  try { const a = await auth.status('nio'); return !!(a && a.loggedIn) } catch { return false }
}

function taskOf(taskId) {
  try { return getStoreS().getTask(taskId) || null } catch { return null }
}

function taskAvailable(task) {
  if (!task) return false
  if (task.deleted_at) return false
  if ((task.scope || 'long') === 'board') return false
  if (task.status === 'done') return false
  return true
}

function taskMeta(task) {
  if (!task) return {}
  try { return typeof task.meta === 'string' ? JSON.parse(task.meta || '{}') : (task.meta || {}) } catch { return {} }
}

async function taskGet(taskId) {
  const rec = getLocal(taskId)
  const li = await loggedIn()
  if (!rec) return { loggedIn: li, enabled: false, taskId, allowFs: true, visibility: 'users', userIds: [] }
  return {
    loggedIn: li,
    enabled: rec.status !== 'revoked',
    taskId,
    shareId: rec.shareId,
    link: rec.url || '',
    visibility: rec.visibility || 'users',
    allowFs: rec.allowFs !== false,
    userIds: rec.userIds || [],
    userNames: rec.userNames || [],
    status: rec.status || 'active',
    online: !!rec.online,
    taskAvailable: !!rec.taskAvailable,
    error: rec.error || ''
  }
}

async function saveShare(taskId, data, extra) {
  const map = localMap()
  map[taskId] = {
    ...(map[taskId] || {}),
    taskId,
    shareId: data.id || (map[taskId] && map[taskId].shareId) || '',
    url: data.url || (map[taskId] && map[taskId].url) || '',
    visibility: data.visibility || (map[taskId] && map[taskId].visibility) || 'users',
    allowFs: data.allow_fs !== undefined ? !!data.allow_fs : (map[taskId] ? map[taskId].allowFs !== false : true),
    status: data.status || (map[taskId] && map[taskId].status) || 'active',
    online: data.online !== undefined ? !!data.online : (map[taskId] && map[taskId].online) || false,
    taskAvailable: data.task_available !== undefined ? !!data.task_available : (map[taskId] && map[taskId].taskAvailable) || false,
    ...(extra || {})
  }
  setLocalMap(map)
  notify(taskId)
  return map[taskId]
}

async function enable(taskId, opts = {}) {
  const a = await oauth()
  const task = taskOf(taskId)
  if (!task) throw new Error('任务不存在')
  const type = String(task.type || 'work')
  if (!['work', 'code'].includes(type)) throw new Error('该任务类型不支持分享')
  const worker = await ensureWorker()
  const visibility = opts.visibility === 'public' ? 'public' : 'users'
  const userIds = Array.isArray(opts.userIds) ? opts.userIds.filter(Boolean) : []
  const data = await api(a.apiBase, '/api/zzwork/shares', {
    method: 'POST', token: a.token, timeoutMs: 15000,
    body: {
      worker_id: worker.workerId,
      task_id: String(taskId),
      task_name: String(task.name || '未命名任务').slice(0, 200),
      task_type: type,
      brief: String(task.brief || '').slice(0, 2000),
      visibility,
      user_ids: visibility === 'users' ? userIds : [],
      allow_fs: opts.allowFs !== false
    }
  })
  await saveShare(taskId, data, {
    userIds: visibility === 'users' ? userIds : [],
    userNames: visibility === 'users' ? (opts.userNames || []) : []
  })
  start()
  return taskGet(taskId)
}

async function update(taskId, opts = {}) {
  const a = await oauth()
  const rec = getLocal(taskId)
  if (!rec || !rec.shareId) throw new Error('该任务还没有分享')
  const body = {}
  if (opts.visibility === 'public' || opts.visibility === 'users') body.visibility = opts.visibility
  if (Array.isArray(opts.userIds)) body.user_ids = opts.userIds
  if (opts.allowFs !== undefined) body.allow_fs = !!opts.allowFs
  if (opts.status === 'active' || opts.status === 'paused') body.status = opts.status
  const data = await api(a.apiBase, '/api/zzwork/shares/' + encodeURIComponent(rec.shareId), {
    method: 'PATCH', token: a.token, body, timeoutMs: 15000
  })
  await saveShare(taskId, data, {
    userIds: Array.isArray(opts.userIds) ? opts.userIds : rec.userIds || [],
    userNames: Array.isArray(opts.userNames) ? opts.userNames : rec.userNames || []
  })
  return taskGet(taskId)
}

async function disable(taskId) {
  const a = await oauth()
  const rec = getLocal(taskId)
  if (!rec || !rec.shareId) return taskGet(taskId)
  try {
    await api(a.apiBase, '/api/zzwork/shares/' + encodeURIComponent(rec.shareId), { method: 'DELETE', token: a.token, timeoutMs: 15000 })
  } catch (e) {
    if (e.status !== 404) throw e
  }
  const map = localMap()
  delete map[taskId]
  setLocalMap(map)
  notify(taskId)
  if (!Object.keys(map).length) stopLoops()
  return taskGet(taskId)
}

async function regenerate(taskId) {
  const a = await oauth()
  const rec = getLocal(taskId)
  if (!rec || !rec.shareId) throw new Error('该任务还没有分享')
  const data = await api(a.apiBase, '/api/zzwork/shares/' + encodeURIComponent(rec.shareId) + '/rotate', {
    method: 'POST', token: a.token, timeoutMs: 15000
  })
  await saveShare(taskId, data)
  return taskGet(taskId)
}

async function usersSearch(q) {
  const a = await oauth()
  return await api(a.apiBase, '/api/zzwork/users/search?q=' + encodeURIComponent(String(q || '')), { token: a.token, timeoutMs: 8000 })
}

async function sharedTasks(force) {
  if (!force && Date.now() - sharedCache.at < 15000) return sharedCache.list
  try {
    const a = await oauth()
    const list = await api(a.apiBase, '/api/zzwork/shared-tasks', { token: a.token, timeoutMs: 5000 })
    sharedCache = { at: Date.now(), list: Array.isArray(list) ? list : [] }
    return sharedCache.list
  } catch {
    return sharedCache.list || []
  }
}

async function askShared(shareId, question, onProgress) {
  const a = await oauth()
  const created = await api(a.apiBase, '/api/zzwork/shared-tasks/' + encodeURIComponent(shareId) + '/asks', {
    method: 'POST', token: a.token, body: { question: String(question || '') }, timeoutMs: 15000
  })
  const jobId = created.job_id
  const maxMs = Math.max(1000, Math.min(ASK_MAX_MS, (Number(created.max_wait_seconds) || 600) * 1000))
  const t0 = Date.now()
  let pos = Number(created.queue_position) || 0
  let eta = Number(created.estimated_wait_seconds) || 0
  try { onProgress && onProgress({ status: 'queued', queuePosition: pos, estimatedWaitSeconds: eta }) } catch {}
  while (Date.now() - t0 < maxMs) {
    await new Promise((r) => setTimeout(r, Date.now() - t0 < 30000 ? 1000 : 2000))
    let st
    try {
      st = await api(a.apiBase, '/api/zzwork/shared-tasks/' + encodeURIComponent(shareId) + '/jobs/' + encodeURIComponent(jobId), {
        token: a.token, timeoutMs: 15000
      })
    } catch (e) {
      if (e.status === 404) throw new Error('共享任务已不可用')
      continue
    }
    pos = Number(st.queue_position) || 0
    eta = Number(st.estimated_wait_seconds) || 0
    try { onProgress && onProgress({ status: st.status, queuePosition: pos, estimatedWaitSeconds: eta }) } catch {}
    if (st.status === 'done') {
      const result = st.result || {}
      return { ok: true, answer: String(result.answer || '').trim() || '（共享任务无内容）', queuePosition: pos }
    }
    if (['error', 'expired', 'cancelled'].includes(st.status)) {
      return { ok: false, error: st.error || '共享任务处理失败', code: st.code || st.status }
    }
  }
  return { ok: false, error: '等待共享任务超时（10 分钟）', code: 'owner_timeout' }
}

async function heartbeatOnce() {
  const map = localMap()
  const taskIds = Object.keys(map)
  if (!taskIds.length) return
  let worker
  try { worker = await ensureWorker() } catch { return }
  const shares = []
  for (const taskId of taskIds) {
    const rec = map[taskId]
    if (!rec || !rec.shareId) continue
    const task = taskOf(taskId)
    shares.push({
      share_id: rec.shareId,
      task_name: task ? task.name : '',
      task_available: taskAvailable(task),
      busy: false,
      allow_fs: rec.allowFs !== false
    })
    rec.taskAvailable = taskAvailable(task)
  }
  try {
    const data = await api(worker.apiBase, '/api/zzwork/worker/heartbeat', {
      method: 'POST', token: worker.token, timeoutMs: 10000,
      body: { app_version: app.getVersion(), shares }
    })
    const statuses = new Map(((data && data.shares) || []).map((x) => [x.share_id, x]))
    const hasStatuses = !!(data && Array.isArray(data.shares))
    for (const taskId of taskIds) {
      if (!map[taskId]) continue
      const st = statuses.get(map[taskId].shareId)
      if (st) {
        map[taskId].online = true
        map[taskId].taskAvailable = !!st.task_available
        map[taskId].error = ''
      } else if (hasStatuses) {
        map[taskId].online = false
        map[taskId].taskAvailable = false
        map[taskId].error = '分享未绑定到当前 zzwork 实例，请重新开启分享'
      } else {
        // 兼容旧服务端：没有逐条状态时按心跳成功处理
        map[taskId].online = true
        map[taskId].error = ''
      }
    }
    const revoked = new Set((data && data.revoked_share_ids) || [])
    for (const taskId of taskIds) {
      if (revoked.has(map[taskId] && map[taskId].shareId)) delete map[taskId]
    }
    setLocalMap(map)
    notify()
  } catch (e) {
    for (const taskId of taskIds) {
      if (map[taskId]) { map[taskId].online = false; map[taskId].error = e.message || '心跳失败' }
    }
    setLocalMap(map)
    if (e.status === 401) { try { writeWorker(null) } catch {} }
    notify()
  }
}

async function handleJob(worker, job) {
  const map = localMap()
  const rec = Object.values(map).find((x) => x && x.shareId === job.share_id)
  if (!rec) {
    await submitJob(worker, job, false, null, '分享已不存在', 'share_not_found')
    return
  }
  const task = taskOf(rec.taskId)
  if (!task || !taskAvailable(task)) {
    await submitJob(worker, job, false, null, 'task 不可用', 'task_unavailable')
    return
  }
  try {
    if (job.action === 'ask') {
      const question = String((job.payload && job.payload.question) || '').trim()
      if (!question) return submitJob(worker, job, false, null, '缺少问题', 'invalid_question')
      const r = await chat.askSharedTask({
        taskId: task.id,
        question,
        fromLabel: (job.payload && job.payload.requester_name) || '远端访问者',
        requesterId: (job.payload && job.payload.requester_id) || 'anonymous',
        requesterName: (job.payload && job.payload.requester_name) || ''
      })
      if (!r || r.ok === false) return submitJob(worker, job, false, null, (r && r.error) || '只读问答失败', 'ask_failed')
      await submitJob(worker, job, true, { answer: String(r.answer || '') })
      return
    }
    if (job.action === 'fs_list') {
      const list = await share.listShared(task, String((job.payload && job.payload.path) || ''))
      await submitJob(worker, job, true, { list })
      return
    }
    if (job.action === 'fs_read') {
      const r = await share.readShared(task, String((job.payload && job.payload.path) || ''))
      await submitJob(worker, job, true, { content: r.content, path: r.path })
      return
    }
    await submitJob(worker, job, false, null, '未知操作', 'bad_action')
  } catch (e) {
    await submitJob(worker, job, false, null, e.message || String(e), 'job_failed')
  }
}

async function submitJob(worker, job, ok, result, error, code) {
  try {
    await api(worker.apiBase, '/api/zzwork/worker/jobs/' + encodeURIComponent(job.job_id) + '/result', {
      method: 'POST', token: worker.token,
      body: { ok, result: result || null, error: error || null, code: code || null }
    })
  } catch {}
}

async function jobLoop() {
  if (!started || jobRunning) return
  jobRunning = true
  try {
    while (started) {
      const map = localMap()
      if (!Object.keys(map).length) { await new Promise((r) => setTimeout(r, 2000)); continue }
      let worker
      try { worker = await ensureWorker() } catch { await new Promise((r) => setTimeout(r, 5000)); continue }
      let jobs = []
      try {
        jobAbort = new AbortController()
        const timer = setTimeout(() => { try { jobAbort.abort() } catch {} }, (JOB_WAIT_SECONDS + 10) * 1000)
        try {
          jobs = await api(worker.apiBase, '/api/zzwork/worker/jobs', {
            method: 'POST', token: worker.token,
            body: { limit: 2, wait_seconds: JOB_WAIT_SECONDS },
            signal: jobAbort.signal
          })
        } finally { clearTimeout(timer) }
      } catch (e) {
        if (!started) break
        if (e.status === 401) { try { writeWorker(null) } catch {} }
        await new Promise((r) => setTimeout(r, 5000))
        continue
      } finally { jobAbort = null }
      if (!Array.isArray(jobs) || !jobs.length) continue
      await Promise.all(jobs.map((j) => handleJob(worker, j)))
    }
  } finally {
    jobRunning = false
  }
}

function startLoops() {
  if (heartbeatTimer) return
  heartbeatOnce().catch(() => {})
  heartbeatTimer = setInterval(() => { heartbeatOnce().catch(() => {}) }, HEARTBEAT_MS)
  if (heartbeatTimer.unref) heartbeatTimer.unref()
  jobLoop().catch(() => {})
}

function stopLoops() {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
  if (jobAbort) { try { jobAbort.abort() } catch {} }
  jobAbort = null
}

function start() {
  started = true
  if (Object.keys(localMap()).length) startLoops()
}

function stop() {
  started = false
  workerBusy = false
  stopLoops()
}

function register(ipcMain) {
  ipcMain.handle('zz:shareRelay:task.get', (_e, p) => taskGet(p.taskId))
  ipcMain.handle('zz:shareRelay:task.enable', (_e, p) => enable(p.taskId, p))
  ipcMain.handle('zz:shareRelay:task.update', (_e, p) => update(p.taskId, p))
  ipcMain.handle('zz:shareRelay:task.disable', (_e, p) => disable(p.taskId))
  ipcMain.handle('zz:shareRelay:task.regenerate', (_e, p) => regenerate(p.taskId))
  ipcMain.handle('zz:shareRelay:users.search', (_e, p) => usersSearch(p.q))
  ipcMain.handle('zz:shareRelay:sharedTasks', (_e, p) => sharedTasks(p && p.force))
  ipcMain.handle('zz:shareRelay:ask', (_e, p) => askShared(p.shareId, p.question))
}

module.exports = {
  register, start, stop, taskGet, enable, update, disable, regenerate,
  usersSearch, sharedTasks, askShared, heartbeatOnce
}
