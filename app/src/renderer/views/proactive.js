// 主动任务：左栏信息源（飞书/飞书项目/Jira）连接与检查；右栏待处理项（需确认，红点提示）。
// 连接 = 用对应 CLI 取当前用户并与登录用户比对；检查 = 执行体经 Skill 拉取并判断后落成隐藏任务。
import { invoke, store, onChatEvent } from '../lib/api.js'
import { state, emit, on } from '../lib/state.js'
import { $, esc, ic, debounce, refreshIcons } from '../lib/ui.js'
import { toast } from '../components/toast.js'
import { openAuthDialog } from '../components/authModal.js'
import { openStreamDialog } from '../components/streamDialog.js'
import { openProactiveDialog } from '../components/proactiveDialog.js'
import { markTaskRead } from '../lib/unread.js'
import { reloadTasks } from '../lib/data.js'

const proInvoke = (method, payload) => invoke('proactive', method, payload || {})

const SRC_ICON = { feishu: 'message-circle', meego: 'list-checks', jira: 'bug', gitlab: 'git-merge' }

let checking = false
let paused = false
let cachedSources = []
let cachedItems = []
// 待处理页签：active=进行中，ignored=忽略，done=已完成
let itemTab = 'active'
// 检查进度：sourceId -> { name, phase, found, created, updated, error, reason, taskId, sessionId, items }
let checkProgress = {}
// 检查采集器的流式缓冲：taskId -> { text, thinking }，供详情对话框回放
let checkBuf = {}
// 采集器 taskId -> sourceId，用于把 delta/thinking 路由回对应信息源的缓冲
let checkTaskSource = {}
// 行内实时状态的节流渲染定时器（delta 很密，最多 ~300ms 重绘一次进度区）
let liveTimer = null

