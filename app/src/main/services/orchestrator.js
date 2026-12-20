// AI 总管：一个隐藏的常驻任务 + 本机 HTTP 编排接口。
// 总管执行体本身不解决具体问题，只负责把用户目标分发到相关任务会话、等待结果并汇总。
// HTTP 服务只绑定 127.0.0.1，随机端口 + 随机 token；token 只注入总管执行体的环境变量。
const http = require('http')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { getStore } = require('./store')

let server = null
// orchTaskId -> Set(childRunId)：停止总管时级联停止所有已下发的子任务
const activeChildren = new Map()
let baseUrl = ''
let token = ''
let starting = null

const INTERNAL_SCOPES = new Set(['note', 'onboard', 'proactive', 'orchestrator'])
const INTERNAL_META = ['notesVault', 'onboarding', 'proactiveRole', 'orchestrator']

function parseMeta(s) {
  if (!s) return {}
  if (typeof s === 'object') return s
  try { return JSON.parse(s) || {} } catch { return {} }
}

function workRoot() {
  const S = getStore()
  return S.workdir || path.join(os.homedir(), 'zzwork-tasks')
}

function safeName(name) {
  return String(name || 'task').trim().replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'task'
}

function isInternal(t) {
  if (!t) return true
  if (INTERNAL_SCOPES.has(t.scope)) return true
  const m = parseMeta(t.meta)
  return INTERNAL_META.some((k) => !!m[k])
}

function publicTask(t) {
  const m = parseMeta(t.meta)
  return {
    id: t.id,
    name: t.name,
    type: t.type || '',
    scope: t.scope || '',
    category: t.scope === 'board' ? 'board' : 'long',
    status: t.status || '',
    groupId: m.groupId || t.group_id || '',
    agentId: t.agent_id || '',
    modelId: t.model_id || '',
    path: t.path || '',
    brief: String(t.brief || m.brief || '').slice(0, 800),
    updatedAt: t.updated_at || t.created_at || ''
  }
}

function userTasks(q) {
  const S = getStore()
  const query = String(q || '').trim().toLowerCase()
  return S.listTasks()
    .filter((t) => !isInternal(t))
    .filter((t) => !query || String(t.name || '').toLowerCase().includes(query) || String(t.brief || '').toLowerCase().includes(query) || String(t.path || '').toLowerCase().includes(query))
    .map(publicTask)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
}

function groupList() {
  const S = getStore()
  const groups = S.listGroups() || []
  const byId = new Map(groups.map((g) => [g.id, g]))
  const label = (g) => {
    const names = []
    let cur = g
    let guard = 0
    while (cur && guard++ < 20) {
      if (cur.name) names.unshift(cur.name)
      cur = cur.parent_id ? byId.get(cur.parent_id) : null
    }
    return names.join(' / ')
  }
  const tasks = S.listTasks() || []
  const count = new Map()
  for (const t of tasks) {
    const gid = t.group_id || ''
    if (gid) count.set(gid, (count.get(gid) || 0) + 1)
  }
  return groups.map((g) => ({
    id: g.id,
    name: g.name || '',
    parentId: g.parent_id || '',
    path: label(g),
    taskCount: count.get(g.id) || 0
  })).sort((a, b) => String(a.path).localeCompare(String(b.path)))
}

function findUserTask(idOrName) {
  const S = getStore()
  const key = String(idOrName || '').trim()
  if (!key) return null
  return S.listTasks().find((t) => !isInternal(t) && (t.id === key || String(t.name || '').toLowerCase() === key.toLowerCase())) || null
}

function orchestratorTasks() {
  const S = getStore()
  return S.listTasks()
    .filter((t) => t.scope === 'orchestrator' || parseMeta(t.meta).orchestrator)
    .sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')))
}

