// 渲染层入口：启动、数据装载、视图路由
import { $, $$, esc, refreshIcons } from './lib/ui.js'
import { invoke, store, dialog, env as envApi, fsapi, notes as notesApi } from './lib/api.js'
import { toast } from './components/toast.js'
import { state, on, emit, activeTask, isArchived, isNotesVault, isOrchestratorTask } from './lib/state.js'
import { initOrchestratorView, mountOrchestratorRail, hideOrchestratorRail } from './views/orchestrator.js'
import { loadBase, reloadSkills, scanAll, reloadTasks } from './lib/data.js'
import { initProjectsView, renderProjects } from './views/projects.js'
import { initProjectFiles, renderProjectFiles } from './views/projectFiles.js'
import { initEnvsView, renderEnvs, renderEnvDetail, loadDetectCache, refreshEnvsStatus } from './views/envs.js'
import { initSkillsView, renderSkills, renderSkillDetail } from './views/skills.js'
import { initMcpView, renderMcp, renderMcpDetail } from './views/mcp.js'
import { initModelsView, renderModels, renderModelDetail, renderProviderDetail } from './views/models.js'
import { initAccountView, renderAccounts, renderAccountDetail } from './views/account.js'
import { renderSettings } from './views/settings.js'
import { initInboxView, renderInboxBoard, renderInboxCode, updateInboxBadge } from './views/inbox.js'
import { initProactiveView, updateProactiveBadge } from './views/proactive.js'
import { renderBoard, initBoardView, mountCardChat } from './views/board.js'
import { initNotesView, renderNotesPanel, restoreNoteTabs } from './views/notes.js'
import { renderTabs, showPane } from './workbench/tabs.js'
import { renderInfo } from './workbench/info.js'
import { renderSession, initSessionView } from './workbench/session.js'
import { renderChat, refreshChatHeader, initChatView } from './workbench/chat.js'
import { openFile, openDiffTab, activate, closeFile, closeFiles, closeAllFiles, restoreForTask } from './workbench/editor.js'
import { renderFileTree } from './workbench/fileTree.js'
import { initTerminalView, attachTaskTerminal } from './workbench/terminal.js'
import { initUpdate } from './update.js'
import { initQuitConfirm } from './lib/quitconfirm.js'
import { initOnboarding } from './workbench/onboarding.js'
import { initFirstRunGuide, maybeShowFirstRunGuide } from './workbench/firstRun.js'

// 平台标记（供标题栏等布局使用）：macOS 原生红绿灯在左上角，品牌区需要改放右侧。
try { document.documentElement.dataset.platform = (window.zzwork && window.zzwork.platform) || '' } catch {}

const ITEM_VIEW = { env: 'envs', skill: 'skills', mcp: 'mcp', model: 'models', provider: 'models', account: 'account' }
const ITEM_ICON = { env: 'server', skill: 'file-text', mcp: 'plug', model: 'cpu', provider: 'server', account: 'circle-user' }
const ITEM_LABEL = { env: '环境', skill: 'Skill', mcp: 'MCP', model: '模型', provider: '提供方', account: '账号' }
// 环境/Skills/MCP/模型 收进「设置」：不再占活动栏，改由设置侧栏进入
const CONFIG_VIEWS = new Set(['envs', 'skills', 'mcp', 'models'])
// 进入配置子页时高亮设置侧栏中对应的那一行
const SETTINGS_ROW_ID = { settings: 'setGeneralRow', envs: 'setEnvsRow', skills: 'setSkillsRow', mcp: 'setMcpRow', models: 'setModelsRow' }

function setView(v) {
  state.view = v
  if (v !== 'projects') state.orchMode = false
  $$('.abi[data-view]').forEach((b) => b.classList.toggle('on', b.getAttribute('data-view') === v))
  const orchBtn = $('#abiOrch')
  if (orchBtn) orchBtn.classList.remove('on')
  const root = $('#zzv')
  const at = activeTask()
  const orch = v === 'projects' && !!state.orchMode && at && isOrchestratorTask(at)
  if (root) root.classList.toggle('orch', !!orch)
  if (orch) {
    mountOrchestratorRail(at, {
      onOpenFile: async (path, name) => {
        // 文件树点文件：退出整屏总管，回到项目视图的文件面板
        state.orchMode = false
        if (root) root.classList.remove('orch')
        hideOrchestratorRail()
        $$('.abi[data-view]').forEach((b) => b.classList.toggle('on', b.getAttribute('data-view') === 'projects'))
        const ob = $('#abiOrch')
        if (ob) ob.classList.remove('on')
        await openFile(path, name)
      }
    }).catch(() => {})
  } else {
    hideOrchestratorRail()
  }
  $('#abSet').classList.toggle('on', v === 'settings' || CONFIG_VIEWS.has(v))
  // 配置子页：设置侧栏常驻，分类列表叠在其下（不再把设置整列换掉）
  const stack = CONFIG_VIEWS.has(v)
  $$('.panel').forEach((p) => {
    if (p.id === 'panel-settings') p.classList.toggle('on', v === 'settings' || stack)
    else p.classList.toggle('on', p.id === 'panel-' + v)
  })
  const side = document.querySelector('#zzv .side')
  if (side) side.classList.toggle('cfg-stack', stack)
  const activeRow = SETTINGS_ROW_ID[v] || null
  $$('#panel-settings .row').forEach((r) => r.classList.toggle('sel', !!activeRow && r.id === activeRow))
}