function lastLineOf(s) {
  const lines = String(s || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
  const last = lines.length ? lines[lines.length - 1] : ''
  return last.replace(/\s+/g, ' ').slice(0, 80)
}

function scheduleLiveRender() {
  if (liveTimer || !isVisible()) return
  liveTimer = setTimeout(() => { liveTimer = null; renderProgress() }, 300)
}

export function initProactiveView() {
  const openBtn = $('#openProactiveBtn')
  if (openBtn) openBtn.addEventListener('click', () => emit('open-proactive'))
  const checkAll = $('#proCheckAllBtn')
  if (checkAll) checkAll.addEventListener('click', () => runCheck(''))
  const trainBtn = $('#proTrainBtn')
  if (trainBtn) trainBtn.addEventListener('click', () => runTrain())
  const toggleBtn = $('#proToggleBtn')
  if (toggleBtn) toggleBtn.addEventListener('click', () => togglePaused().catch(() => {}))

  const srcWrap = $('#proSources')
  if (srcWrap) {
    srcWrap.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]')
      if (!btn) return
      const card = btn.closest('[data-src]')
      const srcId = card ? card.getAttribute('data-src') : ''
      if (!srcId) return
      const act = btn.getAttribute('data-act')
      if (act === 'check') runCheck(srcId)
      else if (act === 'connect') runConnect(srcId)
    })
    // 勾选「获取信息」项：即时持久化，默认全部勾选
    srcWrap.addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-check]')
      if (!cb) return
      const card = cb.closest('[data-src]')
      const srcId = card ? card.getAttribute('data-src') : ''
      if (!srcId) return
      const ids = [...card.querySelectorAll('input[data-check]:checked')].map((x) => x.getAttribute('data-check'))
      proInvoke('setChecks', { sourceId: srcId, ids }).then(() => {
        const s = cachedSources.find((x) => x.id === srcId)
        if (s && Array.isArray(s.checks)) s.checks.forEach((c) => { c.selected = ids.includes(c.id) })
        // 查询式信息源的「检查」按钮随勾选情况启用/禁用，勾选后即时刷新
        if (s && s.kind === 'query') renderSources(cachedSources)
      }).catch((err) => toast('保存获取项失败：' + (err.message || err), 'err'))
    })
  }

  const tabWrap = $('#proTabs')
  if (tabWrap) {
    tabWrap.addEventListener('click', (e) => {
      const t = e.target.closest('[data-tab]')
      if (!t) return
      itemTab = t.getAttribute('data-tab') || 'active'
      renderItems().catch(() => {})
    })
  }

  const itemsWrap = $('#proItems')
  if (itemsWrap) {
    itemsWrap.addEventListener('click', (e) => openItem(e))
  }

  const progWrap = $('#proProgress')
  if (progWrap) {
    progWrap.addEventListener('click', (e) => {
      const row = e.target.closest('.pprog[data-src]')
      if (row) openCheckDetail(row.getAttribute('data-src'))
    })
  }

  const render = debounce(() => { if (isVisible()) renderProactive().catch(() => {}) }, 150)
  onChatEvent((ev) => {
    if (!ev) return
    if (ev.type === 'proactive-check') { handleCheckEvent(ev); return }
    // 缓冲检查采集器的流式内容，供详情对话框回放（不影响其它事件处理）
    if ((ev.type === 'delta' || ev.type === 'thinking' || ev.type === 'step' || ev.type === 'reset') && ev.taskId) {
      const sid = checkTaskSource[ev.taskId]
      if (sid) {
        const b = checkBuf[ev.taskId] || (checkBuf[ev.taskId] = { text: '', thinking: '' })
        if (ev.type === 'delta') b.text += ev.text || ''
        else if (ev.type === 'thinking') b.thinking += ev.text || ''
        else if (ev.type === 'reset') { b.text = ''; b.thinking = '' }
        // 行内实时状态：把当前正在做的事（工具名/最新一行）显示到进度行，免得只有一个转圈
        const p = checkProgress[sid]
        if (p && p.phase === 'running') {
          let live = ''
          if (ev.type === 'step') live = '运行：' + ((ev.step && ev.step.name) || '工具')
          else if (ev.type === 'reset') live = ''
          else if (ev.type === 'delta') live = lastLineOf(b.text)
          else if (ev.type === 'thinking') live = lastLineOf(b.thinking)
          if (live) p.live = live
          scheduleLiveRender()
        }
      }
    }
    if (ev.type !== 'unread' && ev.type !== 'ask' && ev.type !== 'done') return
    updateProactiveBadge().catch(() => {})
    if (ev.type === 'done') render()
  })
  on('unread-changed', () => { updateProactiveBadge().catch(() => {}) })
  on('tasks-changed', () => { if (isVisible()) renderProactive().catch(() => {}) })
  on('pane-changed', (p) => { if (p === 'proactive') { updateProactiveBadge().catch(() => {}); renderProactive().catch(() => {}) } })

  updateProactiveBadge().catch(() => {})
}

function isVisible() {
  return state.pane === 'proactive'
}

async function runConnect(srcId) {
  try {
    const list = await proInvoke('sources')
    cachedSources = Array.isArray(list) ? list : []
    renderSources(cachedSources)
    const s = cachedSources.find((x) => x.id === srcId)
    if (!s) return
    if (s.connected) { toast(s.name + ' · 已连接：' + (s.identity || '')); return }
    // 未连接：弹出认证对话框，由默认执行体在对话框内经对应 skill 完成安装/认证。
    // 只准备连接会话（不启动回合），等对话框订阅好事件后再由 connectStart 启动，避免错过早期流。
    const prep = await proInvoke('connect', { sourceId: srcId })
    if (!prep || !prep.taskId) { toast('连接启动失败：' + ((prep && prep.error) || '未知原因'), 'err', 5000); return }
    await openAuthDialog({
      title: '连接 · ' + s.name,
      sourceId: srcId,
      taskId: prep.taskId,
      sessionId: prep.sessionId,
      start: () => proInvoke('connectStart', { sourceId: srcId, taskId: prep.taskId, sessionId: prep.sessionId }),
      onClose: (res) => {
        if (res && res.error) toast(s.name + ' 连接未完成：' + res.error, 'err', 6000)
        renderProactive().catch(() => {})
      }
    })
  } catch (e) {
    toast('连接失败：' + e.message, 'err', 5000)
  }
}

