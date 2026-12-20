// AI 总管整屏视图：左侧是多个独立的「总管会话」（隐藏任务，每个有自己工作目录），
// 左下是该会话的文件系统，右侧复用现有 AI 对话。
import { invoke, store, chat as chatApi, onChatEvent } from '../lib/api.js'
import { emit, isOrchestratorTask } from '../lib/state.js'
import { reloadTasks } from '../lib/data.js'
import { renderFileTree } from '../workbench/fileTree.js'
import { messageHtml } from '../workbench/chat.js'
import { openDiffTab } from '../workbench/editor.js'
import { highlightIn, enhanceMarkdown, bindMarkdownClicks } from '../components/markdown.js'
import { promptText } from '../components/modal.js'
import { showContextMenu } from '../components/contextMenu.js'
import { toast } from '../components/toast.js'
import { $, esc, ic, refreshIcons } from '../lib/ui.js'

let mountedTaskId = ''
let currentTask = null
let initialized = false
let chipClickTimer = null
// orchTaskId -> { turns: [{ uid, runId, assistantMid, live, order, nodes }], currentRunId }
const flows = new Map()
const FLOW_KEY = 'zzwork:orchflow:'
let flowUid = 0

const FLOW_STATUS = {
  created: '已创建', running: '执行中', asking: '等待确认', done: '已完成', error: '失败', timeout: '超时'
}
const FLOW_ICON = { long: 'list-todo', task: 'list-todo', board: 'kanban-square', note: 'notebook' }
const FLOW_KIND = { long: '中长期', task: '中长期', board: '看板', note: '笔记' }

function loadFlow(id) {
  try {
    const raw = localStorage.getItem(FLOW_KEY + id)
    if (!raw) return null
    const data = JSON.parse(raw) || {}
    const turns = (Array.isArray(data.turns) ? data.turns : []).map((t) => ({
      uid: ++flowUid,
      runId: t.runId || '',
      userMid: t.userMid || '',
      assistantMid: t.assistantMid || '',
      at: t.at || 0,
      live: false,
      order: Array.isArray(t.order) ? t.order : [],
      nodes: new Map((Array.isArray(t.nodes) ? t.nodes : []).map((n) => {
        // 上次进程退出时仍在执行/等待确认的节点，重新加载时不能永远显示「执行中」
        if (n && (n.status === 'running' || n.status === 'asking')) {
          return [n.key, { ...n, status: 'error', error: '上次执行已中断（应用重启）', ask: null }]
        }
        return [n.key, n]
      }))
    }))
    return { turns, currentRunId: '' }
  } catch { return null }
}

function saveFlow(id) {
  try {
    const f = flows.get(id)
    if (!f) return
    const data = {
      turns: f.turns.slice(-60).map((t) => ({
        runId: t.runId, userMid: t.userMid, assistantMid: t.assistantMid, at: t.at,
        order: t.order, nodes: [...t.nodes.values()]
      }))
    }
    localStorage.setItem(FLOW_KEY + id, JSON.stringify(data))
  } catch {}
}

function getFlow(id) {
  if (!id) return null
  let f = flows.get(id)
  if (!f) { f = loadFlow(id) || { turns: [], currentRunId: '' }; flows.set(id, f) }
  return f
}

function newTurn(id, runId, force) {
  const f = getFlow(id)
  let t = runId && !force ? f.turns.find((x) => x.runId === runId) : null
  if (t) return t
  t = { uid: ++flowUid, runId: runId || '', userMid: '', assistantMid: '', at: Date.now(), live: true, order: [], nodes: new Map() }
  f.turns.push(t)
  f.currentRunId = runId || ''
  saveFlow(id)
  return t
}

function liveTurn(id) {
  const f = getFlow(id)
  if (!f) return null
  return f.turns.find((t) => t.live && (!f.currentRunId || t.runId === f.currentRunId))
    || [...f.turns].reverse().find((t) => t.live)
    || null
}

function upsertFlowNode(turn, key, patch) {
  let n = turn.nodes.get(key)
  if (!n) {
    n = { key, name: patch.name || '任务', kind: patch.kind || 'task', taskId: patch.taskId || '', status: 'created', prompt: '', reply: '', error: '', runs: 0, ask: null, runIds: [], startedAt: 0 }
    turn.nodes.set(key, n)
    turn.order.push(key)
  }
  Object.assign(n, patch)
  return n
}