const TASK_PANES = new Set(['info', 'session', 'ai', 'file', 'note'])
// 进入看板/设置/详情等整页模式前，记住当前任务工作区 pane，离开时回到它
function rememberTaskPane() {
  if (TASK_PANES.has(state.pane)) state.lastTaskPane = state.pane
}

// 当前挂载在 #cardChat 的卡片对话清理函数（切换/关闭卡片标签时释放订阅）
let cardChatCleanup = null
function cleanupCardChat() {
  if (cardChatCleanup) { try { cardChatCleanup() } catch {} ; cardChatCleanup = null }
}
function cardById(id) {
  return state.boardCards.find((c) => c.id === id) || state.tasks.find((t) => t.id === id) || null
}
// 顶部居中标题随当前视图同步：卡片对话→卡片名，看板→看板，环境/Skill/模型/MCP 详情→条目名，任务→任务名
function topTitleText() {
  const inCard = (state.pane === 'card' || state.pane === 'file') && state.cardActive && (state.mode === 'card' || state.mode === 'board')
  if (inCard) { const c = cardById(state.cardActive); if (c) return c.name || '未命名任务' }
  if (state.pane === 'inbox') return '需求便签'
  if (state.pane === 'proactive') return '主动任务'
  if (state.mode === 'settings' || state.pane === 'settings') return '设置'
  if (state.mode === 'item') return (state.item && state.item.label) || '详情'
  if (state.mode === 'board' || state.pane === 'board') return '看板'
  if (state.taskId) { const t = activeTask(); return (t && t.name) || '未选择任务' }
  return '未选择任务'
}
function syncTopTitle() {
  const el = $('#stTask')
  if (el) el.textContent = topTitleText()
}
// 终端跟随当前工作上下文：查看卡片对话或卡片工作目录文件时用卡片任务（cwd 即卡片目录），
// 其余情况用当前任务。避免在看板任务上打开终端却落在上一个普通任务的目录里。
let termTask = null
function termContextTaskId() {
  const inCard = (state.pane === 'card' || state.pane === 'file') && state.cardActive &&
    (state.mode === 'card' || state.mode === 'board')
  return inCard ? state.cardActive : state.taskId
}
function syncTerminal() {
  const id = termContextTaskId()
  if (id === termTask) return
  termTask = id
  attachTaskTerminal(id)
}
// 离开看板上下文（进入设置/详情/便签/切换任务）时放弃卡片标签，避免其残留后再次出现
function abandonCardTabs() {
  if (!state.cardTabs.length && state.cardActive == null) return
  cleanupCardChat()
  state.cardTabs = []
  state.cardActive = null
  closeAllFiles() // 丢弃卡片工作目录里打开的临时文件标签
}
// 把某张卡片的 AI 对话挂载到编辑区 #cardChat；工作目录树显示在左侧系统侧栏
function mountActiveCard(card, preset) {
  const chatHost = $('#cardChat')
  if (!chatHost) return
  cleanupCardChat()
  cardChatCleanup = mountCardChat(chatHost, card, preset)
}