async function runCheck(srcId) {
  if (paused) { toast('主动任务已暂停，请先点「启动」'); return }
  if (checking) return
  checking = true
  setCheckAllBusy(true)
  // 新一轮检查：清掉旧的进度（单源只清该源）
  if (srcId) {
    delete checkProgress[srcId]
    for (const [tid, s] of Object.entries(checkTaskSource)) if (s === srcId) { delete checkBuf[tid]; delete checkTaskSource[tid] }
  } else {
    checkProgress = {}; checkBuf = {}; checkTaskSource = {}
  }
  renderProgress()
  try {
    const r = await proInvoke('check', srcId ? { sourceId: srcId } : {})
    const results = (r && r.results) || []
    const bad = results.filter((x) => !x.ok)
    const good = results.filter((x) => x.ok)
    if (!results.length) toast('没有可检查的信息源')
    else if (good.length) {
      const found = good.reduce((n, x) => n + (x.found || 0), 0)
      const verifying = good.reduce((n, x) => n + (x.verifying || 0), 0)
      const skipped = bad.length ? `，${bad.length} 个源跳过` : ''
      toast(found
        ? `检查完成：发现 ${found} 个候选，正在后台逐点核实${verifying ? `（${verifying} 个）` : ''}${skipped}`
        : `检查完成：没有发现候选${skipped}`)
    } else {
      const first = bad[0]
      toast('检查未成功：' + ((first && (first.error || (first.busy ? '忙碌中' : ''))) || '未知原因'), 'err', 5000)
    }
    await renderProactive()
  } catch (e) {
    toast('检查失败：' + e.message, 'err', 5000)
  } finally {
    checking = false
    setCheckAllBusy(false)
  }
}

function setCheckAllBusy(busy) {
  const btn = $('#proCheckAllBtn')
  const label = $('#proCheckAllLabel')
  if (btn) btn.disabled = busy || paused
  if (label) label.textContent = busy ? '检查中…' : '检查全部'
}

async function togglePaused() {
  const next = !paused
  const btn = $('#proToggleBtn')
  if (btn) btn.disabled = true
  try {
    const r = await proInvoke('setPaused', { paused: next })
    paused = !!(r && r.paused)
    renderPauseButton()
    toast(paused ? '主动任务已暂停：自动检查、实时监听和偏好更新已停止' : '主动任务已启动')
    await renderProactive()
  } catch (e) {
    toast('切换主动任务状态失败：' + (e.message || e), 'err', 5000)
  } finally {
    if (btn) btn.disabled = false
  }
}

function renderPauseButton() {
  const btn = $('#proToggleBtn')
  if (!btn) return
  const icon = paused ? 'play' : 'pause'
  btn.innerHTML = `${ic(icon, 13)}<span id="proToggleLabel">${paused ? '启动' : '暂停'}</span>`
  btn.title = paused
    ? '启动主动任务：恢复自动检查、飞书实时监听和偏好更新'
    : '暂停主动任务：停止自动检查、飞书实时监听和偏好更新'
  btn.classList.toggle('pri', paused)
  renderPauseDisabled()
}

function renderPauseDisabled() {
  const all = $('#proCheckAllBtn')
  if (all) {
    all.disabled = paused || checking
    all.title = paused ? '主动任务已暂停，请先启动' : ''
  }
  const train = $('#proTrainBtn')
  if (train) {
    train.disabled = paused
    train.title = paused
      ? '主动任务已暂停，请先启动'
      : '每天会自动根据采纳/忽略记录更新偏好（写入主动任务 CLAUDE.md）；也可点此立即触发'
  }
}