// 每一个总管对话 = 一个隐藏的 orchestrator 任务，各自有独立工作目录（左下文件区）。
function createOrchestratorTask() {
  const S = getStore()
  const n = orchestratorTasks().length + 1
  const name = n === 1 ? '对话' : '对话 ' + n
  const dir = path.join(workRoot(), '.zzwork', 'orchestrator', 'session-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex'))
  try { fs.mkdirSync(path.join(dir, '.zzwork'), { recursive: true }) } catch {}
  const t = S.createTask({
    name,
    type: 'work',
    scope: 'orchestrator',
    status: 'active',
    path: dir,
    agentId: defaultAgentId(S),
    modelId: defaultModelId(S),
    meta: JSON.stringify({ orchestrator: true })
  })
  notifyRenderer()
  return t
}

function ensureOrchestratorTask() {
  const S = getStore()
  let activeId = ''
  try { activeId = S.getSetting('activeTaskId', '') } catch {}
  const active = activeId ? S.getTask(activeId) : null
  if (active && active.scope === 'orchestrator') return active
  return orchestratorTasks()[0] || createOrchestratorTask()
}

// 新建对话：如果最新的对话还没有任何用户消息，直接复用它，避免连点“新建”
// 产生一堆空会话。
function orchestratorHasUserMessage(S, taskId) {
  try {
    for (const s of S.listSessions(taskId) || []) {
      const msgs = S.listMessages(taskId, s.id) || []
      if (msgs.some((m) => m.role === 'user' && String(m.content || '').trim())) return true
    }
  } catch {}
  return false
}

function newOrReuseOrchestratorTask() {
  const S = getStore()
  const list = orchestratorTasks()
  const empty = list.find((t) => !orchestratorHasUserMessage(S, t.id))
  if (empty) return empty
  return createOrchestratorTask()
}

function uniqueTaskPath(name) {
  const S = getStore()
  const used = new Set(S.listTasks().map((t) => path.resolve(t.path || '').toLowerCase()))
  const base = path.join(workRoot(), safeName(name))
  let p = base
  let i = 2
  while (used.has(path.resolve(p).toLowerCase()) || fs.existsSync(p)) p = base + '-' + i++
  return p
}

function notifyRenderer() {
  try {
    const { BrowserWindow } = require('electron')
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('zz:tasks-changed')
    }
  } catch {}
}

function defaultAgentId(S) {
  try {
    const envs = S.listEnvironments() || []
    const local = envs.find((e) => e.kind === 'local') || envs[0]
    const preferred = local && local.config && local.config.defaultAgent
    const agents = S.listAgents() || []
    if (preferred && agents.some((a) => a.id === preferred)) return preferred
    const cli = agents.find((a) => a.kind === 'cli') || agents[0]
    return (cli && cli.id) || 'claude-code'
  } catch { return 'claude-code' }
}

function defaultModelId(S) {
  try {
    const models = S.listModels() || []
    const m = models.find((x) => x.is_default) || models[0]
    return m ? m.id : ''
  } catch { return '' }
}

function createTask(body) {
  const S = getStore()
  const name = String((body && body.name) || '').trim() || '新任务'
  const category = String((body && (body.category || body.taskCategory || body.scope)) || '').toLowerCase()
  // 看板任务和中长期任务分开：category=board/short 直接落成看板卡片
  if (category === 'board' || category === 'short' || category === 'kanban') {
    return createBoardTask({ title: name, content: (body && (body.content || body.desc || body.description)) || '' })
  }
  const type = String((body && body.type) || 'work')
  const root = path.resolve(workRoot())
  let target = body && body.path ? path.resolve(String(body.path)) : uniqueTaskPath(name)
  // 只允许把新任务目录放在工作目录下，避免总管被诱导写任意系统路径
  if (!(target === root || target.startsWith(root + path.sep))) target = uniqueTaskPath(name)
  try { fs.mkdirSync(path.join(target, '.zzwork'), { recursive: true }) } catch {}
  const groupId = (body && body.groupId) || null
  if (groupId && !S.getGroup(groupId)) throw new Error('任务组不存在：' + groupId)
  const t = S.createTask({
    name, type, scope: 'long', status: 'todo', path: target,
    groupId,
    agentId: defaultAgentId(S),
    modelId: defaultModelId(S)
  })
  notifyRenderer()
  return publicTask(t)
}