function handleFlowEvent(ev) {
  if (!ev || !ev.type) return
  const key = ev.orch || mountedTaskId
  if (!key) return
  const f = getFlow(key)
  let turn = liveTurn(key)
  if (!turn) {
    // 没有进行中的对话回合（例如应用重启后补画）：接到最近一轮，太旧则新建
    const last = f.turns[f.turns.length - 1]
    turn = last && Date.now() - (last.at || 0) < 30 * 60 * 1000 ? last : newTurn(key, '')
  }
  const nodeKey = ev.taskId || (ev.kind === 'note' ? 'note:' + (ev.path || ev.name) : ev.name || ev.taskId || 'node')
  if (ev.type === 'created') {
    upsertFlowNode(turn, nodeKey, { name: ev.name, kind: ev.kind || 'task', taskId: ev.taskId || '', status: 'created' })
  } else if (ev.type === 'run-start') {
    const prev = turn.nodes.get(nodeKey)
    upsertFlowNode(turn, nodeKey, {
      name: ev.name, kind: ev.kind || 'task', taskId: ev.taskId || '',
      status: 'running', prompt: ev.prompt || '', reply: '', error: '',
      runs: (Number(prev && prev.runs) || 0) + 1, ask: null, startedAt: Date.now()
    })
  } else if (ev.type === 'run-linked') {
    // wait:false 的第一条 run-start 还没有 runId；拿到后补记，不重复计 runs
    const prev = turn.nodes.get(nodeKey)
    const runIds = [...new Set([...(prev && prev.runIds || []), ...(ev.runId ? [ev.runId] : [])])]
    upsertFlowNode(turn, nodeKey, {
      name: ev.name, kind: ev.kind || 'task', taskId: ev.taskId || '', runIds
    })
  } else if (ev.type === 'ask') {
    const prev = turn.nodes.get(nodeKey)
    const runIds = [...new Set([...(prev && prev.runIds || []), ...(ev.runId ? [ev.runId] : [])])]
    upsertFlowNode(turn, nodeKey, {
      name: ev.name, kind: ev.kind || 'task', taskId: ev.taskId || '',
      status: 'asking', runIds,
      ask: { requestId: ev.requestId || '', runId: ev.runId || '', input: ev.input || {} }
    })
  } else if (ev.type === 'run-done') {
    const st = ev.status === 'done' && ev.ok !== false ? 'done' : ev.status === 'timeout' ? 'timeout' : 'error'
    const prev = turn.nodes.get(nodeKey)
    const runIds = [...new Set([...(prev && prev.runIds || []), ...(ev.runId ? [ev.runId] : [])])]
    upsertFlowNode(turn, nodeKey, {
      name: ev.name, kind: ev.kind || 'task', taskId: ev.taskId || '',
      status: st, reply: ev.reply || '', error: ev.error || '', ask: null, runIds
    })
  }
  saveFlow(key)
  if (key === mountedTaskId) { ensureTurnBlock(turn); renderTurn(turn) }
}

function flowUidOf(t) { return String(t.uid) }

function ensureTurnBlock(turn) {
  const inner = $('#chatInner')
  if (!inner) return null
  let block = inner.querySelector(`[data-flow-turn="${flowUidOf(turn)}"]`)
  if (block) return block
  block = document.createElement('div')
  block.className = 'orch-flow turn-flow'
  block.setAttribute('data-flow-turn', flowUidOf(turn))
  positionBlock(block, turn, inner)
  return block
}