// 手动触发「更新偏好」：把最近的采纳/忽略交给执行体归纳，写回主动任务 CLAUDE.md。
async function runTrain() {
  if (paused) { toast('主动任务已暂停，请先点「启动」'); return }
  const btn = $('#proTrainBtn')
  const label = $('#proTrainLabel')
  if (btn && btn.disabled) return
  if (btn) btn.disabled = true
  if (label) label.textContent = '更新中…'
  try {
    const r = await proInvoke('train', {})
    if (r && r.busy) toast('正在更新偏好，请稍候')
    else if (r && r.ok) toast(r.updated ? '偏好已更新（写入主动任务 CLAUDE.md）' : (r.skipped || '暂无新反馈可学习'))
    else toast('更新失败：' + ((r && r.error) || '未知原因'), 'err', 5000)
  } catch (e) {
    toast('更新失败：' + e.message, 'err', 5000)
  } finally {
    if (btn) btn.disabled = false
    if (label) label.textContent = '更新偏好'
  }
}

async function renderProactive() {
  let list = []
  try { list = await proInvoke('sources') } catch { list = [] }
  cachedSources = Array.isArray(list) ? list : []
  renderSources(cachedSources)
  await reloadTasks().catch(() => {})
  renderProgress()
  await renderItems()
  updateProactiveBadge().catch(() => {})
}

// 检查进度：在处理区顶部内联显示每个信息源的状态（进行中/找到 N 项/跳过/失败），点行看流式详情
function handleCheckEvent(ev) {
  if (ev.phase === 'start') {
    checkProgress[ev.sourceId] = {
      name: ev.name || '', phase: 'running', taskId: ev.taskId, sessionId: ev.sessionId,
      found: 0, created: 0, updated: 0
    }
    if (ev.taskId) { checkTaskSource[ev.taskId] = ev.sourceId; checkBuf[ev.taskId] = { text: '', thinking: '' } }
    checking = true
    setCheckAllBusy(true)
    renderProgress()
    return
  }
  if (ev.phase === 'realtime') {
    // 实时监听命中新 @：刷新待处理/红点/信息源状态
    if (ev.found) {
      renderItems().catch(() => {})
      updateProactiveBadge().catch(() => {})
      proInvoke('sources').then((list) => renderSources(Array.isArray(list) ? list : [])).catch(() => {})
    }
    return
  }
  if (ev.phase === 'collected') {
    // 第一阶段粗筛完成：候选已落库，后台开始逐点核实
    const p = checkProgress[ev.sourceId] || (checkProgress[ev.sourceId] = { name: ev.name || '' })
    if (ev.name) p.name = ev.name
    p.found = ev.found || 0
    p.created = ev.created || 0
    p.updated = ev.updated || 0
    p.verifyTotal = (p.verifyTotal || 0) + (ev.verifying || 0) + (ev.reverified || 0)
    p.verifyDone = p.verifyDone || 0
    p.phase = ((ev.verifying || 0) + (ev.reverified || 0)) > 0 ? 'verifying' : 'done'
    delete p.live
    renderProgress()
    renderItems().catch(() => {})
    return
  }
  if (ev.phase === 'verify-start') {
    const p = checkProgress[ev.sourceId]
    if (p) { p.verifyRunning = (p.verifyRunning || 0) + 1; renderProgress() }
    return
  }
  if (ev.phase === 'verify-done') {
    const p = checkProgress[ev.sourceId]
    if (p) {
      p.verifyRunning = Math.max(0, (p.verifyRunning || 0) - 1)
      p.verifyDone = (p.verifyDone || 0) + 1
      if (p.verifyTotal != null && p.verifyDone >= p.verifyTotal && !p.verifyRunning) p.phase = 'done'
      renderProgress()
    }
    // 有事项核实完成：立即刷新待处理列表/红点（drop 的不会出现）
    renderItems().catch(() => {})
    updateProactiveBadge().catch(() => {})
    return
  }
  if (ev.phase === 'exec-done') {
    renderItems().catch(() => {})
    updateProactiveBadge().catch(() => {})
    return
  }
  if (ev.phase === 'all-done') {
    checking = false
    setCheckAllBusy(false)
    renderProgress()
    renderItems().catch(() => {})
    return
  }
  const p = checkProgress[ev.sourceId] || (checkProgress[ev.sourceId] = { name: ev.name || '' })
  if (ev.name) p.name = ev.name
  p.phase = ev.phase === 'done' ? 'done' : ev.phase === 'skip' ? 'skip' : 'error'
  delete p.live
  if (ev.found != null) p.found = ev.found
  if (ev.created != null) p.created = ev.created
  if (ev.updated != null) p.updated = ev.updated
  if (ev.error) p.error = ev.error
  if (ev.reason) p.reason = ev.reason
  if (Array.isArray(ev.items)) p.items = ev.items
  renderProgress()
}