function createBoardTask(body) {
  const board = require('./board')
  const title = String((body && (body.title || body.name)) || '').trim() || '新看板任务'
  const content = String((body && (body.content || body.desc || body.description)) || '')
  const t = board.create({ title, content })
  try { fs.mkdirSync(path.join(t.path || '', '.zzwork'), { recursive: true }) } catch {}
  try {
    const S = getStore()
    S.updateTask(t.id, { agent_id: defaultAgentId(S), model_id: defaultModelId(S) })
  } catch {}
  notifyRenderer()
  return publicTask(t)
}

function createNote(body) {
  const notes = require('./notes')
  const title = String((body && (body.title || body.name)) || '').trim() || '新笔记'
  const content = String((body && (body.content || body.body)) || '')
  try { notes.ensureVault() } catch {}
  const n = notes.createNote(title, (body && body.dir) || '')
  if (content.trim()) notes.writeNote(n.path, content)
  notifyRenderer()
  return { path: n.path, name: n.name, folder: n.folder || '' }
}

function taskMessages(task, limit) {
  const S = getStore()
  const session = S.ensureSession(task.id)
  const msgs = S.listMessages(task.id, session.id) || []
  return msgs
    .filter((m) => m.role && (m.kind || 'text') === 'text' && String(m.content || '').trim())
    .slice(-Math.max(1, Math.min(50, Number(limit) || 20)))
    .map((m) => {
      const meta = parseMeta(m.meta)
      return {
        role: m.role,
        agent: meta.agentName || '',
        content: String(m.content || '').slice(0, 2000)
      }
    })
}