function positionBlock(block, turn, inner) {
  let target = null
  if (turn.assistantMid) {
    try { target = inner.querySelector(`.msg[data-mid="${CSS.escape(turn.assistantMid)}"]`) } catch {}
  }
  if (!target && turn.runId) {
    try { target = inner.querySelector(`.msg.a[data-run="${CSS.escape(turn.runId)}"]`) } catch {}
  }
  if (!target && turn.userMid) {
    try { target = inner.querySelector(`.msg.u[data-mid="${CSS.escape(turn.userMid)}"]`) } catch {}
  }
  if (target) {
    // 本轮进行中时，assistant 气泡可能还没带 data-mid/data-run（流式占位）。
    // 优先挂在本轮最后一条 assistant 气泡之后，避免执行流跑到 AI 回答上方。
    if (turn.live && !turn.assistantMid && target.classList && target.classList.contains('u')) {
      let el = target.nextElementSibling, after = null
      while (el && !(el.classList && el.classList.contains('msg') && el.classList.contains('u'))) {
        if (el.classList && el.classList.contains('msg') && el.classList.contains('a')) after = el
        el = el.nextElementSibling
      }
      if (after) { if (after.nextElementSibling !== block) after.after(block); return true }
    }
    if (target.nextElementSibling !== block) target.after(block)
    return true
  }
  // 找不到锚点但块已经在正确位置：不要把它挪到整个 session 末尾
  if (block.isConnected) return true
  if (turn.live) {
    const lastA = [...inner.querySelectorAll('.msg.a')].pop()
    if (lastA) { if (lastA.nextElementSibling !== block) lastA.after(block); return true }
  }
  if (inner.lastElementChild !== block) inner.appendChild(block)
  return true
}


function askCardHtml(n, turn, blockUid) {
  const input = (n.ask && n.ask.input) || {}
  const qs = Array.isArray(input.questions) ? input.questions : []
  if (!qs.length) return ''
  const body = qs.map((q, qi) => {
    const opts = Array.isArray(q.options) ? q.options : []
    const multi = !!q.multiSelect
    return `<div class="ofq" data-qi="${qi}" data-q="${esc(q.question || '')}" data-multi="${multi ? '1' : '0'}">
      <div class="ofqt">${esc(q.question || '')}${multi ? '<span class="ofmulti">可多选</span>' : ''}</div>
      <div class="ofopts">${opts.map((o) => `<button type="button" class="ofopt" data-opt="${esc(o.label || '')}">${esc(o.label || '')}</button>`).join('')}</div>
      <input class="ofother" placeholder="其他回答（可选）">
    </div>`
  }).join('')
  return `<div class="ofask" data-turn="${esc(blockUid)}" data-node="${esc(n.key)}" data-run="${esc((n.ask && n.ask.runId) || '')}" data-request="${esc((n.ask && n.ask.requestId) || '')}">
    <div class="ofaskhd">${ic('help-circle', 12)} 子任务需要你确认</div>
    ${body}
    <div class="ofaskfoot"><button class="btn sm primary" data-ask-submit>提交确认</button><span class="ofaskerr"></span></div>
  </div>`
}

function renderTurn(turn) {
  if (!turn || !turn.order.length) return
  const inner = $('#chatInner')
  if (!inner || mountedTaskId === '') return
  const block = ensureTurnBlock(turn)
  if (!block) return
  const nodes = turn.order.map((k) => {
    const n = turn.nodes.get(k)
    if (!n) return ''
    const firstQ = n.status === 'asking' && n.ask && n.ask.input && Array.isArray(n.ask.input.questions)
      ? String((n.ask.input.questions[0] && n.ask.input.questions[0].question) || '')
      : ''
    const sub = n.status === 'asking' ? (firstQ || '等待你确认子任务的问题')
      : n.status === 'running' ? (n.prompt || '已分发，等待结果…')
        : n.status === 'created' ? '已创建，尚未执行'
          : (n.error || n.reply || '')
    const sp = (n.status === 'running' || n.status === 'asking') ? '<span class="ofsp"></span>' : ''
    const runBadge = (Number(n.runs) || 0) > 1 ? `<span class="ofrun">×${n.runs}</span>` : ''
    return `<div class="ofnode ${esc(n.status)}"${n.taskId ? ` data-trace="${esc(n.taskId)}" data-name="${esc(n.name)}" data-node="${esc(n.key)}"` : ''} title="${esc(n.name)}">
      <div class="ofh">${ic(FLOW_ICON[n.kind] || 'list-todo', 12)}${sp}<span class="ofnm">${esc(n.name)}</span><span class="ofkind ${esc(n.kind || 'task')}">${esc(FLOW_KIND[n.kind] || '中长期')}</span>${runBadge}<span class="ofst">${esc(FLOW_STATUS[n.status] || n.status)}</span></div>
      ${sub ? `<div class="ofsub">${esc(String(sub).slice(0, 160))}</div>` : ''}
      ${n.taskId && n.status !== 'asking' ? `<div class="oftrace">${ic('scan-eye', 10)} 查看过程</div>` : ''}
      ${n.status === 'asking' ? askCardHtml(n, turn, flowUidOf(turn)) : ''}
    </div>`
  }).join('')
  block.innerHTML = `<div class="ofbar"><span>执行流 · 本轮</span></div>
    <div class="ofline"><div class="ofroot">对话</div><div class="ofarrow"></div><div class="ofnodes">${nodes}</div></div>`
  block.querySelectorAll('[data-trace]').forEach((el) => {
    el.addEventListener('click', () => {
      const key = el.getAttribute('data-node') || ''
      const node = turn.nodes.get(key) || { taskId: el.getAttribute('data-trace'), name: el.getAttribute('data-name') || '任务' }
      openTaskTrace(node).catch(() => {})
    })
  })
  block.querySelectorAll('.ofask').forEach((card) => {
    card.addEventListener('click', (e) => {
      e.stopPropagation()
      const opt = e.target.closest('.ofopt')
      if (opt) {
        const q = opt.closest('.ofq')
        if (q && q.getAttribute('data-multi') === '1') opt.classList.toggle('on')
        else if (q) q.querySelectorAll('.ofopt').forEach((b) => b.classList.toggle('on', b === opt))
        return
      }
      const sub = e.target.closest('[data-ask-submit]')
      if (sub) submitFlowAsk(card, sub).catch(() => {})
    })
  })
  refreshIcons()
  const sc = $('#chatScroll')
  if (sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 180) sc.scrollTop = sc.scrollHeight
}