// 左侧栏在「看板配置」与「卡片工作目录树」之间切换：只有看板页面才显示模型/执行体等配置
function showBoardSideConfig() {
  const cfg = $('#boardSideBody'), files = $('#boardSideFiles')
  if (cfg) cfg.style.display = ''
  if (files) files.style.display = 'none'
  const t = $('#boardPheadTitle'); if (t) t.textContent = '看板'
  const nb = $('#boardNewBtn'); if (nb) nb.style.display = ''
  const rb = $('#boardRefreshBtn'); if (rb) rb.style.display = ''
}
function showBoardSideFiles(card) {
  if (!card) return
  const cfg = $('#boardSideBody'), files = $('#boardSideFiles')
  if (cfg) cfg.style.display = 'none'
  if (files) files.style.display = ''
  const t = $('#boardPheadTitle'); if (t) t.textContent = '工作目录'
  const nb = $('#boardNewBtn'); if (nb) nb.style.display = 'none'
  const rb = $('#boardRefreshBtn'); if (rb) rb.style.display = 'none'
  // 未开始的卡片目录可能尚未创建，先建好再渲染（允许直接在其中放文件）
  fsapi('mkdir', { path: card.path }).catch(() => {}).finally(() => {
    if (state.cardActive === card.id && files) renderFileTree(files, { root: card.path })
  })
}
// 依据当前编辑区是否为「卡片对话」pane 决定侧栏内容
function syncBoardSide() {
  if (state.view !== 'board') return
  // 卡片对话或查看卡片工作目录里的文件时，侧栏都保持工作目录树
  if ((state.pane === 'card' || state.pane === 'file') && state.cardActive) showBoardSideFiles(cardById(state.cardActive))
  else showBoardSideConfig()
}
function openCardTab(card, preset) {
  if (!card || !card.id) return
  rememberTaskPane()
  state.mode = 'card'
  state.item = null
  setView('board')
  let t = state.cardTabs.find((x) => x.id === card.id)
  if (!t) { t = { id: card.id, name: card.name || '卡片' }; state.cardTabs.push(t) }
  else if (card.name) t.name = card.name
  // 切换到不同的卡片时清掉上一张卡片打开的临时文件标签，避免串卡
  if (state.cardActive !== card.id) closeAllFiles()
  state.cardActive = card.id
  renderTabs()
  showPane('card')
  mountActiveCard(card, preset)
}
function activateCardTab(id) {
  if (!id) return
  const card = cardById(id)
  if (!card) return
  if (state.cardActive !== id) closeAllFiles()
  state.mode = 'card'
  state.cardActive = id
  renderTabs()
  showPane('card')
  mountActiveCard(card)
}
function closeCardTab(id) {
  const idx = state.cardTabs.findIndex((x) => x.id === id)
  if (idx === -1) return
  const wasActive = state.cardActive === id
  state.cardTabs.splice(idx, 1)
  if (!wasActive) { renderTabs(); return }
  cleanupCardChat()
  const next = state.cardTabs[idx] || state.cardTabs[idx - 1] || null
  if (next) {
    state.cardActive = next.id
    renderTabs()
    showPane('card')
    const card = cardById(next.id)
    if (card) mountActiveCard(card)
  } else {
    // 最后一张卡片关闭 → 回到看板
    state.cardActive = null
    state.mode = 'board'
    renderTabs()
    showPane('board')
    renderBoard().catch((e) => console.error('[board]', e))
  }
}

// 从看板/设置/详情切回常规任务视图：右栏大块必须跟着切走，不能停留在整页模式
function exitSpecialMode() {
  if (state.mode === 'item') { closeItem(); return }
  if (state.pane === 'inbox') { closeInbox(); return }
  if (state.pane === 'proactive') { closeProactive(); return }
  abandonCardTabs()
  if (state.mode === 'board' || state.mode === 'settings' || state.mode === 'card') {
    state.mode = 'task'
    state.item = null
    let next = state.taskId ? (state.lastTaskPane || 'ai') : 'info'
    if (next === 'file' && !state.activeFile) next = 'ai'
    showPane(next)
    renderTabs()
  }
}

// 侧栏导航项默认展示的详情：环境→本机；模型→首个提供方；skill/mcp→首个
const DEFAULT_ITEM_VIEW = new Set(['envs', 'models', 'skills', 'mcp', 'account'])
function preferredItem(v) {
  if (v === 'envs') {
    const e = state.envs.find((x) => x.kind === 'local') || state.envs[0]
    return e ? { kind: 'env', id: e.id } : null
  }
  if (v === 'models') {
    const p = state.providers[0]
    return p ? { kind: 'provider', id: p.id } : null
  }
  if (v === 'account') {
    const a = (state.vendors || [])[0]
    return a ? { kind: 'account', id: a.vendor } : null
  }
  if (v === 'skills') {
    const s = state.skills[0]
    return s ? { kind: 'skill', id: s.id } : null
  }
  if (v === 'mcp') {
    const m = state.mcp[0]
    return m ? { kind: 'mcp', id: m.id } : null
  }
  return null
}

