// 全局状态与事件总线（渲染层内部）
export const state = {
  view: 'projects',
  mode: 'task',        // task | item | settings | board | card
  pane: 'info',
  lastTaskPane: 'info',  // 进入看板/设置/详情前的工作区 pane，离开时恢复
  taskId: null,
  item: null,          // { kind: 'env'|'skill'|'mcp'|'model', id, label, icon }
  fileTabs: [],        // [{ path, name, dirty }]
  activeFile: null,
  inboxOpen: false,    // 需求便签 tab 是否打开（唯一）
  proactiveOpen: false, // 主动任务 tab 是否打开（唯一）
  orchMode: false,      // AI 总管整屏模式（左侧会话/文件，右侧对话）
  prevTaskId: null,     // 进入总管/笔记等内部页面前的普通任务，返回项目时恢复
  orchLastTaskId: '',   // 上次查看的 AI 总管会话，重新点总管标签时恢复
  cardTabs: [],        // 看板卡片的对话标签 [{ id, name }]
  cardActive: null,    // 当前激活的卡片标签 id（决定 #cardChat 挂载哪张卡）
  boardCards: [],      // 看板卡片（short 任务，scope==='board'）
  filter: '',
  collapsedGroups: new Set(),

  groups: [],
  tasks: [],
  trash: [],           // 回收站中的任务
  trashOpen: false,
  archiveOpen: false,  // 归档折叠区（已完成的非看板任务）
  envs: [],
  skills: [],
  mcp: [],
  models: [],
  providers: [],
  agents: [],
  vendors: [],         // SSO 登录厂商状态 [{ vendor, name, loggedIn, user, apiBase, ... }]
  workdir: '',
  detected: {},        // envId -> { list, at }
  envConn: {},         // envId -> { ok, message, at } 真实连接测试结果
  changes: [],         // 本次会话改动的文件 [{ path, name }]
  notePath: null,      // 当前打开的笔记文件路径（笔记库任务下）
  noteName: '',        // 当前笔记标题（编辑区 tab / 标题栏）
  noteTabs: []         // 打开的笔记标签 [{ path, name, dirty }]
}

const subs = new Map()

export function on(topic, fn) {
  if (!subs.has(topic)) subs.set(topic, new Set())
  subs.get(topic).add(fn)
  return () => subs.get(topic).delete(fn)
}

export function emit(topic, payload) {
  const set = subs.get(topic)
  if (!set) return
  for (const fn of set) {
    try { fn(payload) } catch (e) { console.error('[zzwork] listener error', topic, e) }
  }
}

export function activeTask() {
  return state.tasks.find((t) => t.id === state.taskId) || null
}

// 归档 = 已完成的「非看板」任务（work/code）。看板卡片的已完成不算归档。
export function isArchived(t) {
  return !!t && (t.scope || 'long') !== 'board' && t.status === 'done'
}

// 笔记库 = 内部任务（type/scope 'note' 或 meta.notesVault），复用三面板与对话，但对外不可见
export function isNotesVault(t) {
  if (!t) return false
  if (t.scope === 'note' || t.type === 'note') return true
  const m = typeof t.meta === 'string' ? parseJSON(t.meta, {}) : (t.meta || {})
  return m.notesVault === true
}

// 新手指引的隐藏运行任务（供大模型执行 Skill 安装命令），不出现在项目/便签列表
export function isOnboardingTask(t) {
  if (!t) return false
  if (t.scope === 'onboard' || t.type === 'onboard') return true
  const m = typeof t.meta === 'string' ? parseJSON(t.meta, {}) : (t.meta || {})
  return m.onboarding === true
}

// 主动任务 = 内部隐藏任务（信息源侦察器 / 待处理项），不出现在项目/便签列表
export function isProactiveTask(t) {
  if (!t) return false
  if (t.scope === 'proactive' || t.type === 'proactive') return true
  const m = typeof t.meta === 'string' ? parseJSON(t.meta, {}) : (t.meta || {})
  return !!m.proactiveRole
}

// AI 总管 = 内部隐藏任务（项目顶部的调度对话），不出现在项目树/归档
export function isOrchestratorTask(t) {
  if (!t) return false
  if (t.scope === 'orchestrator' || t.type === 'orchestrator') return true
  const m = typeof t.meta === 'string' ? parseJSON(t.meta, {}) : (t.meta || {})
  return m.orchestrator === true
}

export function parseJSON(s, dflt) {
  try { return JSON.parse(s) } catch { return dflt }
}

export function taskMeta(task) {
  if (!task) return {}
  return typeof task.meta === 'string' ? parseJSON(task.meta, {}) : (task.meta || {})
}

export function envById(id) {
  return state.envs.find((e) => e.id === id) || null
}

export function agentById(id) {
  return state.agents.find((a) => a.id === id) || null
}

export function modelById(id) {
  return state.models.find((m) => m.id === id) || state.models.find((m) => m.is_default) || null
}

// 执行体 → 模型提供方类型约束：
//   claude-code 走 Anthropic 消息协议 → 只列 Anthropic 提供方
//   其他 CLI（codex/opencode/zcode…）→ 只列 OpenAI 兼容提供方
//   内置 / 外部执行体不限类型
export function agentModelType(agentId) {
  if (!agentId || agentId === 'external') return ''
  if (agentId === 'claude-code') return 'anthropic'
  return 'openai_compatible'
}

// 按执行体筛选可用模型（provider 缺 type 视为 openai_compatible）
export function modelsForAgent(agentId, models = state.models, providers = state.providers) {
  const want = agentModelType(agentId)
  if (!want) return models
  const typeById = new Map(providers.map((p) => [p.id, p.type]))
  return models.filter((m) => {
    const t = typeById.get(m.provider_id) || m.type || 'openai_compatible'
    return want === 'anthropic' ? t === 'anthropic' : t !== 'anthropic'
  })
}