async function submitFlowAsk(card, btn) {
  const uid = card.getAttribute('data-turn')
  const nodeKey = card.getAttribute('data-node')
  const runId = card.getAttribute('data-run')
  const requestId = card.getAttribute('data-request')
  const f = getFlow(mountedTaskId)
  const turn = f && f.turns.find((t) => String(t.uid) === String(uid))
  const node = turn && turn.nodes.get(nodeKey)
  if (!turn || !node || !runId || !requestId) return
  const answers = {}
  card.querySelectorAll('.ofq').forEach((q) => {
    const qtext = q.getAttribute('data-q') || ''
    const other = q.querySelector('.ofother')
    const text = other ? String(other.value || '').trim() : ''
    const labels = [...q.querySelectorAll('.ofopt.on')].map((b) => b.getAttribute('data-opt') || '')
    answers[qtext] = text || labels.join(', ')
  })
  btn.disabled = true
  try {
    const ok = await invoke('chat', 'answer', { runId, requestId, answers })
    if (ok === false) throw new Error('该提问已失效（子任务可能已结束）')
    node.status = 'running'
    node.ask = null
    saveFlow(mountedTaskId)
    renderTurn(turn)
  } catch (e) {
    btn.disabled = false
    const err = card.querySelector('.ofaskerr')
    if (err) err.textContent = '提交失败：' + ((e && e.message) || e)
  }
}

// 旧版执行流没有保存消息锚点：用消息 run_id 补回 user/assistant message id，
// 保证每轮的流程图仍挂在那一轮回答后面，而不是被推到 session 末尾。
async function repairFlowAnchors() {
  if (!mountedTaskId) return
  const f = getFlow(mountedTaskId)
  if (!f || !f.turns.length) return
  const need = f.turns.filter((t) => t.runId && (!t.userMid || !t.assistantMid))
  if (!need.length) return
  let init = null
  try { init = await chatApi('init', { taskId: mountedTaskId }) } catch { return }
  const msgs = Array.isArray(init.messages) ? init.messages : []
  // 同一 runId 可能有多段执行流（运行中追加）：user/assistant 锚点只补到对应段
  const firstByRun = new Map()
  const lastByRun = new Map()
  for (const t of f.turns) {
    if (!t.runId) continue
    if (!firstByRun.has(t.runId)) firstByRun.set(t.runId, t)
    lastByRun.set(t.runId, t)
  }
  let changed = false
  for (const t of need) {
    const rid = String(t.runId)
    if (!t.userMid && firstByRun.get(t.runId) === t) {
      const u = msgs.find((m) => m.role === 'user' && String(m.run_id || '') === rid)
      if (u && u.id) { t.userMid = u.id; changed = true }
    }
    if (!t.assistantMid && lastByRun.get(t.runId) === t) {
      const a = [...msgs].reverse().find((m) => m.role === 'assistant' && String(m.run_id || '') === rid)
      if (a && a.id) { t.assistantMid = a.id; changed = true }
    }
  }
  if (changed) saveFlow(mountedTaskId)
}