function renderSidebars() {
  renderProjects()
  renderEnvs()
  renderSkills()
  renderMcp()
  renderModels()
  renderAccounts()
}

async function selectTask(id) {
  abandonCardTabs()
  state.inboxOpen = false
  state.proactiveOpen = false
  if (!id) {
    closeAllFiles(state.taskId)
    state.taskId = null
    state.mode = 'task'
    state.item = null
    state.changes = []
    state.orchMode = false
    setView('projects')
    emit('changes-updated')
    renderProjects()
    renderTabs()
    await renderInfo()
    await renderSession(null)
    await renderChat(null)
    showPane('info')
    syncTopTitle()
    syncTerminal()
    await renderProjectFiles()
    return
  }
  if (id !== state.taskId) {
    const dirty = state.fileTabs.filter((t) => t.dirty)
    if (dirty.length) {
      const ok = await dialog('confirm', {
        message: '切换任务会关闭当前打开的文件，存在未保存的改动。',
        detail: dirty.map((t) => t.name).join('、')
      })
      if (!ok) return
    }
    closeAllFiles(state.taskId)
    state.changes = []
    emit('changes-updated')
  }
  state.taskId = id
  state.mode = 'task'
  state.item = null
  state.pane = 'info'
  const selTask = state.tasks.find((t) => t.id === id)
  state.orchMode = !!(selTask && isOrchestratorTask(selTask))
  setView('projects')
  // 笔记库/主动任务待办是内部任务：不持久化为下次启动的活动任务
  const opened = activeTask()
  if (!isNotesVault(opened) && !(opened && opened.scope === 'proactive')) {
    try { await store('settings.set', { key: 'activeTaskId', value: id }) } catch {}
  }
  renderProjects()
  await renderProjectFiles()
  await restoreForTask(id)
  await Promise.all([renderInfo(), renderSession(id), renderChat(id)])
  renderTabs()
  let autoAi = '1'
  try { autoAi = await store('settings.get', { key: 'ui:autoOpenAi', dflt: '1' }) } catch {}
  showPane((autoAi === '0' || isArchived(activeTask())) ? 'info' : 'ai')
  syncTerminal()
  // 总管是隐藏任务：项目树不显示它，用最左侧的总管入口保持高亮
  const at = activeTask()
  if (at && at.scope === 'orchestrator') {
    state.orchLastTaskId = at.id
    try { store('settings.set', { key: 'ui:orchLastTaskId', value: at.id }).catch(() => {}) } catch {}
    $$('.abi[data-view]').forEach((b) => b.classList.remove('on'))
    const ob = $('#abiOrch')
    if (ob) ob.classList.add('on')
  }
}

// AI 总管：确保隐藏总管任务存在并打开其 AI 对话（可分发任务、汇总结果）
async function openOrchestrator() {
  try {
    const cur = activeTask()
    if (cur && !isOrchestratorTask(cur) && !isNotesVault(cur) && cur.scope !== 'board' && cur.scope !== 'proactive' && cur.scope !== 'onboard') {
      state.prevTaskId = cur.id
    }
    await reloadTasks()
    let lastId = state.orchLastTaskId
    if (!lastId) { try { lastId = await store('settings.get', { key: 'ui:orchLastTaskId', dflt: '' }) } catch {} }
    let taskId = (lastId && state.tasks.some((t) => t.id === lastId && isOrchestratorTask(t))) ? lastId : ''
    if (!taskId) {
      const r = await invoke('orchestrator', 'ensure')
      if (!r || !r.taskId) throw new Error('对话任务创建失败')
      taskId = r.taskId
      // 新建的总管任务必须先进本地任务表，否则 selectTask 找不到它，
      // 会把 orchMode 判成 false，表现为第一次点「对话」没真正进入。
      await reloadTasks()
    }
    await selectTask(taskId)
    showPane('ai')
    $$('.abi[data-view]').forEach((b) => b.classList.remove('on'))
    const ob = $('#abiOrch')
    if (ob) ob.classList.add('on')
    refreshIcons()
  } catch (e) {
    toast('打开对话失败：' + ((e && e.message) || e), 'err', 5000)
  }
}