function renderProgress() {
  const el = $('#proProgress')
  if (!el) return
  const entries = Object.entries(checkProgress)
  if (!entries.length) { el.hidden = true; el.innerHTML = ''; return }
  el.hidden = false
  el.innerHTML = entries.map(([sid, p]) => {
    const verifying = p.phase === 'verifying'
    const dot = (p.phase === 'running' || verifying) ? 'run' : p.phase === 'done' ? 'ok' : p.phase === 'skip' ? 'warn' : 'bad'
    const running = p.phase === 'running' || verifying
    let stateTxt = ''
    if (p.phase === 'running') stateTxt = '检查中…'
    else if (verifying) {
      stateTxt = `发现 ${p.found || 0} 个候选 · 核实中 ${p.verifyDone || 0}/${p.verifyTotal || '…'}`
    } else if (p.phase === 'done') stateTxt = `找到 ${p.found || 0} 项` + ((p.created || p.updated) ? `（新增 ${p.created || 0} · 更新 ${p.updated || 0}）` : '')
    else if (p.phase === 'skip') stateTxt = '跳过：' + (p.reason || '未连接')
    else stateTxt = '失败：' + (p.error || '未知错误')
    // 运行中把「当前动作/最新一行」直接显示在这一行，点行看完整实时流；结束后回到状态文案
    const middle = p.phase === 'running'
      ? `<span class="pplive" title="${esc(p.live || '')}">${esc(p.live || stateTxt)}</span>`
      : `<span class="ppstate">${esc(stateTxt)}</span><span class="sp"></span>`
    const clickable = !!p.taskId
    return `<div class="pprog${clickable ? ' link' : ''}${running ? ' running' : ''}" data-src="${esc(sid)}">
      <span class="ppdot ${dot}"></span>
      <span class="ppic">${ic(SRC_ICON[sid] || 'plug', 13)}</span>
      <span class="ppname">${esc(p.name || sid)}</span>
      ${middle}
      ${running ? '<span class="ppspin"></span>' : ''}
      ${clickable ? '<span class="ppmore">查看过程</span>' : ''}
    </div>`
  }).join('')
  refreshIcons()
}

async function openCheckDetail(srcId) {
  const p = checkProgress[srcId]
  if (!p || !p.taskId) { toast('暂无检查过程可查看'); return }
  const b = checkBuf[p.taskId] || {}
  const stateTxt = p.phase === 'running' ? '检查中…'
    : p.phase === 'done' ? `找到 ${p.found || 0} 项`
      : p.phase === 'skip' ? '跳过：' + (p.reason || '未连接')
        : '失败：' + (p.error || '')
  await openStreamDialog({
    title: '检查 · ' + (p.name || srcId),
    taskId: p.taskId, sessionId: p.sessionId || '',
    seedText: b.text || '', seedThinking: b.thinking || '', stateText: stateTxt
  })
}