// 子任务产出的图片（任务目录顶层）：返回绝对路径，供总管在回复里用 Markdown 直接展示。
const IMG_FILE_RE = /\.(png|jpe?g|webp|gif|svg)$/i
function taskImages(task) {
  if (!task || !task.path || /^(ssh:|\\\\wsl)/i.test(task.path)) return []
  try {
    return fs.readdirSync(task.path, { withFileTypes: true })
      .filter((d) => d.isFile() && IMG_FILE_RE.test(d.name))
      .map((d) => {
        const p = path.join(task.path, d.name)
        let mtime = 0
        try { mtime = fs.statSync(p).mtimeMs } catch {}
        return { path: p, name: d.name, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 8)
      .map(({ path: p, name }) => ({ path: p, name }))
  } catch { return [] }
}

function runReply(task, runId) {
  const S = getStore()
  let msgs = []
  try { msgs = S.listMessages(task.id) || [] } catch {}
  const text = msgs.filter((m) => m.role === 'assistant' && String(m.content || '').trim() && (m.kind || 'text') === 'text')
  // 同一次运行可能被运行中插入拆成多段，优先取该 run 的最后一段
  const own = [...text].reverse().find((m) => m.run_id === runId)
  const last = own || [...text].reverse()[0]
  return last ? String(last.content).slice(0, 20000) : ''
}

// 单次运行结果：/send wait:false + 轮询用。finished 后附带图片，便于总管直接贴图。
function runOutcome(task, runId) {
  const S = getStore()
  let run = null
  try { run = S.getRun(runId) } catch {}
  if (!run || run.task_id !== task.id) return null
  const finished = !!run.status && run.status !== 'running'
  return {
    ok: run.status === 'done',
    status: run.status,
    task: publicTask(task),
    sessionId: run.session_id || '',
    runId,
    reply: finished ? runReply(task, runId) : '',
    error: run.error || '',
    images: finished ? taskImages(task) : []
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

function sendToTask(task, text, opts, orch) {
  const chat = require('./chat')
  const S = getStore()
  const session = S.ensureSession(task.id)
  const kind = task.scope === 'board' ? 'board' : 'long'
  if ((task.scope || 'long') !== 'board' && task.status === 'done') {
    return Promise.resolve({ ok: false, status: 'error', task: publicTask(task), sessionId: session.id, runId: '', reply: '', error: '任务已完成并归档，不能继续对话' })
  }
  // wait:false 立即返回 runId，总管随后用 /tasks/<id>/runs/<runId> 轮询（见 prompt）。
  // 默认仍前台等待，兼容不带 wait 的调用。
  const wait = !(opts && opts.wait === false)
  const timeoutMs = Math.max(60000, Math.min(4 * 60 * 60 * 1000, Number(opts && opts.timeoutMs) || 2 * 60 * 60 * 1000))
  if (!wait) {
    let rid = ''
    const offAsk = chat.onPost((ev) => {
      if (!ev || ev.type !== 'ask' || ev.taskId !== task.id) return
      flowEvent(orch, {
        type: 'ask', kind, taskId: task.id, name: task.name,
        runId: ev.runId || rid, requestId: ev.requestId, input: ev.input
      })
    })
    const p = chat.send({
      taskId: task.id, sessionId: session.id, text,
      onFinish: ({ status }) => {
        try { offAsk() } catch {}
        if (rid && orch) {
          const set = activeChildren.get(orch)
          if (set) { set.delete(rid); if (!set.size) activeChildren.delete(orch) }
        }
        let reply = ''
        try {
          const msgs = S.listMessages(task.id, session.id) || []
          const last = [...msgs].reverse().find((m) => m.role === 'assistant' && String(m.content || '').trim() && (m.kind || 'text') !== 'aux')
          reply = last ? String(last.content).slice(0, 20000) : ''
        } catch {}
        flowEvent(orch, {
          type: 'run-done', kind, taskId: task.id, name: task.name, runId: rid,
          status, ok: status === 'done', reply: reply.slice(0, 600), error: status === 'done' ? '' : '执行回合未完成'
        })
      }
    })
    if (p && typeof p.then === 'function') {
      p.then((r) => {
        rid = (r && r.runId) || ''
        if (rid && orch) {
          let set = activeChildren.get(orch)
          if (!set) { set = new Set(); activeChildren.set(orch, set) }
          set.add(rid)
        }
      }).catch(() => { try { offAsk() } catch {} })
    }
    return p.then((r) => ({
      ok: true, waiting: false, task: publicTask(task), sessionId: session.id, runId: r && r.runId
    }))
  }
  return new Promise((resolve) => {
    let runId = ''
    let settled = false
    let timer = null
    let offAsk = () => {}
    const finish = (status, error) => {
      if (settled) return
      settled = true
      try { offAsk() } catch {}
      if (runId && orch) {
        const set = activeChildren.get(orch)
        if (set) { set.delete(runId); if (!set.size) activeChildren.delete(orch) }
      }
      // 看板卡片经总管执行：开始时进行中，成功结束后进入待审核
      if (kind === 'board') {
        try {
          const cur = S.getTask(task.id)
          if (cur) {
            S.updateTask(task.id, { status: status === 'done' ? 'review' : (cur.status === 'doing' ? 'doing' : cur.status) })
            notifyRenderer()
          }
        } catch {}
      }
      if (timer) { clearTimeout(timer); timer = null }
      let reply = ''
      try {
        const msgs = S.listMessages(task.id, session.id) || []
        const last = [...msgs].reverse().find((m) => m.role === 'assistant' && String(m.content || '').trim() && (m.kind || 'text') !== 'aux')
        reply = last ? String(last.content).slice(0, 20000) : ''
      } catch {}
      resolve({
        ok: status === 'done',
        status,
        task: publicTask(task),
        sessionId: session.id,
        runId,
        reply,
        error: error || ''
      })
    }
    timer = setTimeout(() => {
      try { if (runId) chat.stop(runId) } catch {}
      finish('timeout', '等待任务回合超时，已尝试中止')
    }, timeoutMs)
    if (kind === 'board' && task.status !== 'doing') {
      try { S.updateTask(task.id, { status: 'doing' }); notifyRenderer() } catch {}
    }
    offAsk = chat.onPost((ev) => {
      if (!ev || ev.type !== 'ask' || ev.taskId !== task.id) return
      flowEvent(orch, {
        type: 'ask', kind, taskId: task.id, name: task.name,
        runId: ev.runId || runId, requestId: ev.requestId, input: ev.input
      })
    })
    let p
    try {
      p = chat.send({
        taskId: task.id,
        sessionId: session.id,
        text,
        onFinish: ({ status }) => finish(status)
      })
    } catch (e) {
      finish('error', (e && e.message) || String(e))
      return
    }
    if (p && typeof p.then === 'function') {
      p.then((r) => {
        runId = (r && r.runId) || ''
        if (runId && orch) {
          let set = activeChildren.get(orch)
          if (!set) { set = new Set(); activeChildren.set(orch, set) }
          set.add(runId)
        }
      }).catch((e) => finish('error', (e && e.message) || String(e)))
    } else if (p && p.runId) runId = p.runId
  })
}

function agentEnv(task) {
  if (!baseUrl || !token) return {}
  return {
    ZZWORK_ORCH_URL: baseUrl,
    ZZWORK_ORCH_TOKEN: token,
    ZZWORK_ORCH_TASK_ID: (task && task.id) || ''
  }
}

function flowEvent(orch, data) {
  try {
    const { BrowserWindow } = require('electron')
    const payload = { ...data, orch: String(orch || ''), at: Date.now() }
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('zz:orchestrator:flow', payload)
    }
  } catch {}
}

function prompt() {
  return [
    '【对话模式】你是用户的调度器，不是具体问题的执行者。',
    '你的职责：理解目标 → 找到相关任务 → 把具体工作分发给对应任务的会话 → 等待结果 → 汇总给用户。',
    '硬性约束：',
    '- 不要直接用 Read/Edit/Write/Bash 去修改文件或执行业务操作；具体工作必须在目标任务里完成。',
    '- 例外：浏览器是最后手段——优先用 API/Skill/WebFetch；只有确实需要登录、点击、填表或编辑网页且其它方式不可行时才用 zzwork-browser，系统会弹窗询问用户是否允许。涉及本地文件修改、代码改动、长期推进的工作仍分发给对应任务。',
    '- 你只通过本机编排 API 操作；环境变量已注入：$ZZWORK_ORCH_URL、$ZZWORK_ORCH_TOKEN、$ZZWORK_ORCH_TASK_ID。',
    '- 每次请求带 Authorization: Bearer $ZZWORK_ORCH_TOKEN 和 X-Zzwork-Orch: $ZZWORK_ORCH_TASK_ID（用于把执行流画到当前对话会话）；不要把 token 写进回复、文件或任务指令。',
    '- 子任务耗时可能超过 2 分钟：/send 一律带 wait:false 立即拿 runId，再用 /tasks/<id>/runs/<runId>?wait=90 长轮询到结束；禁止把 curl 丢到后台（后台任务不会把结果带回本轮），也禁止在任务仍 running 时结束回合或给最终总结。',
    '- 给子任务的消息要以用户视角提需求，像用户本人在说“我需要/请帮我…”：只写目标、必要的事实背景、交付物/验收标准；禁止写“要做的事/步骤/先…再…/修改某个文件/执行某条命令/具体实现方案”。',
    '',
    '可用接口（Bash + curl）：',
    '  GET  $ZZWORK_ORCH_URL/tasks?q=关键词                 列出用户任务（含看板）',
    '  GET  $ZZWORK_ORCH_URL/groups                          列出任务组（建议新任务归属时使用）',
    '  GET  $ZZWORK_ORCH_URL/tasks/<id>/messages?limit=20   查看任务最近对话',
    '  POST $ZZWORK_ORCH_URL/tasks/<id>/send                在任务会话里开始执行，拿到 runId',
    '       body: {"text":"需求 + 必要背景 + 交付/验收标准（不要写具体实现步骤）","wait":false}',
    '  GET  $ZZWORK_ORCH_URL/tasks/<id>/runs/<runId>?wait=90 轮询运行状态；status=running 时继续轮询，',
    '       结束后返回 status/reply 和 images（子任务目录里的图片绝对路径）',
    '  POST $ZZWORK_ORCH_URL/tasks                          新建中长期任务 body: {"name":"...","category":"long","type":"work|code","groupId":"...","confirm":true}',
    '  POST $ZZWORK_ORCH_URL/tasks                          新建看板任务 body: {"name":"...","category":"board","content":"..."}（短期/看板任务）',
    '  POST $ZZWORK_ORCH_URL/board                          新建看板任务 body: {"title":"...","content":"..."}（等价 category=board）',
    '  POST $ZZWORK_ORCH_URL/notes                          新建笔记 body: {"title":"...","content":"...","dir":""}',
    '',
    '示例：',
    '  curl -sS -H "Authorization: Bearer $ZZWORK_ORCH_TOKEN" -H "X-Zzwork-Orch: $ZZWORK_ORCH_TASK_ID" "$ZZWORK_ORCH_URL/tasks?q=报表"',
    '  curl -sS -X POST -H "Authorization: Bearer $ZZWORK_ORCH_TOKEN" -H "X-Zzwork-Orch: $ZZWORK_ORCH_TASK_ID" -H "Content-Type: application/json" \\',
    '    --data \'{"text":"需求：...\\n背景：...\\n交付/验收：...","wait":false}\' \\',
    '    "$ZZWORK_ORCH_URL/tasks/<id>/send"',
    '  curl -sS -H "Authorization: Bearer $ZZWORK_ORCH_TOKEN" -H "X-Zzwork-Orch: $ZZWORK_ORCH_TASK_ID" \\',
    '    "$ZZWORK_ORCH_URL/tasks/<id>/runs/<runId>?wait=90"',
    '',
    '工作方式：',
    '1. 先 /tasks 查是否已有相关任务，可能命中多个；不要急着新建。任务分两类：短期、一次性、需要看板流转的用 category=board（可直接创建）；持续维护、项目型、中长期推进的用 category=long。',
    '1.0 分发后在当前回合内持续轮询：每个 run 反复调用 /runs/<runId>?wait=90（最多 40 次），直到 status 不是 running；所有已下发的 run 都结束后再写最终总结。不要提前结束回合，也不要把 curl 放后台；40 次后仍未结束就如实告诉用户任务仍在执行。',
    '1.1 中长期任务是用户需要跨较长时间完成的任务。创建前必须先向用户确认：先用 /groups 查任务组并给出最匹配的建议（任务名、类型、建议组、理由），问用户是否确认以及是否需要换组/不分组；用户明确确认后，才用 confirm:true 和对应 groupId 创建。未确认前不要创建中长期任务。看板任务不用确认，可直接建。',
    '2. 调用其他 task 时只转需求，不教怎么做：以用户自己的口吻发给任务，内容只包含需求/目标、必要的业务背景（事实）、交付物/验收标准、优先级或时间要求。不要指定文件、步骤、命令、代码、实现方案或工具选择；不要出现“要做的事”“第一步/第二步”“先查 X 再改 Y”这类实现指令。由对应任务自己的执行体判断怎么做。',
    '2.1 背景信息要足够对方独立判断，但不要替它做技术选型；如果缺少业务决策，先用 AskUserQuestion 问用户，不要把问题包装成实现步骤。',
    '3. 多个任务可并行：逐个 /send wait:false 拿到 runId，再轮流轮询每个 run；不要用 run_in_background，也不要不等结果就继续。',
    '4. 只有确认没有相关任务时，才新建 task / board；需要沉淀知识时新建 note。',
    '5. 向用户展示执行数据流：分发了哪些任务、每个任务返回什么、最终整合结论。结果里的 images 是子任务生成的图片绝对路径，必须在最终回复里用 Markdown 直接贴出来，例如 ![图表](</绝对路径/图.png>)；不要只说“文件在目录里”。',
    '6. 复杂目标先给用户一句执行计划，再开始调用；不要自己解决具体业务问题。'
  ].join('\n')
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > 2 * 1024 * 1024) { reject(new Error('请求体过大')); try { req.destroy() } catch {} ; return }
      chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) }
      catch { reject(new Error('JSON 解析失败')) }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj))
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length })
  res.end(body)
}