function openItem(payload) {
  abandonCardTabs()
  rememberTaskPane()
  const kind = payload.kind
  const id = payload.id
  setView(ITEM_VIEW[kind] || 'projects')
  let label = ITEM_LABEL[kind] || '详情'
  if (kind === 'env') {
    const e = state.envs.find((x) => x.id === id)
    label += '：' + (e ? e.name : '')
    state.item = { kind, id, label, icon: ITEM_ICON[kind] }
    renderEnvDetail(e)
  } else if (kind === 'skill') {
    const s = state.skills.find((x) => x.id === id)
    label += '：' + (s ? s.name : '')
    state.item = { kind, id, label, icon: ITEM_ICON[kind] }
    renderSkillDetail(id)
  } else if (kind === 'mcp') {
    const m = state.mcp.find((x) => x.id === id)
    label += '：' + (m ? m.name : '')
    state.item = { kind, id, label, icon: ITEM_ICON[kind] }
    renderMcpDetail(id)
  } else if (kind === 'model') {
    const m = state.models.find((x) => x.id === id)
    label += '：' + (m ? m.name : '')
    state.item = { kind, id, label, icon: ITEM_ICON[kind] }
    renderModelDetail(id)
  } else if (kind === 'provider') {
    const p = state.providers.find((x) => x.id === id)
    label += '：' + (p ? p.name : '')
    state.item = { kind, id, label, icon: ITEM_ICON[kind] }
    renderProviderDetail(id)
  } else if (kind === 'account') {
    const a = (state.vendors || []).find((x) => x.vendor === id)
    label += '：' + (a ? a.name : '')
    state.item = { kind, id, label, icon: ITEM_ICON[kind] }
    renderAccountDetail(id)
  }
  state.mode = 'item'
  renderTabs()
  showPane('item')
}

function closeItem() {
  state.mode = 'task'
  state.item = null
  let next = state.taskId ? (state.lastTaskPane || 'info') : 'info'
  if (next === 'file' && !state.activeFile) next = 'ai'
  renderTabs()
  showPane(next)
}

async function openInbox() {
  abandonCardTabs()
  rememberTaskPane()
  const at = activeTask()
  if (state.orchMode && at && isOrchestratorTask(at)) {
    state.orchMode = false
    const root = $('#zzv')
    if (root) root.classList.remove('orch')
    hideOrchestratorRail()
  }
  state.inboxOpen = true
  state.proactiveOpen = false
  state.mode = 'task'
  state.item = null
  showPane('inbox')
  renderTabs()
  await renderInboxBoard()
  renderInboxCode()
  updateInboxBadge().catch(() => {})
}

// 离开便签：回到进入前的任务 pane（便签没有 × 按钮，靠活动栏/选择任务切走）
function closeInbox() {
  state.inboxOpen = false
  if (state.pane === 'inbox') {
    const at = activeTask()
    const internal = at && (isOrchestratorTask(at) || isNotesVault(at) || at.scope === 'board' || at.scope === 'proactive' || at.scope === 'onboard')
    if (internal) {
      const back = state.prevTaskId && state.tasks.some((t) => t.id === state.prevTaskId && !isOrchestratorTask(t) && !isNotesVault(t)) ? state.prevTaskId : null
      selectTask(back).catch(() => {})
      return
    }
    let next = state.taskId ? (state.lastTaskPane || 'ai') : 'info'
    if (next === 'file' && !state.activeFile) next = 'ai'
    showPane(next)
  }
  renderTabs()
}

// 主动任务页：左信息源 / 右待处理，独占 tab（同需求便签）
function openProactive() {
  abandonCardTabs()
  rememberTaskPane()
  const at = activeTask()
  if (state.orchMode && at && isOrchestratorTask(at)) {
    state.orchMode = false
    const root = $('#zzv')
    if (root) root.classList.remove('orch')
    hideOrchestratorRail()
  }
  state.inboxOpen = false
  state.proactiveOpen = true
  state.mode = 'task'
  state.item = null
  showPane('proactive')
  renderTabs()
  updateProactiveBadge().catch(() => {})
}

function closeProactive() {
  state.proactiveOpen = false
  if (state.pane === 'proactive') {
    const at = activeTask()
    const internal = at && (isOrchestratorTask(at) || isNotesVault(at) || at.scope === 'board' || at.scope === 'proactive' || at.scope === 'onboard')
    if (internal) {
      const back = state.prevTaskId && state.tasks.some((t) => t.id === state.prevTaskId && !isOrchestratorTask(t) && !isNotesVault(t)) ? state.prevTaskId : null
      selectTask(back).catch(() => {})
      return
    }
    let next = state.taskId ? (state.lastTaskPane || 'ai') : 'info'
    if (next === 'file' && !state.activeFile) next = 'ai'
    showPane(next)
  }
  renderTabs()
}