function reinjectFlows() {
  const inner = $('#chatInner')
  if (!inner || !mountedTaskId) return
  const f = getFlow(mountedTaskId)
  if (!f) return
  for (const turn of f.turns) {
    if (!turn.order.length) continue
    const block = ensureTurnBlock(turn)
    positionBlock(block, turn, inner)
    // 聊天重渲染后内容会丢失，按 turn 状态重新画
    if (!block.innerHTML.trim()) renderTurn(turn)
  }
}

let traceCleanup = null
async function openTaskTrace(node) {
  if (!node || !node.taskId) return
  if (traceCleanup) { try { traceCleanup() } catch {} }
  const host = document.getElementById('modal-host')
  if (!host) return
  const taskId = node.taskId
  const title = '执行过程 · ' + (node.name || '任务')
  const mask = document.createElement('div')
  mask.className = 'zz-modal-mask zz-trace-mask'
  mask.innerHTML = `<div class="zz-authdlg zz-tracedlg" role="dialog" aria-label="${esc(title)}">
    <div class="ahd"><span class="adot"></span><span class="at">${esc(title)}</span><span class="astate" id="traceState">载入中…</span>
      <span class="sp"></span><button class="ib" data-act="close" title="关闭">${ic('x', 14)}</button></div>
    <div class="abody" id="traceBody"></div>
  </div>`
  host.appendChild(mask)
  const body = mask.querySelector('#traceBody')
  const stateEl = mask.querySelector('#traceState')
  let closed = false
  let timer = null
  let firstPaint = true
  let shouldPoll = false
  let messageList = []

  const close = () => {
    if (closed) return
    closed = true
    if (timer) { clearInterval(timer); timer = null }
    document.removeEventListener('keydown', onKey, true)
    mask.remove()
    traceCleanup = null
  }
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close() } }
  document.addEventListener('keydown', onKey, true)
  mask.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act="close"]')
    if (b) close()
  })
  mask.addEventListener('mousedown', (e) => { if (e.target === mask) close() })
  // 执行过程里的「打开完整 diff / 全部」：聊天主区的点击委托只挂在 #chatInner，这里需要单独处理
  body.addEventListener('click', (e) => {
    const ob = e.target.closest('[data-open-diff]')
    if (!ob) return
    e.preventDefault()
    e.stopPropagation()
    const box = ob.closest('.diffbox')
    const mid = box && box.getAttribute('data-mid')
    const msg = messageList.find((m) => String(m.id) === String(mid))
    const files = (msg && msg.meta && Array.isArray(msg.meta.files)) ? msg.meta.files : []
    if (!files.length) return
    const v = ob.getAttribute('data-open-diff')
    const f = v === 'all' ? null : files[Number(v)]
    const picked = v === 'all' ? files : (f ? [f] : [])
    if (!picked.length) return
    const title = v === 'all' ? '本次修改' : (f.path || 'diff')
    close()
    if (node.taskId) {
      // 跳到任务本身，再在对应任务下打开 diff 标签页
      emit('open-task-diff', { taskId: node.taskId, files: picked, title })
      return
    }
    // 极少数没有 taskId 的旧节点：退回当前上下文打开
    const root = document.querySelector('#zzv')
    if (root) root.classList.remove('orch')
    hideOrchestratorRail()
    openDiffTab(picked, title).catch(() => {})
  })
  traceCleanup = close

  const render = async () => {
    let init = null
    try { init = await chatApi('init', { taskId }) } catch {}
    if (!init || closed) return
    const parseMeta = (v) => {
      if (!v) return {}
      if (typeof v === 'object') return v
      try { return JSON.parse(v) || {} } catch { return {} }
    }
    const all = (Array.isArray(init.messages) ? init.messages : []).map((m) => ({ ...m, meta: parseMeta(m.meta) }))
    messageList = all
    let runIds = Array.isArray(node.runIds) ? node.runIds.slice() : []
    if (node.runId && !runIds.includes(node.runId)) runIds.push(node.runId)
    let groups = []
    if (runIds.length) {
      groups = runIds.map((rid) => ({ rid, msgs: all.filter((m) => String(m.run_id || '') === String(rid)) })).filter((g) => g.msgs.length)
    }
    if (!groups.length) {
      let idx = -1
      for (let i = all.length - 1; i >= 0; i--) { if (all[i].role === 'user') { idx = i; break } }
      groups = [{ rid: node.runId || '', msgs: idx >= 0 ? all.slice(idx) : all.slice(-8) }]
    }
    const live = init.live && (!runIds.length || runIds.includes(init.live.runId)) ? init.live : null
    shouldPoll = !!live || node.status === 'running' || node.status === 'asking'
    if (!shouldPoll && timer) { clearInterval(timer); timer = null }
    const openDetails = [...body.querySelectorAll('details')].map((d) => d.open)
    let html = ''
    groups.forEach((g, gi) => {
      if (groups.length > 1) html += `<div class="trace-run">第 ${gi + 1} 次执行${g.rid ? ' · ' + esc(String(g.rid)) : ''}</div>`
      html += g.msgs.map((m) => messageHtml(m, { agentName: (m.meta && (m.meta.agentName || m.meta.modelName)) || '子任务' })).join('')
    })
    if (live) {
      html += messageHtml({
        role: 'assistant', content: live.content || '', kind: 'text', stream: true,
        meta: { parts: live.parts || [], plan: live.plan || [], runId: live.runId }
      }, { agentName: '子任务' })
    }
    body.innerHTML = html || '<div class="aempty">暂无执行过程</div>'
    const root = (init.task && init.task.path) || ''
    body.querySelectorAll('.abody').forEach((b) => {
      highlightIn(b)
      enhanceMarkdown(b, { root })
      bindMarkdownClicks(b)
    })
    // 展开思考/工具调用分组，直接展示完整执行过程
    body.querySelectorAll('details.workbox').forEach((d) => { d.open = true })
    const toolCount = body.querySelectorAll('.workbox').length
    stateEl.textContent = (live ? '执行中…' : (node.status === 'done' ? '已完成' : node.status === 'error' ? '失败' : '已结束')) +
      (toolCount ? ' · ' + toolCount + ' 组工具过程' : '')
    if (firstPaint) {
      // 打开即定位到思考/工具过程（用户提示词在上方，可自行上滚）
      const wb = body.querySelector('.workbox')
      body.scrollTop = wb ? Math.max(0, wb.offsetTop - 12) : 0
      firstPaint = false
    }
    else {
      const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 120
      if (nearBottom) body.scrollTop = body.scrollHeight
    }
  }

  await render()
  // 已结束的执行过程是静态的，不再轮询，避免几秒后重新渲染把你刚展开的文件 diff 收起
  if (!closed && shouldPoll) timer = setInterval(() => { render().catch(() => {}) }, 2500)
}

