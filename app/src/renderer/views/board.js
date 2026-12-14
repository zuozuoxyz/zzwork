// 短期任务看板：卡片复用 tasks(scope='board')，进行中卡片内嵌 AI 会话
import { invoke, store, env as envApi, chat as chatApi, onChatEvent, fsapi } from '../lib/api.js'
import { state, emit, on, modelsForAgent } from '../lib/state.js'
import { $, esc, ic, refreshIcons } from '../lib/ui.js'
import { reloadBoard } from '../lib/data.js'
import { renderMarkdown, openImageZoom, bindMarkdownClicks } from '../components/markdown.js'
import { markTaskRead } from '../lib/unread.js'
import { buildImageAttachment, imagesFromPaste, ATTACH_MAX, messageHtml } from '../workbench/chat.js'
import { openDiffTab } from '../workbench/editor.js'
import { toast } from '../components/toast.js'

const boardInvoke = (m, p) => invoke('board', m, p || {})

// 允许拖动的列 → 允许的目标列：未开始→进行中（开始，AI 自动作答）或直接→已完成（归档），待审核→已完成（归档），已完成→待审核（打回）
const DRAG_TARGET = { todo: ['doing', 'done'], review: ['done'], done: ['review'] }
let dragId = null
// 正在启动作答的卡片：期间禁止再次拖动/重复触发，避免连拖两次跑出重复对话
const pendingStart = new Set()

export function initBoardView() {
  const nb = $('#boardNewBtn')
  if (nb) nb.addEventListener('click', () => newCard().catch((e) => toast(e.message, 'err')))
  const rb = $('#boardRefreshBtn')
  if (rb) rb.addEventListener('click', () => renderBoard().catch((e) => toast(e.message, 'err')))
  const body = $('#boardBody')
  if (body) {
    body.addEventListener('click', (e) => {
      if (e.target.closest('[data-newcard]')) { newCard().catch((err) => toast(err.message, 'err')); return }
      const stopEl = e.target.closest('[data-stop]')
      if (stopEl) {
        const c = state.boardCards.find((x) => x.id === stopEl.getAttribute('data-stop'))
        if (c) stopCard(c).catch((err) => toast(err.message, 'err'))
        return
      }
      const cardEl = e.target.closest('.bcard[data-card]')
      if (!cardEl) return
      const card = state.boardCards.find((c) => c.id === cardEl.getAttribute('data-card'))
      if (!card) return
      openCard(card).catch((err) => toast(err.message, 'err'))
    })
    body.addEventListener('dragstart', onDragStart)
    body.addEventListener('dragend', clearDrag)
    body.addEventListener('dragover', onDragOver)
    body.addEventListener('dragleave', onDragLeave)
    body.addEventListener('drop', onDrop)
  }
  // 总管/文件监听等外部创建/更新任务后，看板打开时即时刷新
  on('tasks-changed', () => {
    if (state.mode === 'board' || state.pane === 'board') renderBoard().catch(() => {})
  })
  // 卡片执行完被自动命名后：更新本地名称并在看板视图下即时重绘
  onChatEvent((ev) => {
    if (!ev || ev.type !== 'taskRenamed') return
    const c = state.boardCards.find((x) => x.id === ev.taskId)
    if (c) c.name = ev.name
    if (state.mode === 'board' || state.pane === 'board') renderBoard().catch(() => {})
  })
}

function clearDropHl() {
  document.querySelectorAll('#boardBody .bcolb.drop-hl').forEach((el) => el.classList.remove('drop-hl'))
}
function clearDrag() {
  dragId = null
  clearDropHl()
  document.querySelectorAll('#boardBody .bcard.dragging').forEach((el) => el.classList.remove('dragging'))
}
function onDragStart(e) {
  const cardEl = e.target.closest && e.target.closest('.bcard[data-card]')
  if (!cardEl) return
  const card = state.boardCards.find((c) => c.id === cardEl.getAttribute('data-card'))
  if (!card || !DRAG_TARGET[card.status] || pendingStart.has(card.id)) { e.preventDefault(); return }
  dragId = card.id
  cardEl.classList.add('dragging')
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    try { e.dataTransfer.setData('text/plain', card.id) } catch {}
  }
}
function onDragOver(e) {
  if (!dragId) return
  const card = state.boardCards.find((c) => c.id === dragId)
  const col = e.target.closest && e.target.closest('.bcol[data-col]')
  const allowed = card && DRAG_TARGET[card.status]
  if (!card || !col || !allowed || !allowed.includes(col.getAttribute('data-col'))) { clearDropHl(); return }
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  const bodyEl = col.querySelector('.bcolb')
  if (bodyEl && !bodyEl.classList.contains('drop-hl')) { clearDropHl(); bodyEl.classList.add('drop-hl') }
}
function onDragLeave(e) {
  const col = e.target.closest && e.target.closest('.bcol[data-col]')
  const bodyEl = col && col.querySelector('.bcolb')
  if (bodyEl && !bodyEl.contains(e.relatedTarget)) bodyEl.classList.remove('drop-hl')
}
function onDrop(e) {
  if (!dragId) return
  const card = state.boardCards.find((c) => c.id === dragId)
  const col = e.target.closest && e.target.closest('.bcol[data-col]')
  const target = col && col.getAttribute('data-col')
  const allowed = card && DRAG_TARGET[card.status]
  clearDrag()
  if (!card || !target || !allowed || !allowed.includes(target)) return
  e.preventDefault()
  if (target === 'doing') {
    // 只允许「未开始 → 进行中」；已在启动中则忽略重复拖动
    if (card.status !== 'todo' || pendingStart.has(card.id)) return
    pendingStart.add(card.id)
    // 乐观移动：立刻挪进「进行中」，避免“拖了没反应”再拖一次导致重复作答
    card.status = 'doing'
    const body = $('#boardBody')
    if (body) { renderKanban(body); refreshIcons() }
    startCard(card, { openChat: false })
      .catch((err) => { card.status = 'todo'; toast(err.message, 'err'); renderBoard().catch(() => {}) })
      .finally(() => pendingStart.delete(card.id))
  } else if (target === 'done') finishCard(card).catch((err) => toast(err.message, 'err'))
  else if (target === 'review') reopenCard(card).catch((err) => toast(err.message, 'err'))
}