function openBoard() {
  rememberTaskPane()
  state.inboxOpen = false
  state.proactiveOpen = false
  state.item = null
  setView('board')
  // 已有卡片标签时保留它们（标签条仍显示卡片），仅把编辑区切回看板
  state.mode = state.cardTabs.length ? 'card' : 'board'
  renderTabs()
  showPane('board')
  renderBoard().catch((e) => console.error('[board]', e))
}

async function openNotes() {
  abandonCardTabs()
  rememberTaskPane()
  const prev = activeTask()
  if (prev && !isNotesVault(prev) && !isOrchestratorTask(prev) && prev.scope !== 'board' && prev.scope !== 'proactive') state.prevTaskId = prev.id
  let taskId = null
  try { ({ taskId } = await notesApi('ensureVault')) } catch (e) { console.error('[notes]', e); return }
  if (!taskId) return
  if (!state.tasks.some((t) => t.id === taskId)) { try { await reloadTasks() } catch {} }
  if (state.taskId !== taskId) await selectTask(taskId)
  setView('notes')
  await renderNotesPanel().catch(() => {})
  let tabState = {}
  try { tabState = JSON.parse(await store('settings.get', { key: 'notes:tabs', dflt: '{}' })) } catch {}
  await restoreNoteTabs(tabState)
  renderTabs()
}

function openSettings() {
  abandonCardTabs()
  rememberTaskPane()
  state.mode = 'settings'
  setView('settings')
  renderTabs()
  showPane('settings')
  renderSettings()
}

// 从设置侧栏进入配置子页（环境/Skills/MCP/模型）：行为与原活动栏入口一致
function openConfigView(v) {
  const stayingOnItem = state.mode === 'item' && state.item && ITEM_VIEW[state.item.kind] === v
  setView(v)
  if (stayingOnItem) return
  const pick = preferredItem(v)
  if (pick) { emit('open-item', pick); return }
  exitSpecialMode()
}

// 侧栏与编辑区之间可拖动调整宽度（持久化到 settings，重启保留）
const SIDE_MIN = 180
async function initSideSplit() {
  const split = $('#sideSplit')
  const side = document.querySelector('#zzv .side')
  if (!split || !side) return
  let saved = 250
  try { saved = parseInt(await store('settings.get', { key: 'ui:sideWidth', dflt: '250' }), 10) || 250 } catch {}
  side.style.width = Math.max(SIDE_MIN, saved) + 'px'
  let startX = 0, startW = 0, dragging = false
  const onMove = (e) => {
    if (!dragging) return
    const max = Math.max(SIDE_MIN, window.innerWidth - 420)
    const w = Math.max(SIDE_MIN, Math.min(max, startW + (e.clientX - startX)))
    side.style.width = w + 'px'
  }
  const onUp = () => {
    if (!dragging) return
    dragging = false
    split.classList.remove('dragging')
    document.body.classList.remove('resizing-side')
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    const w = parseInt(side.style.width, 10) || 250
    store('settings.set', { key: 'ui:sideWidth', value: String(w) }).catch(() => {})
  }
  split.addEventListener('mousedown', (e) => {
    e.preventDefault()
    dragging = true
    startX = e.clientX
    startW = side.getBoundingClientRect().width
    split.classList.add('dragging')
    document.body.classList.add('resizing-side')
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  })
}