function renderSources(list) {
  const el = $('#proSources')
  if (!el) return
  if (!Array.isArray(list) || !list.length) { el.innerHTML = '<div class="hint" style="padding:8px 2px">暂无信息源</div>'; return }
  // 先同步总开关状态，下面的检查按钮/禁用态都依赖它
  const auto = list[0] && list[0].auto
  paused = !!(auto && auto.paused)
  el.innerHTML = list.map((s) => {
    const isQuery = s.kind === 'query'
    const dot = s.connected ? 'ok' : (s.installed && s.authed ? 'warn' : 'bad')
    const stateTxt = s.connected ? (isQuery ? '已连接 · 可查询' : '已连接') : !s.installed ? '未安装' : !s.authed ? '未认证' : (s.appUser ? '身份不一致' : '未登录账号')
    const rt = s.realtime
    const trig = rt && rt.trigger
    const trigTxt = trig && trig.supported && trig.at ? (trig.available ? ' · 通知触发' : ' · 通知触发不可用') : ''
    const rtTxt = paused ? ' · 已暂停' : ((rt && rt.ok === true ? ' · 实时监听中' : rt && rt.ok === false ? ' · 实时监听失败' : '') + trigTxt)
    const rtTitle = paused ? '主动任务已暂停' : [rt && rt.message, trig && trig.message].filter(Boolean).join('\n')
    const rtHtml = rtTxt ? `<span title="${esc(rtTitle)}">${esc(rtTxt)}</span>` : ''
    const meta = s.connected
      ? (isQuery
        ? '可查询 MR / 流水线 / issue 等；勾选获取项后才参与检查' + (s.identity ? ' · 身份 ' + esc(s.identity) : '') + rtHtml
        : `身份 ${esc(s.identity || '')}${s.skill ? ' · Skill: ' + esc(s.skill) : ''}${rtHtml}`)
      : esc(s.reason || '')
    const checks = Array.isArray(s.checks) ? s.checks : []
    const someSelected = checks.some((c) => c.selected)
    const rangeLabel = s.scanLabel || '最近 30 天'
    const checksHead = isQuery ? '可选获取项（勾选后参与检查）' : `获取信息 · ${esc(rangeLabel)}`
    const checksHtml = checks.length
      ? `<div class="pchecks"><span class="pchk-hd" title="检查时的时间范围">${checksHead}</span>${checks.map((c) => `<label class="pcheck" title="${esc(c.hint || '')}"><input type="checkbox" data-check="${esc(c.id)}" ${c.selected ? 'checked' : ''}><span>${esc(c.label)}</span></label>`).join('')}</div>`
      : ''
    const checkEnabled = !paused && s.connected && (isQuery ? someSelected : true)
    return `<div class="prosrc" data-src="${esc(s.id)}">
      <div class="psrow">
        <span class="psdot ${dot}"></span>
        <span class="psic">${ic(SRC_ICON[s.id] || 'plug', 14)}</span>
        <span class="psname">${esc(s.name)}</span>
        <span class="psstate">${esc(stateTxt)}</span>
        <span class="sp"></span>
        <button class="btn sm" data-act="check" ${checkEnabled ? '' : 'disabled'} title="${paused ? '主动任务已暂停，请先启动' : ''}">检查</button>
        <button class="btn sm ${s.connected ? '' : 'pri'}" data-act="connect">连接</button>
      </div>
      <div class="psmeta">${meta}</div>
      ${checksHtml}
    </div>`
  }).join('')
  renderPauseButton()
  const ah = $('#proAutoHint')
  if (ah) {
    if (paused) {
      ah.textContent = '主动任务已暂停：自动检查、飞书实时监听和偏好更新均已停止；已有待办仍可手动执行。'
    } else if (auto && auto.enabled) {
      const minutes = Math.max(1, Math.round(Number(auto.intervalMs || 0) / 60000))
      const last = auto.lastAt
        ? new Date(auto.lastAt).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        : '尚未运行'
      ah.textContent = `自动检查：每 ${minutes} 分钟一次 · 上次：${last} · 偏好每天自动更新` + (auto.running ? ' · 正在检查…' : '')
    } else {
      ah.textContent = ''
    }
  }
  const entry = $('#openProactiveBtn')
  if (entry) entry.title = paused ? '主动任务 · 已暂停' : '主动任务 · 从飞书/Jira 等主动发现并处理待办'
  refreshIcons()
}