export async function renderBoard() {
  try { await reloadBoard() } catch {}
  await renderSide()
  const body = $('#boardBody')
  if (!body) return
  renderKanban(body)
  refreshIcons()
}

// 本机环境里已安装可用的执行体 id 集合；无识别结果返回 null（不过滤）
async function localAvailableAgentIds() {
  const localEnv = state.envs.find((e) => e.kind === 'local') || { id: 'local', kind: 'local', config: {} }
  let det = state.detected[localEnv.id]
  if (!det) {
    try {
      const r = await envApi('detect', { id: localEnv.id, kind: 'local' })
      if (r && Array.isArray(r.list)) { det = { list: r.list, at: Date.now() }; state.detected[localEnv.id] = det }
    } catch {}
  }
  return det ? new Set(det.list.filter((a) => a.ok).map((a) => a.id)) : null
}

// 侧栏：基本信息配置（统一作用于看板所有卡片）
async function renderSide() {
  const el = $('#boardSideBody')
  if (!el) return
  let cfg = { model_id: '', agent_id: '', skillExclude: [], mcpExclude: [] }
  try { cfg = await boardInvoke('config') } catch {}
  const allowedModels = modelsForAgent(cfg.agent_id)
  const dflt = allowedModels.find((m) => m.is_default) || allowedModels[0] || null
  const allAgents = state.agents.length ? state.agents : [{ id: 'claude-code', name: 'Claude Code', kind: 'cli' }]
  const okIds = await localAvailableAgentIds()
  const availAgents = okIds ? allAgents.filter((a) => a.kind === 'external' || okIds.has(a.id)) : allAgents
  const agents = availAgents.length ? availAgents : allAgents
  const skills = state.skills.filter((s) => s.env_id === 'global')
  const mcps = state.mcp.filter((m) => m.env_id === 'global')
  const exS = cfg.skillExclude || []
  const exM = cfg.mcpExclude || []
  const skillRows = skills.length ? skills.map((s) => `<label class="chkchip${exS.includes(s.id) ? ' off' : ''}" title="${esc(s.description || s.name)}">
      <input type="checkbox" data-skill="${esc(s.id)}" ${exS.includes(s.id) ? '' : 'checked'}><span>${esc(s.name)}</span></label>`).join('')
    : `<div class="hint">未发现 Skills，可在 Skills 视图扫描</div>`
  const mcpRows = mcps.length ? mcps.map((m) => `<label class="chkrow">
      <input type="checkbox" data-mcp="${esc(m.id)}" ${exM.includes(m.id) ? '' : 'checked'}>
      <span class="nm">${esc(m.name)}</span><span class="ds">${esc(m.type || 'stdio')}</span></label>`).join('')
    : `<div class="hint">未发现 MCP 服务</div>`

  el.innerHTML = `<div class="bside-cfg">
    <div class="bsc-sub">统一作用于看板内所有卡片</div>
    <label class="bsc-k">模型</label>
    <select class="sel2" id="boardModelSel">
      <option value="" ${cfg.model_id ? '' : 'selected'}>（默认：${dflt ? esc(dflt.name) : '未配置'}）</option>
      ${modelGroupsHtml(cfg.agent_id, cfg.model_id)}
    </select>
    <label class="bsc-k">执行体</label>
    <select class="sel2" id="boardAgentSel">
      <option value="" ${cfg.agent_id ? '' : 'selected'}>（自动：本机 CLI 优先）</option>
      ${agents.map((a) => `<option value="${esc(a.id)}" ${a.id === cfg.agent_id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
    </select>
    <div class="bsc-sec">Skills<span>取消勾选即禁用</span></div>
    <div class="chklist chips" id="boardSkillToggles">${skillRows}</div>
    <div class="bsc-sec">MCP<span>取消勾选即禁用</span></div>
    <div class="chklist" id="boardMcpToggles">${mcpRows}</div>
  </div>`
  refreshIcons()

  const save = async () => {
    const next = {
      model_id: $('#boardModelSel').value,
      agent_id: $('#boardAgentSel').value,
      skillExclude: [...el.querySelectorAll('#boardSkillToggles input[data-skill]')].filter((i) => !i.checked).map((i) => i.getAttribute('data-skill')),
      mcpExclude: [...el.querySelectorAll('#boardMcpToggles input[data-mcp]')].filter((i) => !i.checked).map((i) => i.getAttribute('data-mcp'))
    }
    try { await boardInvoke('saveConfig', next); toast('看板配置已保存') } catch (e) { toast('保存失败：' + e.message, 'err') }
  }
  $('#boardModelSel').addEventListener('change', save)
  $('#boardAgentSel').addEventListener('change', async () => { await save(); renderSide() })
  el.querySelectorAll('#boardSkillToggles input, #boardMcpToggles input').forEach((i) => i.addEventListener('change', () => {
    const chip = i.closest('.chkchip')
    if (chip) chip.classList.toggle('off', !i.checked)
    save()
  }))
}

function modelGroupsHtml(agentId, selectedId) {
  const allowed = modelsForAgent(agentId)
  const groups = []
  const used = new Set()
  for (const p of state.providers) {
    const ms = allowed.filter((m) => m.provider_id === p.id)
    if (!ms.length) continue
    ms.forEach((m) => used.add(m.id))
    groups.push(`<optgroup label="${esc(p.name)}">${ms.map((m) => `<option value="${esc(m.id)}" ${m.id === selectedId ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</optgroup>`)
  }
  const rest = allowed.filter((m) => !used.has(m.id))
  if (rest.length) groups.push(`<optgroup label="未分组">${rest.map((m) => `<option value="${esc(m.id)}" ${m.id === selectedId ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</optgroup>`)
  // 当前模型不属于该执行体的协议类型：仍保留可见，提示用户换选
  if (selectedId && !allowed.some((m) => m.id === selectedId)) {
    const cur = state.models.find((m) => m.id === selectedId)
    if (cur) {
      const p = state.providers.find((x) => x.id === cur.provider_id)
      groups.push(`<optgroup label="${esc(p ? p.name : '当前模型')}（与执行体不匹配）"><option value="${esc(cur.id)}" selected>${esc(cur.name)}</option></optgroup>`)
    }
  }
  return groups.join('')
}

function renderKanban(body) {
  const cols = [
    { key: 'todo', label: '未开始' },
    { key: 'doing', label: '进行中' },
    { key: 'review', label: '待审核' },
    { key: 'done', label: '已完成' }
  ]
  const by = (k) => state.boardCards.filter((c) => c.status === k)
  const cardHtml = (c) => {
    const content = String((c.meta && c.meta.content) || '')
    const brief = content.length > 120 ? content.slice(0, 120) + '…' : content
    const draggable = !!DRAG_TARGET[c.status]
    const stop = c.status === 'doing'
      ? `<button class="bstop" data-stop="${esc(c.id)}" title="停止并转入待审核">${ic('square', 10)}</button>`
      : ''
    return `<div class="bcard ${esc(c.status)}${draggable ? ' draggable' : ''}" data-card="${esc(c.id)}"${draggable ? ' draggable="true"' : ''}>
      <div class="bct">${esc(c.name)}${stop}</div>
      ${brief ? `<div class="bcc">${esc(brief)}</div>` : '<div class="bcc empty">（无内容）</div>'}
    </div>`
  }
  const colBody = (k) => {
    const cards = by(k).map(cardHtml).join('')
    if (k === 'todo') {
      return `${cards}<button class="baddcard" data-newcard="1"><i data-lucide="plus" style="width:12px;height:12px"></i> 新建任务</button>`
    }
    return cards || '<div class="hint">暂无卡片</div>'
  }
  body.innerHTML = `<div class="boardcols">
    ${cols.map((col) => `<div class="bcol" data-col="${col.key}">
      <div class="bcolh"><span>${col.label}</span><span class="bn">${by(col.key).length}</span></div>
      <div class="bcolb">${colBody(col.key)}</div>
    </div>`).join('')}
  </div>`
  refreshIcons()
}

async function newCard() {
  const r = await openEditor({ name: '', meta: {} }, false)
  if (!r || !r.save) return
  try {
    await boardInvoke('create', { title: r.title, content: r.content, attachments: r.attachments || [] })
    await renderBoard()
  } catch (e) { toast('创建失败：' + e.message, 'err') }
}

async function startCard(card, opts = {}) {
  const open = opts.openChat !== false
  const r = await boardInvoke('start', { id: card.id })
  await renderBoard()
  if (open) {
    emit('open-card-tab', { card: { ...card, status: 'doing' }, sessionId: r && r.sessionId })
  } else if (r && r.runId) {
    // 后台执行：等运行结束后刷新看板（作答完成会自动进入待审核），不弹任何框
    await waitRun(r.runId)
    await renderBoard().catch(() => {})
  }
}

async function finishCard(card) {
  try { await boardInvoke('finish', { id: card.id }); await renderBoard() } catch (e) { toast(e.message, 'err') }
}

// 已完成打回待审核：直接改状态，不重新作答
async function reopenCard(card) {
  try { await store('tasks.update', { id: card.id, patch: { status: 'review' } }); await renderBoard() } catch (e) { toast(e.message, 'err') }
}

// 手动停止进行中的卡片：终止运行并转入待审核
async function stopCard(card) {
  try {
    await boardInvoke('stop', { id: card.id })
    await renderBoard()
    toast('已停止，转入待审核')
  } catch (e) { toast('停止失败：' + e.message, 'err') }
}

async function openCard(card) {
  if (!card) return
  // 未开始的临时任务点开是「编辑」，不打开 AI 对话标签；进行中/待审核/已完成进入对话标签
  if (card.status === 'todo') { await editCard(card); return }
  emit('open-card-tab', { card })
}

async function editCard(card) {
  if (card && card.status && card.status !== 'todo') { toast('只有未开始的临时任务才能编辑', 'err'); return }
  const r = await openEditor(card, true)
  if (!r || r.cancel) return
  try {
    await boardInvoke('update', { id: card.id, title: r.title, content: r.content, attachments: r.attachments || [] })
    // 仅保存：不打开对话标签，停留在看板
    await renderBoard()
  } catch (e) { toast('保存失败：' + e.message, 'err') }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function waitRun(runId) {
  if (!runId) return
  for (let i = 0; i < 900; i++) {
    let r = null
    try { r = await store('runs.get', { id: runId }) } catch { return }
    if (!r || r.status !== 'running') return
    await sleep(400)
  }
}

function showModal(inner) {
  const host = document.getElementById('modal-host')
  const mask = document.createElement('div')
  mask.className = 'zz-modal-mask'
  mask.innerHTML = `<div class="zz-modal bmodal">${inner}</div>`
  host.appendChild(mask)
  refreshIcons()
  return { mask, close: () => mask.remove() }
}

function openEditor(card, existing) {
  return new Promise((resolve) => {
    const content = String((card.meta && card.meta.content) || '')
    const { mask, close } = showModal(`
      <div class="mt">${existing ? '编辑任务' : '新建任务'}</div>
      <div class="bform">
        <label class="blab">任务名称</label>
        <input class="binput" id="bcTitle" placeholder="给这个任务起个名字" value="${esc(card.name || '')}">
        <label class="blab">任务详情</label>
        <textarea class="bta" id="bcContent" placeholder="描述要做的事，AI 会据此作答（可粘贴图片）">${esc(content)}</textarea>
        <div class="attstrip" id="bcAttachEd"></div>
      </div>
      <div class="bfoot">
        <span class="sp"></span>
        <button class="btn" data-act="cancel">取消</button>
        <button class="btn pri" data-act="save">保存</button>
      </div>`)
    let editAtt = (card.meta && Array.isArray(card.meta.attachments))
      ? card.meta.attachments.filter((a) => a && a.dataUrl).map((a) => ({ ...a, id: a.id || ('att-' + Math.random().toString(36).slice(2)) }))
      : []
    const edStrip = mask.querySelector('#bcAttachEd')
    const edContent = mask.querySelector('#bcContent')
    const renderEdAtt = () => {
      edStrip.classList.toggle('on', editAtt.length > 0)
      edStrip.innerHTML = editAtt.map((a) =>
        `<div class="attchip" title="${esc(a.name)}"><img src="${esc(a.thumb || a.dataUrl)}" alt="">
           <button class="attx" data-rm="${esc(a.id)}" title="移除">×</button></div>`).join('')
    }
    renderEdAtt()
    edContent.addEventListener('paste', (e) => {
      const files = imagesFromPaste(e)
      if (!files.length) return
      e.preventDefault()
      const room = ATTACH_MAX - editAtt.length
      if (room <= 0) { toast(`最多 ${ATTACH_MAX} 张图片`, 'warn'); return }
      files.slice(0, room).forEach(async (f) => {
        const a = await buildImageAttachment(f)
        if (a) { editAtt.push(a); renderEdAtt() }
      })
    })
    edStrip.addEventListener('click', (e) => {
      const btn = e.target.closest && e.target.closest('[data-rm]')
      if (!btn) return
      editAtt = editAtt.filter((a) => a.id !== btn.getAttribute('data-rm'))
      renderEdAtt()
    })
    const finish = (v) => { close(); resolve(v) }
    const collect = () => ({
      title: mask.querySelector('#bcTitle').value.trim() || '未命名任务',
      content: mask.querySelector('#bcContent').value,
      attachments: editAtt.map(({ name, mime, dataUrl, thumb, size }) => ({ name, mime, dataUrl, thumb, size }))
    })
    mask.querySelector('[data-act="cancel"]').addEventListener('click', () => finish({ cancel: true }))
    mask.querySelector('[data-act="save"]').addEventListener('click', () => finish({ save: true, ...collect() }))
    // 回车保存、Esc 取消，避免只能靠点按钮关闭
    mask.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); finish({ cancel: true }) }
      else if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && (e.ctrlKey || e.metaKey)) { e.preventDefault(); finish({ save: true, ...collect() }) }
    })
    setTimeout(() => { const t = mask.querySelector('#bcTitle'); if (t) t.focus() }, 30)
  })
}

function cardMeta(m) {
  if (!m) return {}
  if (typeof m === 'object') return m
  try { return JSON.parse(m) } catch { return {} }
}
// 消息渲染复用项目 AI 对话的 messageHtml：工作框、工具分组、diff 卡片、辅助卡片、
// 时间/耗时/token/执行体脚注、用户气泡等展示与交互保持一致。
function cardMsgHtml(m) {
  return messageHtml(m, { agentName: '' })
}

function chatHtml(card) {
  return `
    <div class="cardchat-h">
      <span class="cardchat-t" title="${esc(card.name || '')}">${esc(card.name || '')}</span>
      <span class="bsub" id="bcStatus">进行中</span>
      <span class="sp"></span>
      <button class="btn sm" data-cardedit title="编辑名称与详情">${ic('pencil', 12)}<span>编辑</span></button>
    </div>
    <div class="bchat" id="bcMsgs"><div class="hint">加载中…</div></div>
    <div class="comp bcomp" id="bcInWrap">
      <div class="qstrip" id="bcQueue"></div>
      <div class="attstrip" id="bcAttach"></div>
      <div class="cwrap">
        <textarea class="inp" id="bcInput" rows="1" placeholder="继续发送…（Enter 发送，Shift+Enter 换行，可粘贴图片）" spellcheck="false"></textarea>
        <button class="stopbtn" data-act="stop" style="display:none">停止</button>
        <button class="send" data-act="send">发送</button>
      </div>
    </div>`
}

// 把看板卡片的 AI 对话挂载到常驻宿主（#cardChat），数据走 board 管线；返回 cleanup
export function mountCardChat(hostEl, card, preset) {
  const pre = preset && typeof preset === 'object' ? preset : { sessionId: preset || '' }
  hostEl.innerHTML = chatHtml(card)
  markTaskRead(card.id)
  const box = hostEl.querySelector('#bcMsgs')
  // 对话/详情里的链接：交给系统浏览器或忽略，绝不让主窗口跳转（否则会覆盖整个应用）
  bindMarkdownClicks(box)
  const statusEl = hostEl.querySelector('#bcStatus')
  const sendBtn = hostEl.querySelector('[data-act="send"]')
  const stopBtn = hostEl.querySelector('[data-act="stop"]')
  const inputWrap = hostEl.querySelector('#bcInWrap')
  const input = hostEl.querySelector('#bcInput')
  const editBtn = hostEl.querySelector('[data-cardedit]')
  const attStrip = hostEl.querySelector('#bcAttach')
  const queueEl = hostEl.querySelector('#bcQueue')
  let pendingAtt = []
  // 运行中排队待发送的消息（与项目 AI 对话一致；支持注入时直接写回执行体）
  let queue = []
  let currentRunId = ''
  const renderQueue = () => {
    if (!queueEl) return
    queueEl.classList.toggle('on', queue.length > 0)
    queueEl.innerHTML = queue.map((it, i) => {
      const imgs = it.atts && it.atts.length ? `<span class="qimg">${ic('image', 12)} ${it.atts.length}</span>` : ''
      const label = it.text ? esc(it.text.replace(/\s+/g, ' ').slice(0, 200)) : '（图片）'
      return `<div class="qrow"><span class="qhb">${i + 1}</span><span class="qt" title="${esc(it.text || '')}">${label}</span>${imgs}<button class="qx" data-bqrm="${esc(it.id)}" title="取消此条">×</button></div>`
    }).join('')
    refreshIcons()
  }
  const renderAtt = () => {
    if (!attStrip) return
    attStrip.classList.toggle('on', pendingAtt.length > 0)
    attStrip.innerHTML = pendingAtt.map((a) =>
      `<div class="attchip" title="${esc(a.name)}"><img src="${esc(a.thumb || a.dataUrl)}" alt="">
         <button class="attx" data-rm="${esc(a.id)}" title="移除">×</button></div>`).join('')
  }
  const addAttFiles = async (files) => {
    const room = ATTACH_MAX - pendingAtt.length
    if (room <= 0) { toast(`最多 ${ATTACH_MAX} 张图片`, 'warn'); return }
    for (const f of files.slice(0, room)) {
      const a = await buildImageAttachment(f)
      if (a) { pendingAtt.push(a); renderAtt() }
    }
  }

  const LABEL = { todo: '未开始', doing: '进行中', review: '待审核', done: '已完成' }
  const content = String((card.meta && card.meta.content) || '')
  const detailAtts = (() => {
    const atts = (card.meta && Array.isArray(card.meta.attachments)) ? card.meta.attachments : []
    const imgs = atts.filter((a) => a && (a.thumb || a.dataUrl))
      .map((a) => `<img class="uimg" src="${esc(a.thumb || a.dataUrl)}" alt="${esc(a.name || '图片')}" title="点击放大">`).join('')
    return imgs ? `<div class="ubatt">${imgs}</div>` : ''
  })()
  let sessionId = pre.sessionId || ''
  let running = false
  let msgs = []
  let unsub = () => {}
  let rafFrame = 0
  let status = card.status || 'todo'

  // .stopbtn 默认 display:none，运行中需显式设为 inline-block（与项目 AI 对话一致）
  const syncRunning = () => { if (stopBtn) stopBtn.style.display = running ? 'inline-block' : 'none' }
  const setStatus = (s) => {
    status = s
    statusEl.textContent = LABEL[s] || s
    statusEl.className = 'bsub ' + s
    // 未开始先展示详情 + 开始作答；已完成只读，均隐藏输入区
    if (inputWrap) inputWrap.style.display = (s === 'todo' || s === 'done') ? 'none' : ''
    // 只有未开始的任务才允许编辑
    if (editBtn) editBtn.style.display = s === 'todo' ? '' : 'none'
    syncRunning()
  }
  setStatus(status)

  const cleanup = () => {
    try { unsub() } catch {}
    if (rafFrame) cancelAnimationFrame(rafFrame)
    rafFrame = 0
  }

  const renderTodo = () => {
    const body = content
      ? `<div class="cardbrief-l">任务详情</div><div class="cardbrief">${renderMarkdown(content)}${detailAtts}</div>`
      : `<div class="hint">这个任务还没有详情，点「编辑」补充后再开始作答。</div>`
    box.innerHTML = `${body}<div class="bstartwrap"><button class="btn pri" data-act="startRun">${ic('play', 12)}<span>开始作答</span></button></div>`
    refreshIcons()
  }
  const render = () => {
    if (!msgs.length) {
      if (status === 'todo') { renderTodo(); return }
      const detail = content ? `<div class="cardbrief-l">任务详情</div><div class="cardbrief">${renderMarkdown(content)}${detailAtts}</div>` : ''
      if (status === 'done') { box.innerHTML = `${detail}<div class="hint">该任务已完成，仅供查看。</div>`; refreshIcons(); return }
      // 进行中/待审核但暂无历史消息：展示任务详情，避免空白
      box.innerHTML = detail || `<div class="hint">AI 正在根据标题与内容作答…</div>`
      refreshIcons()
      return
    }
    // 与项目 AI 对话一致：内容居中 760px、节点间距 16px；用户上翻阅读时不强制拉回底部
    const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80
    box.innerHTML = `<div class="inner">${msgs.map(cardMsgHtml).join('')}</div>`
    if (stick) box.scrollTop = box.scrollHeight
    refreshIcons()
  }
  // 流式事件按帧合并，避免每个增量都整表重排
  const scheduleRender = () => {
    if (rafFrame) return
    rafFrame = requestAnimationFrame(() => { rafFrame = 0; render() })
  }
  const ensureStream = () => {
    let last = msgs[msgs.length - 1]
    if (!last || last.role !== 'assistant' || !last.stream) {
      last = { role: 'assistant', content: '', parts: [], stream: true, pending: true, meta: {} }
      msgs.push(last)
    }
    return last
  }
  const lastPart = (m) => (m.parts && m.parts.length ? m.parts[m.parts.length - 1] : null)
  const pushThink = (m, t) => {
    if (!t) return
    if (!m.parts) m.parts = []
    const lp = lastPart(m)
    if (lp && lp.t === 'think') lp.text += t
    else m.parts.push({ t: 'think', text: t })
  }
  const closeThink = (m) => { const lp = lastPart(m); if (lp && lp.t === 'think') lp.done = true }
  const pushText = (m, t) => {
    if (!t) return
    if (!m.parts) m.parts = []
    closeThink(m)
    const lp = lastPart(m)
    if (lp && lp.t === 'text') lp.text += t
    else m.parts.push({ t: 'text', text: t })
  }
  const upsertTool = (m, s) => {
    if (!s || !s.id) return
    if (!m.parts) m.parts = []
    closeThink(m)
    let p = m.parts.find((x) => x.t === 'tool' && x.id === s.id)
    if (!p) { p = { t: 'tool', id: s.id, name: s.name || '步骤', detail: s.detail || '', status: s.status || 'running' }; m.parts.push(p) }
    else { if (s.name) p.name = s.name; if (s.detail != null) p.detail = s.detail; if (s.status) p.status = s.status }
  }

  const refreshStatus = async () => {
    try {
      const list = await boardInvoke('list')
      const c = list.find((x) => x.id === card.id)
      if (c) { card.status = c.status; setStatus(c.status) }
    } catch {}
    renderBoard().catch(() => {})
  }

  // 实时订阅本卡片任务的聊天事件，跟任务里的 AI 对话一致
  const onEvent = (ev) => {
    if (!ev || ev.taskId !== card.id) return
    if (ev.sessionId && sessionId && ev.sessionId !== sessionId) return
    if (ev.sessionId && !sessionId) sessionId = ev.sessionId
    if (ev.runId) currentRunId = ev.runId
    const type = ev.type
    if (type === 'user') {
      msgs.push({ role: 'user', content: ev.text, meta: { attachments: ev.attachments || [] } })
      const s = ensureStream(); s.pending = true
      render(); return
    }
    if (type === 'thinking') { const m = ensureStream(); m.pending = false; pushThink(m, ev.text); scheduleRender(); return }
    if (type === 'delta') { const m = ensureStream(); m.pending = false; pushText(m, ev.text); scheduleRender(); return }
    if (type === 'step') { const m = ensureStream(); m.pending = false; upsertTool(m, ev.step || {}); scheduleRender(); return }
    if (type === 'diff') {
      msgs.push({
        id: ev.messageId || ('diff-' + Date.now()), role: 'assistant', kind: 'diff', content: ev.summary || '',
        meta: { files: ev.files || [], note: ev.note || '' }
      })
      render(); return
    }
    if (type === 'taskRenamed') {
      card.name = ev.name
      const t = hostEl.querySelector('.cardchat-t')
      if (t) { t.textContent = ev.name; t.title = ev.name }
      return
    }
    if (type === 'done') {
      running = false
      currentRunId = ''
      syncRunning()
      const last = msgs[msgs.length - 1]
      if (last && last.stream && last.pending && !(last.parts && last.parts.length) && !last.content) msgs.pop()
      else if (last && last.stream) { last.stream = false; last.pending = false }
      if (ev.error) msgs.push({ role: 'assistant', kind: 'error', content: '出错：' + ev.error })
      render()
      // 正看着这张卡片对话且窗口可见：本轮回复即时算作已读
      if (state.pane === 'card' && state.cardActive === card.id && document.visibilityState !== 'hidden') markTaskRead(card.id)
      // 等卡片状态刷新后再发排队消息，避免旧状态（doing）覆盖新一轮状态
      refreshStatus().then(() => {
        if (!box.isConnected) return
        if (queue.length && status !== 'done') {
          const next = queue.shift()
          renderQueue()
          setTimeout(() => {
            sendPayload(next.text, next.atts).catch((e) => toast('排队消息发送失败：' + e.message, 'err'))
          }, 0)
        }
      })
      return
    }
  }

  const loadInit = async () => {
    try {
      const info = await chatApi('init', { taskId: card.id, sessionId })
      sessionId = (info && info.session && info.session.id) || sessionId
      msgs = (info && info.messages || [])
        .map((m) => ({ ...m, meta: cardMeta(m.meta) }))
        // 看板短任务不展示辅助卡片（任务简介/会话摘要/功能网络等），对话里只保留正文与改动
        .filter((m) => m.kind !== 'aux')
      const live = info && info.live
      if (live && live.runId) {
        running = true
        currentRunId = live.runId
        const parts = (Array.isArray(live.parts) ? live.parts : []).map((p) => ({ ...p }))
        msgs.push({ role: 'assistant', content: live.content || '', parts, stream: true, pending: !parts.length, meta: {} })
      } else {
        running = false
      }
      render()
      syncRunning()
    } catch (e) { box.innerHTML = `<div class="err">加载会话失败：${esc(e.message)}</div>` }
  }

  const startRun = async () => {
    if (running) return
    running = true
    syncRunning()
    try {
      const s = await boardInvoke('start', { id: card.id })
      if (s && s.sessionId) sessionId = s.sessionId
      setStatus('doing')
      renderBoard().catch(() => {})
      await loadInit()
    } catch (e) {
      running = false
      syncRunning()
      toast('开始失败：' + e.message, 'err')
    }
  }

  // 启动一轮新回合（非运行中）
  const sendPayload = async (text, atts) => {
    running = true
    syncRunning()
    try {
      const r = await boardInvoke('send', { id: card.id, sessionId, text, attachments: atts })
      if (r && r.sessionId) sessionId = r.sessionId
      setStatus('doing')
      renderBoard().catch(() => {})
    } catch (e) {
      running = false
      syncRunning()
      throw e
    }
  }
  const takeAtts = () => pendingAtt.map(({ name, mime, dataUrl, thumb, size }) => ({ name, mime, dataUrl, thumb, size }))
  const clearComposer = () => {
    input.value = ''
    pendingAtt = []
    renderAtt()
    autosize()
  }
  const send = async () => {
    if (status === 'done') return
    const text = input.value.trim()
    const atts = takeAtts()
    if ((!text && !atts.length) || sendBtn.disabled) return
    clearComposer()
    if (running) {
      // 与项目 AI 对话一致：运行中优先写回当前执行体（steering）；不支持时排队，本轮结束后自动发送
      if (currentRunId) {
        try {
          const r = await chatApi('inject', { runId: currentRunId, text, attachments: atts })
          if (r && r.injected) return
        } catch {}
      }
      queue.push({ id: 'q-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6), text, atts })
      renderQueue()
      return
    }
    try {
      await sendPayload(text, atts)
    } catch (e) {
      if (atts.length) { pendingAtt = atts.map((a) => ({ ...a, id: 'att-' + Math.random().toString(36).slice(2) })); renderAtt() }
      if (text && !input.value.trim()) { input.value = text; autosize() }
      toast('发送失败：' + e.message, 'err')
    }
  }
  const stopRun = async () => {
    if (!running || stopBtn.disabled) return
    stopBtn.disabled = true
    try { await boardInvoke('stop', { id: card.id }) } catch (e) { toast('停止失败：' + e.message, 'err') }
    stopBtn.disabled = false
    running = false
    syncRunning()
    setStatus('review')
    refreshStatus()
  }

  box.addEventListener('click', (e) => {
    if (e.target.closest('[data-act="startRun"]')) { startRun(); return }
    // 与项目 AI 对话一致：diff 卡片可「在标签页打开完整 diff」/「全部」
    const diffBtn = e.target.closest && e.target.closest('[data-open-diff]')
    if (diffBtn) {
      const mid = diffBtn.closest('details[data-mid]')?.getAttribute('data-mid')
      const msg = msgs.find((x) => x.id === mid)
      const files = (msg && msg.meta && Array.isArray(msg.meta.files)) ? msg.meta.files : []
      const which = diffBtn.getAttribute('data-open-diff')
      const list = which === 'all' ? files : (files[Number(which)] ? [files[Number(which)]] : [])
      if (list.length) openDiffTab(list.map((f) => ({ ...f })), '本次修改')
      return
    }
    const img = e.target.closest && e.target.closest('img.uimg')
    if (img) {
      const p = img.getAttribute('data-path')
      const fallback = img.getAttribute('src') || ''
      if (p) fsapi('readBase64', { path: p }).then((d) => openImageZoom((d && d.dataUrl) || fallback, img.alt)).catch(() => openImageZoom(fallback, img.alt))
      else openImageZoom(fallback, img.alt)
    }
  })
  sendBtn.addEventListener('click', send)
  stopBtn.addEventListener('click', stopRun)
  // 输入框随内容自动增高（与项目 AI 对话一致）
  const autosize = () => {
    if (!input) return
    input.style.height = 'auto'
    input.style.height = Math.min(180, input.scrollHeight) + 'px'
  }
  input.addEventListener('input', autosize)
  autosize()
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send() } })
  input.addEventListener('paste', (e) => {
    const files = imagesFromPaste(e)
    if (!files.length) return
    e.preventDefault()
    addAttFiles(files)
  })
  if (attStrip) attStrip.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('[data-rm]')
    if (!btn) return
    pendingAtt = pendingAtt.filter((a) => a.id !== btn.getAttribute('data-rm'))
    renderAtt()
  })
  if (queueEl) queueEl.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('[data-bqrm]')
    if (!btn) return
    queue = queue.filter((it) => it.id !== btn.getAttribute('data-bqrm'))
    renderQueue()
  })
  if (editBtn) editBtn.addEventListener('click', () => editCard(card).catch((err) => toast(err.message, 'err')))

  unsub = onChatEvent(onEvent)
  if (status === 'todo') { render(); refreshStatus() }
  else { loadInit(); refreshStatus() }
  setTimeout(() => { try { if (status !== 'todo' && status !== 'done') input.focus() } catch {} }, 60)
  return cleanup
}