function bindEvents() {
  $$('.abi[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const v = btn.getAttribute('data-view')
      if (v === 'projects') {
        state.orchMode = false
        const at = activeTask()
        // 总管/笔记/看板卡/主动任务等内部任务不在项目树里：切回项目时清空，避免它们的对话/文件串到项目页
        const internal = at && (
          isOrchestratorTask(at) || isNotesVault(at) ||
          at.scope === 'board' || at.scope === 'note' || at.scope === 'proactive' || at.scope === 'onboard'
        )
        if (internal) {
          const back = state.prevTaskId && state.tasks.some((t) => t.id === state.prevTaskId && !isOrchestratorTask(t) && !isNotesVault(t))
            ? state.prevTaskId
            : null
          selectTask(back).catch(() => {})
          return
        }
        // 从看板/设置/卡片等整页模式返回常规任务工作区
        if (state.mode === 'board' || state.mode === 'settings' || state.mode === 'card' || state.mode === 'item' ||
          state.pane === 'inbox' || state.pane === 'proactive') {
          exitSpecialMode()
        }
      }
      if (v === 'board') { openBoard(); return }
      if (v === 'notes') { openNotes().catch((e) => console.error('[notes]', e)); return }
      // 已在该类详情页则保留当前选择，不强行跳回默认项
      const stayingOnItem = state.mode === 'item' && state.item && ITEM_VIEW[state.item.kind] === v
      setView(v)
      if (stayingOnItem) return
      if (DEFAULT_ITEM_VIEW.has(v)) {
        const pick = preferredItem(v)
        if (pick) { emit('open-item', pick); return }
      }
      exitSpecialMode()
    })
  })
  const orchBtn = $('#abiOrch')
  if (orchBtn) orchBtn.addEventListener('click', () => { openOrchestrator().catch(() => {}) })
  $('#abSet').addEventListener('click', openSettings)
  $('#setGeneralRow').addEventListener('click', openSettings)
  $('#setAboutRow').addEventListener('click', openSettings)
  $('#setEnvsRow').addEventListener('click', () => openConfigView('envs'))
  $('#setSkillsRow').addEventListener('click', () => openConfigView('skills'))
  $('#setMcpRow').addEventListener('click', () => openConfigView('mcp'))
  $('#setModelsRow').addEventListener('click', () => openConfigView('models'))

  const filterInput = $('#cmdInput')
  filterInput.addEventListener('input', () => {
    state.filter = filterInput.value
    renderSidebars()
  })
  filterInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { filterInput.value = ''; state.filter = ''; renderSidebars(); filterInput.blur() }
  })

  on('select-task', selectTask)
  on('open-item', openItem)
  on('open-orchestrator', () => { openOrchestrator().catch(() => {}) })
  on('close-item', closeItem)
  on('open-inbox', openInbox)
  on('close-inbox', closeInbox)
  on('open-proactive', openProactive)
  on('close-proactive', closeProactive)
  on('open-settings', openSettings)
  on('open-card-tab', (p) => { if (p && p.card) openCardTab(p.card, p.sessionId) })
  on('card-activate', activateCardTab)
  on('card-close', closeCardTab)
  on('tabs-changed', renderTabs)
  on('file-activate', (p) => { if (p) activate(p) })
  on('file-close', (p) => { if (p) closeFile(p) })
  // 从总管执行过程打开子任务 diff：先切到对应任务，再在该任务下打开标签页
  on('open-task-diff', async (p) => {
    if (!p) return
    if (p.taskId) { try { await selectTask(p.taskId) } catch {} }
    if (Array.isArray(p.files) && p.files.length) {
      try { await openDiffTab(p.files, p.title || '本次修改') } catch {}
    }
  })
  on('file-close-many', (paths) => { if (Array.isArray(paths) && paths.length) closeFiles(paths) })
  on('open-file', (p) => { if (p) openFile(p.path, p.name) })
  on('tasks-changed', async () => {
    renderProjects()
    syncTopTitle()
    if (state.taskId) await renderInfo()
  })
  on('data-scanned', () => renderSidebars())
  on('task-updated', async (id) => {
    if (id && id !== state.taskId) return
    syncTopTitle()
    if (state.taskId) {
      await renderChat(state.taskId)
      await renderInfo()
    }
  })
  on('pane-changed', (name) => {
    // 编辑区在「看板」与「卡片对话」间切换时，左侧栏同步切回看板配置/工作目录树
    syncBoardSide()
    // 顶部居中标题跟随当前视图
    syncTopTitle()
    // 终端跟随当前工作上下文：卡片上下文用卡片目录，其余用当前任务
    syncTerminal()
    // 便签激活时隐藏左侧栏，编辑区更宽；标题栏入口同步高亮
    const root = document.getElementById('zzv')
    if (root) {
      root.classList.toggle('inbox-only', name === 'inbox' || name === 'proactive')
      // 便签、看板、主动任务为整页上下文，不显示底部终端
      root.classList.toggle('hide-term', name === 'inbox' || name === 'board' || name === 'proactive')
    }
    const ib = $('#openInboxBtn'); if (ib) ib.classList.toggle('on', name === 'inbox')
    const pb = $('#openProactiveBtn'); if (pb) pb.classList.toggle('on', name === 'proactive')
    if (name === 'ai' && state.taskId) refreshChatHeader()
  })
  on('open-session', async ({ taskId, sessionId } = {}) => {
    if (!taskId) return
    if (state.taskId !== taskId) {
      await selectTask(taskId)
      if (sessionId) await renderChat(taskId, sessionId)
    } else if (sessionId) {
      await renderChat(taskId, sessionId)
    }
    showPane('ai')
  })
}

// 让出到下一帧，确保开屏动画已绘制后再进行较重的数据装载
function nextFrame() {
  return new Promise((resolve) => {
    let done = false
    const fin = () => { if (!done) { done = true; resolve() } }
    requestAnimationFrame(() => setTimeout(fin, 0))
    setTimeout(fin, 120) // 兜底：隐藏窗口节流 rAF 时也不卡死启动
  })
}