function timeLabel(t) {
  const v = t && (t.updated_at || t.created_at)
  if (!v) return ''
  try { return new Date(v).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }) } catch { return '' }
}

// 子任务后台跑完/仍在跑：事件可能因为重启或 wait:false 丢失，定期用 runs.list 校准执行流
let reconcileTimer = null
function startFlowWatch() {
  if (reconcileTimer) return
  reconcileTimer = setInterval(() => { reconcileFlow().catch(() => {}) }, 5000)
}
async function reconcileFlow() {
  if (!mountedTaskId) return
  const f = getFlow(mountedTaskId)
  if (!f || !f.turns.length) return
  const ids = new Set()
  for (const t of f.turns) {
    for (const n of t.nodes.values()) {
      if (!n.taskId) continue
      const staleError = n.status === 'error' && /子任务未返回结果|本轮已结束|上一轮已结束/.test(n.error || '')
      // 刚 run-start、还没关联 runId 的节点也要校准：否则可能被任务上一条旧 run 标成已完成
      const unlinked = !!n.startedAt && !(Array.isArray(n.runIds) ? n.runIds.length : 0)
      if (n.status === 'running' || n.status === 'asking' || staleError || unlinked) ids.add(n.taskId)
    }
  }
  if (!ids.size) return
  const state = new Map()
  for (const taskId of ids) {
    try {
      const runs = await store('runs.list', { taskId })
      const last = Array.isArray(runs) && runs.length ? runs[runs.length - 1] : null
      if (last) state.set(taskId, last)
    } catch {}
  }
  let changed = false
  for (const t of f.turns) {
    for (const n of t.nodes.values()) {
      const last = n.taskId && state.get(n.taskId)
      if (!last) continue
      // 只认属于这个节点的运行记录：runIds 精确匹配；刚 run-start 还没拿到 runId 时，
      // 用启动时间排除该任务上一条已完成的旧 run（否则新节点会被旧结果直接标成已完成）。
      const runIds = Array.isArray(n.runIds) ? n.runIds : []
      const lastAt = Date.parse(last.started_at || '') || 0
      const nodeAt = Number(n.startedAt) || 0
      const belongs = runIds.includes(last.id)
        || (!!nodeAt && lastAt >= nodeAt - 5000)
        || (!runIds.length && !nodeAt)
      if (!belongs) continue
      if (last.status === 'running') {
        if (n.status !== 'running' && n.status !== 'asking') { n.status = 'running'; n.error = ''; n.reply = ''; changed = true }
        continue
      }
      if (n.status === 'asking') continue
      if (last.status === 'done') {
        if (n.status !== 'done') {
          n.status = 'done'; n.error = ''; n.ask = null
          if (last.result && String(last.result).trim()) n.reply = String(last.result).slice(0, 600)
          changed = true
        }
      } else if (last.status === 'error' || last.status === 'stopped' || last.status === 'interrupted') {
        if (n.status !== 'error') {
          n.status = 'error'
          n.error = last.error || (last.status === 'stopped' ? '子任务已中止' : '子任务执行失败')
          n.ask = null
          changed = true
        }
      }
    }
  }
  if (changed) {
    saveFlow(mountedTaskId)
    for (const t of f.turns) { if (t.order.length) { ensureTurnBlock(t); renderTurn(t) } }
  }
}