async function handle(req, res) {
  if (req.headers.authorization !== 'Bearer ' + token) return sendJson(res, 401, { error: 'unauthorized' })
  const u = new URL(req.url, 'http://127.0.0.1')
  const parts = u.pathname.split('/').filter(Boolean)
  const method = req.method || 'GET'
  const orch = String(req.headers['x-zzwork-orch'] || u.searchParams.get('orch') || '')

  try {
    if (method === 'GET' && parts.length === 1 && parts[0] === 'health') return sendJson(res, 200, { ok: true })
    if (method === 'GET' && parts.length === 1 && parts[0] === 'tasks') return sendJson(res, 200, { tasks: userTasks(u.searchParams.get('q')) })
    if (method === 'GET' && parts.length === 1 && parts[0] === 'groups') return sendJson(res, 200, { groups: groupList() })
    if (method === 'POST' && parts.length === 1 && parts[0] === 'tasks') {
      const body = await readBody(req)
      const category = String((body && (body.category || body.taskCategory || body.scope)) || '').toLowerCase()
      const board = category === 'board' || category === 'short' || category === 'kanban'
      // 中长期任务必须先向用户确认任务名/类型/任务组；看板任务可以直接建
      if (!board && (!body || body.confirm !== true)) {
        return sendJson(res, 400, {
          error: '创建中长期任务前需要用户确认任务名、类型和任务组；确认后带 confirm:true 和 groupId 重试',
          needConfirm: true
        })
      }
      const task = createTask(body)
      flowEvent(orch, { type: 'created', kind: task.scope === 'board' ? 'board' : 'long', taskId: task.id, name: task.name })
      return sendJson(res, 200, { task })
    }
    if (method === 'POST' && parts.length === 1 && parts[0] === 'board') {
      const task = createBoardTask(await readBody(req))
      flowEvent(orch, { type: 'created', kind: 'board', taskId: task.id, name: task.name })
      return sendJson(res, 200, { task })
    }
    if (method === 'POST' && parts.length === 1 && parts[0] === 'notes') {
      const note = createNote(await readBody(req))
      flowEvent(orch, { type: 'created', kind: 'note', name: note.name, path: note.path })
      return sendJson(res, 200, { note })
    }
    if (parts[0] === 'tasks' && parts.length >= 2) {
      const task = findUserTask(decodeURIComponent(parts[1]))
      if (!task) return sendJson(res, 404, { error: '任务不存在' })
      if (method === 'GET' && parts.length === 3 && parts[2] === 'messages') {
        return sendJson(res, 200, { task: publicTask(task), messages: taskMessages(task, u.searchParams.get('limit')) })
      }
      if (method === 'GET' && parts.length === 4 && parts[2] === 'runs') {
        const runId = decodeURIComponent(parts[3])
        let out = runOutcome(task, runId)
        if (!out) return sendJson(res, 404, { error: '运行记录不存在' })
        // 长轮询：最多等 90 秒，单次 HTTP 调用始终短于 Bash 的 120 秒默认超时，
        // 总管可以安全地反复调用，直到 status 不再是 running。
        const waitSec = Math.max(0, Math.min(90, Number(u.searchParams.get('wait')) || 0))
        const deadline = Date.now() + waitSec * 1000
        while (out.status === 'running' && Date.now() < deadline) {
          await sleep(500)
          out = runOutcome(task, runId) || out
        }
        return sendJson(res, 200, out)
      }
      if (method === 'POST' && parts.length === 3 && parts[2] === 'send') {
        const body = await readBody(req)
        const text = String((body && body.text) || '').trim()
        if (!text) return sendJson(res, 400, { error: 'text 不能为空' })
        if (text.length > 20000) return sendJson(res, 400, { error: 'text 过长' })
        const S = getStore()
        const kind = task.scope === 'board' ? 'board' : 'long'
        const active = (S.listRuns(task.id) || []).find((r) => r.status === 'running')
        if (active) {
          flowEvent(orch, { type: 'run-start', kind, taskId: task.id, name: task.name, prompt: text.slice(0, 300), already: true })
          return sendJson(res, 409, { error: '任务正在运行', runId: active.id })
        }
        flowEvent(orch, { type: 'run-start', kind, taskId: task.id, name: task.name, prompt: text.slice(0, 300) })
        const out = await sendToTask(task, text, body, orch)
        // wait:false 时 out 只是“已开始”，status 还是空的；真正的 run-done 由
        // sendToTask 里的 onFinish 在本轮结束时发。这里如果照常发一条，会把
        // 正在执行的节点立刻标成失败（status=undefined → error）。
        if (!out || out.waiting !== false) {
          flowEvent(orch, {
            type: 'run-done', kind, taskId: task.id, name: task.name, runId: out && out.runId,
            status: out && out.status, ok: out && out.ok,
            reply: String((out && out.reply) || '').slice(0, 600),
            error: (out && out.error) || ''
          })
        } else if (out.runId) {
          // wait:false 只拿到了 runId：把它补回流程图节点，后续 reconcile 才能
          // 认出这个节点的运行记录，而不是拿该任务上一条已完成的旧 run 来覆盖状态。
          flowEvent(orch, { type: 'run-linked', kind, taskId: task.id, name: task.name, runId: out.runId })
        }
        return sendJson(res, 200, out)
      }
    }
    return sendJson(res, 404, { error: 'not found' })
  } catch (e) {
    return sendJson(res, 500, { error: (e && e.message) || String(e) })
  }
}