// 淡出并移除开屏遮罩
function hideBootSplash() {
  const s = document.getElementById('bootSplash')
  if (!s || s.classList.contains('out')) return
  s.classList.add('out')
  setTimeout(() => { try { s.remove() } catch {} }, 400)
}

// 浏览器使用确认：AI 需要浏览器时在会话里询问用户，而不是直接打开或让用户手动开
function initBrowserConfirm() {
  const queue = []
  let showing = false
  const showNext = () => {
    if (showing) return
    const p = queue.shift()
    if (!p) return
    const host = document.getElementById('modal-host')
    if (!host) return
    showing = true
    const mask = document.createElement('div')
    mask.className = 'zz-modal-mask'
    const action = String(p.action || '浏览器操作')
    const url = String(p.url || '')
    mask.innerHTML = `<div class="zz-modal browser-need-modal" role="dialog" aria-label="使用浏览器">
      <div class="mt">使用浏览器完成操作？</div>
      <div class="mn">AI 判断这个操作需要浏览器才能完成，其它方式不可行：</div>
      <div class="browser-need-action">${esc(action)}</div>
      ${url ? `<div class="browser-need-url">${esc(url)}</div>` : ''}
      <div class="mbtns">
        <button class="btn" data-act="deny">不用浏览器</button>
        <button class="btn pri" data-act="allow">使用浏览器</button>
      </div>
    </div>`
    let closed = false
    const close = (allow) => {
      if (closed) return
      closed = true
      document.removeEventListener('keydown', onKey, true)
      try { mask.remove() } catch {}
      showing = false
      invoke('browser', 'confirmResult', { requestId: p.requestId, allow }).catch(() => {})
      setTimeout(showNext, 80)
    }
    const onKey = (e) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      close(false)
    }
    mask.querySelector('[data-act="deny"]').addEventListener('click', () => close(false))
    mask.querySelector('[data-act="allow"]').addEventListener('click', () => close(true))
    mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(false) })
    document.addEventListener('keydown', onKey, true)
    host.appendChild(mask)
  }
  try {
    window.zzwork.on('browser:confirm', (p) => {
      if (!p) return
      queue.push(p)
      showNext()
    })
  } catch {}
}

async function boot() {
  // 首帧只画开屏遮罩，交互被冻结的这段时间用户看到的是加载动画而非不可操作的界面
  await nextFrame()
  try {
    initProjectsView()
    initProjectFiles()
    initEnvsView()
    initSkillsView()
    initMcpView()
    initModelsView()
    initAccountView()
    initSessionView()
    initChatView()
    initOrchestratorView()
    initInboxView()
    initProactiveView()
    initBrowserConfirm()
    initBoardView()
    initNotesView()
    initTerminalView()
    initUpdate()
    initQuitConfirm()
    initOnboarding()
    initFirstRunGuide()
    await initSideSplit()
    bindEvents()
    // 总管通过本机接口新建任务/看板/笔记后，主进程通知刷新侧栏
    try {
      window.zzwork.on('tasks-changed', () => {
        reloadTasks().then(() => { emit('tasks-changed'); renderSidebars() }).catch(() => {})
      })
    } catch {}

    try {
      await loadBase()
    } catch (e) {
      $('#projectsBody').innerHTML = `<div class="err" style="margin:10px">数据层加载失败：${String(e.message || e)}</div>`
      refreshIcons()
      return
    }

    // 启动时先用本机缓存快速出结果，稍后在后台刷新远端环境
    try { await envApi('scan', { remote: false }); await reloadSkills() } catch {}
    try { await loadDetectCache() } catch {}

    renderSidebars()
    setView('projects')

    let last = ''
    try { last = await store('settings.get', { key: 'activeTaskId', dflt: '' }) } catch {}
    const exists = state.tasks.some((t) => t.id === last)
    const first = exists ? last : (state.tasks[0] && state.tasks[0].id)
    if (first) await selectTask(first)
    else await selectTask(null)

    updateInboxBadge().catch(() => {})
    refreshIcons()
    maybeShowFirstRunGuide().catch(() => {})

    // 后台刷新远端 Skills 与各环境执行体状态，不阻塞界面
    ;(async () => {
      try { await scanAll() } catch {}
      emit('data-scanned')
      try { await refreshEnvsStatus() } catch {}
    })()
  } finally {
    hideBootSplash()
  }
}

boot()