export function initOrchestratorView() {
  if (initialized) return
  initialized = true
  const btn = $('#orchNewSession')
  if (btn) btn.addEventListener('click', () => { newSession().catch(() => {}) })
  try { window.zzwork.on('orchestrator:flow', handleFlowEvent) } catch {}
  startFlowWatch()
  onChatEvent((ev) => {
    if (!ev || ev.taskId !== mountedTaskId) return
    if (ev.type === 'taskRenamed') {
      // 第一轮后自动命名 / 用户重命名：同步侧栏和顶部标题
      if (currentTask && currentTask.id === ev.taskId) currentTask = { ...currentTask, name: ev.name }
      reloadTasks().then(() => {
        refreshSessions().catch(() => {})
        emit('tasks-changed')
      }).catch(() => {})
      return
    }
    const f = getFlow(mountedTaskId)
    // 每次用户发消息 = 一段执行流：普通消息新开一轮；运行中追加（injected）也新开一段，
    // 但复用同一个 runId。否则追加后新分发的子任务会混进上一段流程图，状态互相覆盖。
    if (ev.type === 'user') {
      for (const t of f.turns) t.live = false
      const t = newTurn(mountedTaskId, ev.runId || '', !!ev.injected)
      t.live = true
      t.at = Date.now()
      t.userMid = ev.messageId || t.userMid || ''
      f.currentRunId = t.runId
      saveFlow(mountedTaskId)
      return
    }
    if (ev.type === 'done') {
      const same = ev.runId ? f.turns.filter((x) => x.runId === ev.runId) : []
      const t = (same.length && ([...same].reverse().find((x) => x.live) || same[same.length - 1])) || liveTurn(mountedTaskId)
      if (t) {
        for (const x of f.turns) if (x.runId === t.runId || x === t) x.live = false
        t.assistantMid = ev.messageId || t.assistantMid || ''
        t.at = Date.now()
        if (f.currentRunId === t.runId) f.currentRunId = ''
        saveFlow(mountedTaskId)
        if (t.order.length) { ensureTurnBlock(t); renderTurn(t) }
        reinjectFlows()
      }
      refreshSessions().catch(() => {})
      return
    }
    if (ev.type === 'orchestrate') refreshSessions().catch(() => {})
  })

  // 聊天整段重渲染会清掉我们插入的执行流块：DOM 变化后按 turn 重新挂回去
  const inner = $('#chatInner')
  if (inner) {
    let timer = null
    const mo = new MutationObserver(() => {
      if (timer) return
      timer = setTimeout(() => { timer = null; reinjectFlows() }, 40)
    })
    mo.observe(inner, { childList: true })
  }
}