function start() {
  if (server) return Promise.resolve(agentEnv())
  if (starting) return starting
  token = crypto.randomBytes(24).toString('hex')
  starting = new Promise((resolve) => {
    server = http.createServer((req, res) => { handle(req, res).catch((e) => sendJson(res, 500, { error: e.message })) })
    // send 接口要等目标任务整轮跑完，不能被 Node 的默认请求超时截断
    server.requestTimeout = 0
    server.on('error', (e) => {
      console.error('[zzwork] AI 总管服务启动失败：' + e.message)
      server = null
      starting = null
      resolve({})
    })
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      baseUrl = `http://127.0.0.1:${port}`
      starting = null
      resolve(agentEnv())
    })
  })
  return starting
}

function stop() {
  try { if (server) server.close() } catch {}
  server = null
  baseUrl = ''
  token = ''
}

function stopChildren(orchTaskId) {
  const set = activeChildren.get(String(orchTaskId || ''))
  if (!set || !set.size) return 0
  const chat = require('./chat')
  const ids = [...set]
  for (const rid of ids) { try { chat.stop(rid) } catch {} }
  activeChildren.delete(String(orchTaskId || ''))
  return ids.length
}

function register(ipcMain) {
  start()
  ipcMain.handle('zz:orchestrator:ensure', async () => {
    await start()
    const t = ensureOrchestratorTask()
    return { taskId: t.id, name: t.name }
  })
  ipcMain.handle('zz:orchestrator:new', async () => {
    await start()
    const t = newOrReuseOrchestratorTask()
    return { taskId: t.id, name: t.name }
  })
  ipcMain.handle('zz:orchestrator:info', () => ({ taskId: ensureOrchestratorTask().id, url: baseUrl, ready: !!baseUrl }))
}

module.exports = { register, start, stop, stopChildren, ensureTask: ensureOrchestratorTask, agentEnv, prompt, userTasks }