async function unreadMaps() {
  let replyAt = {}, readAt = {}
  try { const r = await store('settings.get', { key: 'ui:taskReplyAt', dflt: '' }); replyAt = r ? (JSON.parse(r) || {}) : {} } catch {}
  try { const d = await store('settings.get', { key: 'ui:taskRead', dflt: '' }); readAt = d ? (JSON.parse(d) || {}) : {} } catch {}
  return { replyAt, readAt }
}

async function renderItems() {
  const el = $('#proItems')
  if (!el) return
  let list = []
  try { list = await proInvoke('items') } catch { list = [] }
  cachedItems = Array.isArray(list) ? list : []
  const { replyAt, readAt } = await unreadMaps()
  const isUnread = (id) => (replyAt[id] || 0) > (readAt[id] || 0)
  const tabs = [
    { id: 'active', label: '进行中' },
    { id: 'ignored', label: '忽略' },
    { id: 'done', label: '已完成' }
  ]
  const counts = {}
  for (const t of tabs) counts[t.id] = list.filter((x) => x.bucket === t.id).length
  const tabWrap = $('#proTabs')
  if (tabWrap) {
    tabWrap.innerHTML = tabs.map((t) => `<div class="pro-tab${itemTab === t.id ? ' on' : ''}" data-tab="${t.id}">${t.label}<span class="n">${counts[t.id]}</span></div>`).join('')
  }
  const cnt = $('#proCount')
  const need = list.filter((x) => x.bucket === 'active' && !x.decision).length
  if (cnt) cnt.textContent = !list.length ? '' : (need ? need + ' 项待确认' : '已全部处理')
  const visible = list.filter((x) => x.bucket === itemTab)
  if (!visible.length) {
    const empty = itemTab === 'ignored'
      ? '还没有忽略的事项。'
      : itemTab === 'done'
        ? '还没有已完成的事项。'
        : '还没有进行中的事项。先在左侧「连接」信息源，再点「检查」或「检查全部」。'
    el.innerHTML = `<div class="pro-empty">${empty}</div>`
    refreshIcons()
    return
  }
  el.innerHTML = visible.map((it) => {
    const un = isUnread(it.id)
    const src = cachedSources.find((s) => s.id === it.source)
    const srcName = src ? src.name : (it.source || '')
    const dec = it.decision || ''
    const decided = dec === 'adopt' || dec === 'adopt_edited' || dec === 'ignore'
    const decLabel = dec === 'ignore' ? '已忽略' : dec === 'adopt_edited' ? '已采纳·改后' : '已采纳'
    const decCls = dec === 'ignore' ? 'ign' : 'adp'
    const autoIgnored = it.bucket === 'ignored' && it.stage === 'dropped' && dec !== 'ignore'
    let right = ''
    if (it.bucket === 'ignored') {
      right = `<span class="pdec ign" title="${esc(it.dropReason || '')}">${autoIgnored ? '自动忽略' : '已忽略'}</span>`
    } else if (it.bucket === 'done') {
      right = '<span class="pidone">已完成</span>'
    } else if (it.executing) {
      right = '<span class="piverify"><span class="tspin"></span>执行中</span>'
    } else if (it.executeError) {
      right = `<span class="pdec ign" title="${esc(it.executeError)}">执行失败</span>`
    } else if (decided) {
      right = `<span class="pdec ${decCls}">${esc(decLabel)}</span>`
    } else if (it.verifyPending || it.stage === 'verifying' || it.stage === 'candidate') {
      right = '<span class="piverify"><span class="tspin"></span>核实中</span>'
    } else {
      right = '<span class="pineed">待确认</span>'
    }
    const steps = Array.isArray(it.steps) ? it.steps : []
    const canAct = it.bucket === 'active' && (!decided || it.executeError)
    const runLabel = it.executeError ? '重试执行' : '执行'
    const acts = it.bucket === 'active' && it.executing
      ? `<div class="piact">
          <button class="pib adp" disabled title="正在执行，完成或失败后自动更新"><i data-lucide="loader-circle" style="width:12px;height:12px"></i>执行中</button>
          <button class="pib ign" data-act="ignore" title="中止执行并忽略（会记入偏好训练）"><i data-lucide="x" style="width:12px;height:12px"></i>忽略</button>
        </div>`
      : canAct
        ? `<div class="piact">
          <button class="pib adp" data-act="run" title="确认并按方案自动执行（执行前可点卡片跟模型调整方案）"><i data-lucide="play" style="width:12px;height:12px"></i>${runLabel}</button>
          <button class="pib ign" data-act="ignore" title="无需处理/噪音，忽略（会记入偏好训练）"><i data-lucide="x" style="width:12px;height:12px"></i>忽略</button>
        </div>`
        : ''
    return `<div class="pitem${it.bucket === 'done' ? ' done' : ''}${it.bucket === 'ignored' ? ' decided ign' : ''}${it.bucket === 'active' && decided ? ' decided ' + decCls : ''}" data-task="${esc(it.id)}">
      <div class="pirow">
        <span class="pidot${un && it.bucket === 'active' ? ' on' : ''}" title="${un && it.bucket === 'active' ? '需要确认' : ''}"></span>
        <span class="pic">${ic(SRC_ICON[it.source] || 'circle', 13)}</span>
        <span class="pit">${esc(it.name)}</span>
        <span class="sp"></span>
        <span class="pisrc">${esc(srcName)}</span>
        ${right}
      </div>
      ${it.summary ? `<div class="pisum"${it.verify ? ` title="核实依据：${esc(it.verify)}"` : ''}>${esc(it.summary)}</div>` : ''}
      ${steps.length ? `<div class="pistept">执行动作</div><ol class="pisteps">${steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}
      ${acts}
    </div>`
  }).join('')
  refreshIcons()
}

async function runDecide(id, decision) {
  try {
    const r = await proInvoke('decide', { taskId: id, decision })
    const label = r.decision === 'ignore' ? '已忽略' : (r.decision === 'adopt_edited' ? '已采纳（改后）' : '已采纳')
    toast(label + ' · 将据反馈定期更新偏好')
    await renderProactive()
  } catch (e) {
    toast('操作失败：' + e.message, 'err', 5000)
  }
}

// 打开某项待办的独立弹框（不切换项目视图）：可查看方案、继续对话打磨、确认执行/忽略。
// autoExec=true 时载入后直接开始执行（对应卡片上的「执行」按钮）。
async function openItemDialog(id, autoExec) {
  const it = cachedItems.find((x) => x.id === id)
  if (!it) { toast('待办信息已更新，请稍后重试', 'err'); return }
  try { await markTaskRead(id) } catch {}
  updateProactiveBadge().catch(() => {})
  openProactiveDialog({
    item: it,
    autoExec: !!autoExec,
    onChanged: () => { renderProactive().catch(() => {}) }
  })
}

async function openItem(e) {
  const card = e.target.closest('.pitem[data-task]')
  if (!card) return
  const id = card.getAttribute('data-task')
  if (!id) return
  const btn = e.target.closest('[data-act]')
  if (btn) {
    const act = btn.getAttribute('data-act')
    if (act === 'run') { await openItemDialog(id, true); return }
    if (act === 'ignore') { await runDecide(id, act); return }
  }
  await openItemDialog(id, false)
}

// 标题栏入口红点：未读/待确认的主动任务数
export async function updateProactiveBadge() {
  const btn = $('#openProactiveBtn')
  const badge = $('#openProactiveBadge')
  if (!btn || !badge) return
  let list = []
  try { list = await proInvoke('items') } catch { list = [] }
  const ids = new Set((list || []).map((x) => x.id))
  const { replyAt, readAt } = await unreadMaps()
  let unread = 0
  for (const id of ids) if ((replyAt[id] || 0) > (readAt[id] || 0)) unread++
  badge.hidden = unread === 0
  badge.textContent = unread === 0 ? '' : (unread > 99 ? '99+' : String(unread))
  btn.title = unread ? `主动任务 · ${unread} 项待确认` : '主动任务 · 从飞书/Jira 等主动发现并处理待办'
}