export async function mountOrchestratorRail(task, opts = {}) {
  if (!task) return
  const rail = $('#aiRail')
  if (rail) rail.hidden = false
  const same = mountedTaskId === task.id
  mountedTaskId = task.id
  currentTask = task
  if (!same) await refreshFileTree(opts)
  await refreshSessions()
  repairFlowAnchors().then(() => reinjectFlows()).catch(() => {})
  setTimeout(() => reinjectFlows(), 60)
  setTimeout(() => { repairFlowAnchors().then(() => reinjectFlows()).catch(() => {}) }, 400)
}

export function hideOrchestratorRail() {
  const rail = $('#aiRail')
  if (rail) rail.hidden = true
  mountedTaskId = ''
  currentTask = null
}

async function refreshFileTree(opts) {
  const host = $('#orchFiles')
  if (!host || !currentTask) return
  await renderFileTree(host, {
    task: currentTask,
    ...(opts && typeof opts.onOpenFile === 'function'
      ? { onOpenFile: async (p, name) => { try { await opts.onOpenFile(p, name) } catch {} } }
      : {})
  })
}

// 旧的会话名带「AI 」前缀，展示时统一成「对话 / 对话 N」
function sessionLabel(raw) {
  const s = String(raw || '').trim()
  if (!s || s === 'AI 总管') return '对话'
  if (s === 'AI 对话') return '对话'
  if (s.startsWith('AI 对话 ')) return '对话 ' + s.slice('AI 对话 '.length).trim()
  return s
}

async function refreshSessions() {
  const host = $('#orchSessions')
  if (!host) return
  let list = []
  try { list = await store('tasks.list') } catch { list = [] }
  list = (Array.isArray(list) ? list : []).filter(isOrchestratorTask)
    .sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')))
  if (!list.length) {
    host.innerHTML = '<div class="empty">还没有会话</div>'
    return
  }
  host.innerHTML = list.map((t) => {
    const name = sessionLabel(t.name)
    return `<div class="orschip${t.id === mountedTaskId ? ' on' : ''}" data-tid="${esc(t.id)}" title="${esc(name)} · 双击重命名">
      <span>${esc(name)}</span><span style="float:right;color:var(--faint);font-size:10px">${esc(timeLabel(t))}</span>
    </div>`
  }).join('')
  host.querySelectorAll('[data-tid]').forEach((el) => {
    const tid = el.getAttribute('data-tid')
    const task = list.find((t) => t.id === tid)
    // 延迟选中，给双击重命名留出判定窗口；否则第一下点击会重渲染侧栏，双击事件落空
    el.addEventListener('click', () => {
      if (!tid) return
      if (chipClickTimer) clearTimeout(chipClickTimer)
      chipClickTimer = setTimeout(() => {
        chipClickTimer = null
        if (tid !== mountedTaskId) emit('select-task', tid)
      }, 240)
    })
    el.addEventListener('dblclick', (e) => {
      if (chipClickTimer) { clearTimeout(chipClickTimer); chipClickTimer = null }
      e.preventDefault()
      renameSession(task).catch(() => {})
    })
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      showContextMenu(e.clientX, e.clientY, [
        { label: '重命名…', icon: 'pencil-line', action: () => renameSession(task).catch(() => {}) }
      ])
    })
  })
  refreshIcons()
}

// 会话名保存在隐藏任务上；重命名后刷新侧栏即可，不影响会话上下文
async function renameSession(task) {
  if (!task) return
  const cur = sessionLabel(task.name)
  const name = await promptText('重命名对话', '会话名称', cur)
  const next = String(name || '').trim()
  if (!next || next === cur) return
  try {
    await store('tasks.update', { id: task.id, patch: { name: next } })
    await reloadTasks()
    if (currentTask && currentTask.id === task.id) currentTask = { ...currentTask, name: next }
    await refreshSessions()
    toast('会话已重命名')
  } catch (e) {
    toast('重命名失败：' + ((e && e.message) || e), 'err', 4000)
  }
}

async function newSession() {
  const r = await invoke('orchestrator', 'new')
  if (!r || !r.taskId) return
  await reloadTasks()
  emit('select-task', r.taskId)
}
