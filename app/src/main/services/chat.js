// AI 会话服务：按会话选择执行体/模型；内置模型流式 + CLI 执行体；变更注入、摘要、简介、子代理编排
const fs = require('fs')
const path = require('path')
const { chatStream } = require('../../core/ai')
const { runAgent, detectAgents, KNOWN_AGENTS } = require('../../core/agentRunner')
const { resolveTaskEnv, parseRemotePath, GLOBAL_ENV } = require('../../core/envs')
const { getStore } = require('./store')
const secrets = require('./secrets')
const changes = require('./changes')
const remotefs = require('./remotefs')
const sessionFiles = require('./sessionFiles')
const { taskJoin, readTextFile, writeTaskTextFile, listTaskDir, invalidateTextCache } = require('./taskfiles')
const notes = require('./notes')

const runs = new Map()
// 后台 shell（Claude run_in_background 启动的常驻命令）：按会话归集，随会话 meta 持久化
const shells = new Map() // sessionId -> Map(shellId -> shell)
const SHELL_LIMIT = 30
let seq = 0
let getWin = null

// run id 需在进程重启后仍唯一：DB 里已有历史 run，纯自增会撞主键
function nextRunId() {
  seq += 1
  return `run-${Date.now().toString(36)}-${seq.toString(36)}`
}

const HISTORY_CHARS = 24000
const MEMORY_LIMIT = 4000
const KEYINFO_LIMIT = 4000
const BRIEF_LIMIT = 4000

// 图片附件：仅接受位图，缩略图存消息 meta，全分辨率 dataUrl 只在本轮内存流转
const IMG_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }
const IMG_MAX_BYTES = 8 * 1024 * 1024
const ATT_MAX = 30

const postHooks = new Set()
function onPost(cb) {
  if (typeof cb !== 'function') return () => {}
  postHooks.add(cb)
  return () => { try { postHooks.delete(cb) } catch {} }
}
function post(payload) {
  for (const cb of [...postHooks]) { try { cb(payload) } catch {} }
  const win = getWin && getWin()
  if (win && !win.isDestroyed()) win.webContents.send('zz:chat:event', payload)
}

// 合并上游高频流片段，减少 IPC 消息量：同类型（delta/thinking）文本累积后约 40ms 下发一次；
// 遇到结构性事件（step/plan/done…）先 flush 再发，保证先后顺序不乱。
function makeStream({ taskId, sessionId, runId }) {
  const raw = (o) => post({ taskId, sessionId, runId, ...o })
  let type = ''
  let buf = ''
  let timer = null
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null }
    if (buf && type) { raw({ type, text: buf }); buf = '' }
    type = ''
  }
  const push = (t, text) => {
    if (!text) return
    if (type && type !== t) flush()
    type = t
    buf += text
    if (!timer) timer = setTimeout(flush, 40)
  }
  return {
    emit: (o) => { flush(); raw(o) },
    delta: (text) => push('delta', text),
    thinking: (text) => push('thinking', text),
    flush
  }
}

// 辅助 LLM 调用（功能网络/实现逻辑/摘要/简介）可见化：在对话里以可折叠卡片展示 start → done/error
function auxStart(taskId, sessionId, title) {
  const S = getStore()
  let sid = sessionId
  if (!sid) {
    try { const ss = S.listSessions(taskId).filter((s) => s.kind !== 'ask'); sid = ss.length ? ss[0].id : '' } catch {}
  }
  let messageId = ''
  try { messageId = S.addMessage(taskId, 'assistant', '', { sessionId: sid, kind: 'aux', meta: { title, status: 'running' } }) } catch {}
  post({ taskId, sessionId: sid, type: 'aux', messageId, title, status: 'running' })
  const finalize = (m) => {
    try { if (messageId) S.updateMessage(messageId, { meta: JSON.stringify(m) }) } catch {}
    post({ taskId, sessionId: sid, type: 'aux', messageId, title, status: m.status, summary: m.summary || '', details: m.details || '' })
  }
  return {
    messageId,
    done(summary, details) { finalize({ title, status: 'done', summary: summary || '', details: details || '' }) },
    error(msg) { finalize({ title, status: 'error', summary: msg || '失败' }) }
  }
}

function envLabelOf(env) {
  if (!env) return '本机'
  if (env.kind === 'wsl') return `WSL:${env.distro || (env.config && env.config.distro) || ''}`
  if (env.kind === 'ssh') {
    const c = env.config || {}
    const u = env.user || c.user, h = env.host || c.host
    return `SSH:${u ? u + '@' : ''}${h || ''}`
  }
  return '本机'
}

// 任务 -> 环境（含 ssh 密码）；执行体、变更检测、Skills 选择共用
function taskEnv(S, task) {
  const env = resolveTaskEnv(S, task)
  if (env.kind === 'ssh' && !env.secret) env.secret = secrets.get('zzwork.ssh.' + env.id) || ''
  return env
}

// 任务内路径拼接：ssh:// 用 POSIX 分隔符，其余用本地 path

function parseDataUrl(dataUrl) {
  const m = /^data:([^;]+);base64,([\s\S]+)$/.exec(String(dataUrl || ''))
  return m ? { mime: m[1].toLowerCase(), data: m[2] } : null
}

// 缩略图只用于气泡展示：限制为位图 dataURL 且体积可控
function safeThumb(t) {
  const s = String(t || '')
  return /^data:image\/(png|jpeg|webp|gif);base64,/.test(s) && s.length <= 300000 ? s : ''
}

// 把前端粘贴的图片写到任务目录 .zzwork/uploads（兼容 local/UNC/ssh），坏图跳过不中断
async function persistAttachments({ task, attachments }) {
  const out = []
  if (!task || !task.path || !Array.isArray(attachments)) return out
  const list = attachments.slice(0, ATT_MAX)
  for (let i = 0; i < list.length; i++) {
    const a = list[i] || {}
    const d = parseDataUrl(a.dataUrl)
    const ext = d && IMG_EXT[d.mime]
    if (!ext) continue
    const buf = Buffer.from(d.data, 'base64')
    if (!buf.length || buf.length > IMG_MAX_BYTES) continue
    const name = `img-${Date.now().toString(36)}-${i}-${Math.random().toString(36).slice(2, 6)}.${ext}`
    const target = taskJoin(task.path, '.zzwork', 'uploads', name)
    try {
      if (parseRemotePath(target)) {
        const rf = parseRemotePath(target)
        await remotefs.writeBase64(rf.envId, rf.remotePath, buf.toString('base64'))
      } else {
        await fs.promises.mkdir(path.dirname(target), { recursive: true })
        await fs.promises.writeFile(target, buf)
      }
      // 落盘写原图（供预览/放大）；传给模型的 dataUrl 用缩好的 sendDataUrl（若有），
      // 避免超大截图让网关/模型处理失败（返回空/卡住）。
      out.push({ name, path: target, rel: '.zzwork/uploads/' + name, mime: d.mime, size: buf.length, thumb: safeThumb(a.thumb), dataUrl: a.sendDataUrl || a.dataUrl })
    } catch { /* 单张失败不影响其余 */ }
  }
  return out
}

function parseMeta(s) {
  if (!s) return {}
  if (typeof s === 'object') return s
  try { return JSON.parse(s) } catch { return {} }
}

function publicSession(s) {
  if (!s) return null
  const m = parseMeta(s.meta)
  return {
    id: s.id, task_id: s.task_id, parent_session_id: s.parent_session_id || '', kind: s.kind || 'chat',
    title: s.title || '会话', agent_id: s.agent_id || '', model_id: s.model_id || '',
    summary: s.summary || '', created_at: s.created_at, updated_at: s.updated_at,
    checkpoint: m.ck ? { kind: m.ck.kind, head: m.ck.head || '', branch: m.ck.branch || '', at: m.ck.at || 0 } : null
  }
}

function providerOf(S, model) {
  if (!model) return null
  return S.listProviders().find((p) => p.id === model.provider_id) || null
}

function keyOf(S, model) {
  const p = providerOf(S, model)
  if (p) {
    const k = secrets.get('zzwork.key.provider.' + p.id)
    if (k) return k
  }
  return model ? (secrets.get('zzwork.key.' + model.id) || '') : ''
}

function modelLike(S, model) {
  if (!model) return null
  const p = providerOf(S, model)
  return p ? { ...model, type: p.type, base_url: p.base_url } : model
}

function pickDefaultModel(S) {
  const models = S.listModels()
  return models.find((m) => m.is_default) || models[0] || null
}

const KNOWN_AGENT_BY_ID = new Map(KNOWN_AGENTS.map((a) => [a.id, a]))
const FALLBACK_AGENT = { id: 'claude-code', name: 'Claude Code', kind: 'cli', where: 'local', cmd: 'claude' }
const DETECT_TTL = 10 * 60 * 1000

const refreshingEnvs = new Set()

function persistEnvAgents(S, env, ids) {
  if (!env || !env.id) return
  const set = new Set(ids)
  const list = []
  for (const a of KNOWN_AGENTS) list.push({ id: a.id, name: a.name || a.id, ok: set.has(a.id), pkg: a.pkg || '' })
  try { S.setSetting('zz:detect:' + env.id, JSON.stringify({ list, at: Date.now() })) } catch {}
}

// 后台探测并把结果写入缓存，供后续任务切换直接命中（不阻塞调用方）
async function refreshEnvAgents(S, env, hadCache) {
  if (!env) return
  const key = env.id || 'local'
  if (refreshingEnvs.has(key)) return
  refreshingEnvs.add(key)
  try {
    const ids = await Promise.race([
      detectAgents(env),
      new Promise((r) => setTimeout(() => r(undefined), env.kind === 'local' ? 12000 : 8000))
    ])
    // 探测为空且已有缓存时不覆盖，避免临时连不上导致误判为无执行体
    if (Array.isArray(ids) && (ids.length || (!hadCache && env.kind === 'local'))) persistEnvAgents(S, env, ids)
  } catch {} finally {
    refreshingEnvs.delete(key)
  }
}

// 该环境可用的执行体 id；命中缓存立即返回。
// blocking=false（任务切换/信息展示）时过期也只在后台刷新，避免 SSH/WSL 探测拖慢切换；
// blocking=true（真正开跑）时才现探测，确保执行体选择准确。
async function envAgentIds(S, env, { blocking = true } = {}) {
  if (!env) return null
  let cached = null
  try {
    const raw = S.getSetting('zz:detect:' + env.id, '')
    if (raw) {
      const d = JSON.parse(raw)
      if (d && Array.isArray(d.list)) cached = { ids: d.list.filter((a) => a.ok).map((a) => a.id), at: Number(d.at) || 0 }
    }
  } catch {}
  if (cached && Date.now() - cached.at < DETECT_TTL) return cached.ids
  if (!blocking) {
    refreshEnvAgents(S, env, !!cached).catch(() => {})
    return cached ? cached.ids : null
  }
  try {
    const ids = await Promise.race([
      detectAgents(env),
      new Promise((r) => setTimeout(() => r(undefined), env.kind === 'local' ? 12000 : 8000))
    ])
    if (Array.isArray(ids) && (ids.length || !cached)) {
      if (ids.length || env.kind === 'local') persistEnvAgents(S, env, ids)
      return ids
    }
  } catch {}
  return cached ? cached.ids : null
}

// 已知 CLI 只有确实装在目标环境里才可用；用户自定义命令（cmd 被改过）一律照常尝试
function agentUsable(agent, available) {
  if (!agent) return false
  if (agent.kind === 'external') return true
  const known = KNOWN_AGENT_BY_ID.get(agent.id)
  if (!known || !available) return true
  const cmd = String(agent.cmd || '').trim()
  if (cmd && cmd !== String(known.cmd || '').trim()) return true
  return available.has(agent.id)
}

// 执行体选择按任务所在环境来：会话/任务绑定优先，其次环境默认执行体，最后环境首个可用 CLI
async function pickAgentModel(S, task, session, opts = {}) {
  const agents = S.listAgents()
  const env = taskEnv(S, task)
  const ids = await envAgentIds(S, env, opts)
  const available = ids ? new Set(ids) : null
  const usableAgents = agents.filter((a) => agentUsable(a, available))
  const envDefault = env && env.config && env.config.defaultAgent
  const boundIds = [
    session && session.agent_id,
    task && task.agent_id,
    envDefault
  ].filter(Boolean)
  let agent = null
  for (const id of boundIds) {
    const a = agents.find((x) => x.id === id)
    if (agentUsable(a, available)) { agent = a; break }
  }
  if (!agent) {
    // 只回退到「确实探测到可用」的已知 CLI；自定义执行体没有探测结果，
    // 不能因为 agentUsable 对未知项返回 true 就被当成兜底（否则会选中未安装的
    // cursor-agent 之类，直接 sh: not found）。没有可用项时优先保留任务绑定的
    // 执行体，让报错指向用户预期的那个。
    const boundTask = agents.find((a) => task && a.id === task.agent_id)
    agent = usableAgents.find((a) => a.kind === 'cli' && KNOWN_AGENT_BY_ID.has(a.id))
      || boundTask
      || agents.find((a) => a.kind === 'cli' && KNOWN_AGENT_BY_ID.has(a.id))
      || usableAgents.find((a) => a.kind === 'cli')
      || agents.find((a) => a.kind === 'cli')
      || FALLBACK_AGENT
  }
  // 看板卡片以「看板配置」的执行体为准：卡片可能残留创建时的旧 agent_id。
  // 配置了可用执行体就用它；未配置时沿用上面解析出的工具型 CLI。
  if (task && task.scope === 'board') {
    let boardAgentId = ''
    try { boardAgentId = (JSON.parse(S.getSetting('board.config', '') || '{}') || {}).agent_id || '' } catch {}
    const configured = boardAgentId ? agents.find((a) => a.id === boardAgentId) : null
    if (configured && agentUsable(configured, available)) {
      agent = configured
    }
  }
  // 绑定在目标环境不可用的执行体时，落定回退结果，避免每次会话都重新猜测
  const taskAgent = agents.find((a) => a.id === (task && task.agent_id))
  const fallbackFrom = taskAgent && !agentUsable(taskAgent, available) && taskAgent.id !== agent.id ? taskAgent : null
  if (fallbackFrom) {
    try { S.updateTask(task.id, { agent_id: agent.id }) } catch {}
    task.agent_id = agent.id
  }
  const sessionAgent = session && session.agent_id ? agents.find((a) => a.id === session.agent_id) : null
  if (sessionAgent && !agentUsable(sessionAgent, available) && sessionAgent.id !== agent.id) {
    try { S.updateSession(session.id, { agent_id: agent.id }) } catch {}
    session.agent_id = agent.id
  }
  const models = S.listModels()
  const model = models.find((m) => m.id === (session && session.model_id))
    || models.find((m) => m.id === (task && task.model_id))
    || models.find((m) => m.is_default)
    || models[0]
    || null
  return { agents, usableAgents, agent, models, model, env, fallbackFrom }
}

// 任务/会话选中的应用模型（含 provider 的 base_url 与 Key），CLI 执行体按它运行
function appModelTarget(S, task, session) {
  const models = S.listModels()
  const model = models.find((m) => m.id === (session && session.model_id))
    || models.find((m) => m.id === (task && task.model_id))
    || models.find((m) => m.is_default)
    || models[0]
    || null
  if (!model) return null
  const provider = providerOf(S, model)
  const baseUrl = String(model.base_url || (provider && provider.base_url) || '').trim()
  const apiKey = keyOf(S, model)
  if (!baseUrl || !apiKey) return null
  return {
    id: model.id,
    name: model.name,
    modelId: String(model.model_id || model.name),
    baseUrl,
    apiKey,
    provider,
    type: String((provider && provider.type) || model.type || 'openai_compatible')
  }
}

const OC_PROVIDER = 'zzwork'

// 生成 opencode 的自定义 provider 配置（OPENCODE_CONFIG_CONTENT 注入），让它走本应用配置的模型
function opencodeConfigContent(target) {
  const anthropic = /anthropic/i.test(target.type + ' ' + target.baseUrl)
  const cfg = {
    $schema: 'https://opencode.ai/config.json',
    provider: {
      [OC_PROVIDER]: {
        npm: anthropic ? '@ai-sdk/anthropic' : '@ai-sdk/openai-compatible',
        name: (target.provider && target.provider.name) || OC_PROVIDER,
        options: { baseURL: target.baseUrl, apiKey: target.apiKey },
        models: { [target.modelId]: { name: target.name || target.modelId } }
      }
    },
    model: OC_PROVIDER + '/' + target.modelId
  }
  return JSON.stringify(cfg)
}

// 执行体按选中模型运行的参数：模型 id / 环境变量 / 额外启动参数
function cliProviderArgs(agent, target) {
  if (!target || !agent) return null
  if (agent.id === 'opencode') {
    return {
      model: OC_PROVIDER + '/' + target.modelId,
      envVars: { OPENCODE_CONFIG_CONTENT: opencodeConfigContent(target) }
    }
  }
  if (agent.id === 'codex') {
    return {
      model: target.modelId,
      envVars: { ZZWORK_API_KEY: target.apiKey },
      extraArgs: [
        '-c', 'model_provider=' + OC_PROVIDER,
        '-c', 'model_providers.' + OC_PROVIDER + '.name=' + OC_PROVIDER,
        '-c', 'model_providers.' + OC_PROVIDER + '.base_url=' + target.baseUrl,
        '-c', 'model_providers.' + OC_PROVIDER + '.env_key=ZZWORK_API_KEY',
        '-c', 'model_providers.' + OC_PROVIDER + '.wire_api=responses'
      ]
    }
  }
  // claude-code 走 Anthropic 消息协议（<base>/v1/messages）：OpenAI 兼容网关只要支持该协议即可直接注入
  if (agent.id === 'claude-code') {
    const base = String(target.baseUrl).replace(/\/+$/, '').replace(/\/v1$/i, '')
    const native = /api\.anthropic\.com/i.test(base)
    return {
      model: target.modelId,
      envVars: {
        ANTHROPIC_BASE_URL: base,
        ...(native ? { ANTHROPIC_API_KEY: target.apiKey } : { ANTHROPIC_AUTH_TOKEN: target.apiKey }),
        // 自定义网关的模型名通过 env 下发，不用 --model：新版 Claude Code 会校验 --model 是否在其
        // 已知模型列表中，自定义名称（如 DeepSeek-V4.1-Flash）会报 [claude-code:unrecognized_model]。
        ANTHROPIC_MODEL: target.modelId,
        ANTHROPIC_DEFAULT_FABLE_MODEL: target.modelId,
        ANTHROPIC_DEFAULT_OPUS_MODEL: target.modelId,
        ANTHROPIC_DEFAULT_SONNET_MODEL: target.modelId,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: target.modelId,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
      }
    }
  }
  return null
}

function resolveSession(S, taskId, sessionId) {
  if (sessionId) {
    const s = S.getSession(sessionId)
    if (s && s.task_id === taskId) return s
  }
  return S.ensureSession(taskId)
}

// 远端任务每次切换都会走这里；这些文件通常只在一轮对话结束时变化，短缓存避免反复 SFTP 读
const TASK_TEXT_TTL = 15000

async function readMemory(task) {
  if (!task || !task.path) return ''
  return readTextFile(taskJoin(task.path, '.zzwork', 'memory.md'), MEMORY_LIMIT, { ttl: TASK_TEXT_TTL })
}

// 任务关键信息（账号、密钥、人名等）：用户手写或执行体写入 .zzwork/keyinfo.md
async function readKeyInfo(task) {
  if (!task || !task.path) return ''
  return readTextFile(taskJoin(task.path, '.zzwork', 'keyinfo.md'), KEYINFO_LIMIT, { ttl: TASK_TEXT_TTL })
}

async function readInfo(task) {
  if (!task || !task.path) return ''
  const next = await readTextFile(taskJoin(task.path, '.zzwork', 'info.md'), BRIEF_LIMIT, { ttl: TASK_TEXT_TTL })
  if (next) return next
  // 兼容旧任务：根目录 info.md 首次读取时迁入 .zzwork
  const legacy = taskJoin(task.path, 'info.md')
  const old = await readTextFile(legacy, BRIEF_LIMIT, { ttl: TASK_TEXT_TTL })
  if (old && !parseRemotePath(task.path)) {
    try {
      const dir = path.join(task.path, '.zzwork')
      await fs.promises.mkdir(dir, { recursive: true })
      await fs.promises.rename(path.join(task.path, 'info.md'), path.join(dir, 'info.md'))
    } catch {}
  }
  return old
}

// 画板摘要：用户可能在画板上用图形/文字表达诉求；随下一次请求携带，注入后标记已发送
function boardDigest(S, task) {
  if (!task) return { text: '', hash: '' }
  const raw = S.getSetting('session:canvas:' + task.id, '')
  if (!raw) return { text: '', hash: '' }
  let data = null
  try { data = JSON.parse(raw) } catch { return { text: '', hash: '' } }
  if (!data || typeof data !== 'object') return { text: '', hash: '' }
  const shapes = Array.isArray(data.shapes) ? data.shapes
    : (Array.isArray(data.strokes) ? data.strokes.map((s) => ({ type: 'pen', points: s && s.pts })) : [])
  const edges = Array.isArray(data.edges) ? data.edges : []
  const NAME = { rect: '矩形', roundRect: '圆角矩形', ellipse: '椭圆', diamond: '菱形', text: '文字', note: '便签', pen: '笔迹' }
  const label = (s) => {
    if (!s) return '图形'
    const t = s.text ? String(s.text).replace(/\s+/g, ' ').trim() : ''
    return (NAME[s.type] || '图形') + (t ? '「' + t.slice(0, 120) + '」' : '')
  }
  const byId = new Map(shapes.filter((s) => s && s.id).map((s) => [s.id, s]))
  const lines = []
  let penCount = 0
  for (const s of shapes) {
    if (!s) continue
    if (s.type === 'pen') { penCount++; continue }
    lines.push('- ' + label(s))
  }
  if (penCount) lines.push(`- 自由笔迹 ${penCount} 条（略）`)
  for (const e of edges) {
    const a = byId.get(e && e.from), b = byId.get(e && e.to)
    if (!a || !b) continue
    const lb = e.label ? '（' + String(e.label).slice(0, 60) + '）' : ''
    lines.push(`- ${label(a)} → ${label(b)}${lb}`)
  }
  if (!lines.length) return { text: '', hash: '' }
  return { text: '【画板（用户与你的图形交互）】\n' + lines.join('\n'), hash: raw }
}

// 功能网络 → 紧凑文本摘要（供提示词注入，实现「基于功能编程」）
function featureNetSummary(map) {
  if (!map || !Array.isArray(map.nodes) || !map.nodes.length) return ''
  const kids = new Map()
  for (const n of map.nodes) {
    const p = n.parent || ''
    if (!kids.has(p)) kids.set(p, [])
    kids.get(p).push(n)
  }
  const lines = []
  const seen = new Set()
  const walk = (pid, depth) => {
    if (depth > 6) return
    for (const n of (kids.get(pid) || [])) {
      if (seen.has(n.id)) continue
      seen.add(n.id)
      const rw = []
      if (n.reads && n.reads.length) rw.push('读 ' + n.reads.join('、'))
      if (n.writes && n.writes.length) rw.push('写 ' + n.writes.join('、'))
      const pad = depth === 0 ? '- ' : depth === 1 ? '  · ' : '      ‣ '
      lines.push(`${pad}${n.title}${n.desc ? '：' + n.desc : ''}${rw.length ? ' [' + rw.join('；') + ']' : ''}`)
      walk(n.id, depth + 1)
    }
  }
  walk('', 0)
  let text = lines.join('\n')
  if (text.length > 2500) text = text.slice(0, 2500) + '\n…（功能网络过长，已截断）'
  return text
}

// 生成画板摘要并在注入后标记已发送版本（未发送改动由前端角标提示）
function boardPart(S, task) {
  let r = { text: '', hash: '' }
  try { r = boardDigest(S, task) } catch { return '' }
  if (!r.text) return ''
  try {
    if (S.getSetting('session:canvasSent:' + task.id, '') !== r.hash) {
      S.setSetting('session:canvasSent:' + task.id, r.hash)
    }
    post({ taskId: task.id, type: 'board-sent' })
  } catch {}
  return r.text
}

async function appendChatFile(task, role, content, meta) {
  try {
    if (!task || !task.path) return
    const stamp = new Date().toTimeString().slice(0, 8)
    const m = meta || {}
    const tag = [m.sessionTitle ? 'session=' + m.sessionTitle : '', m.agentName ? 'agent=' + m.agentName : '',
      m.modelName ? 'model=' + m.modelName : ''].filter(Boolean).join(' · ')
    const head = `## ${role === 'user' ? '用户' : 'AI'} · ${stamp}${tag ? ' · ' + tag : ''}\n\n`
    const body = head + String(content || '').trim() + '\n\n'
    const r = parseRemotePath(task.path)
    if (r) {
      const dir = taskJoin(task.path, '.zzwork', 'chat')
      const file = taskJoin(dir, new Date().toISOString().slice(0, 10) + '.md')
      const rf = parseRemotePath(file)
      await remotefs.appendText(rf.envId, rf.remotePath, body)
      return
    }
    const dir = path.join(task.path, '.zzwork', 'chat')
    await fs.promises.mkdir(dir, { recursive: true })
    const file = path.join(dir, new Date().toISOString().slice(0, 10) + '.md')
    await fs.promises.appendFile(file, body)
  } catch {}
}

function approxTokens(text) { return Math.max(1, Math.ceil(String(text || '').length / 4)) }

// 无 usage（CLI 执行体或兼容网关不回传）时按文本量估算输入/输出，保证前端始终能显示「输入/输出」拆分
function contentText(c) {
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((b) => (b && b.type === 'text' ? b.text : '')).join('')
  return ''
}
function estimateInputTokens(sys, history) {
  const sysText = typeof sys === 'string' ? sys : contentText(sys)
  const histText = (history || []).map((m) => contentText(m.content)).join('\n')
  return approxTokens(sysText + '\n' + histText)
}

// 按事件到达顺序把一轮输出记成 parts（思考/工具/正文交错），并带上各段耗时
function createTurnLog() {
  const t0 = Date.now()
  const parts = []
  let lastPart = null
  const closeThink = () => {
    if (lastPart && lastPart.t === 'think' && lastPart.ms == null) lastPart.ms = Date.now() - lastPart.t0
  }
  const api = {
    parts,
    think(text) {
      if (!text) return
      if (lastPart && lastPart.t === 'think') {
        lastPart.text += text
      } else {
        lastPart = { t: 'think', text, t0: Date.now() }
        parts.push(lastPart)
      }
    },
    text(text) {
      if (!text) return
      closeThink()
      if (lastPart && lastPart.t === 'text') lastPart.text += text
      else {
        lastPart = { t: 'text', text }
        parts.push(lastPart)
      }
    },
    step(st) {
      if (!st || !st.id) return null
      closeThink()
      let p = parts.find((x) => x.t === 'tool' && x.id === st.id)
      if (!p) {
        p = { t: 'tool', id: st.id, name: st.name || '步骤', detail: st.detail || '', status: st.status || 'running', t0: Date.now() }
        if (st.input !== undefined) p.input = st.input
        if (st.output !== undefined) p.output = st.output
        parts.push(p)
        lastPart = p
      } else {
        if (st.name) p.name = st.name
        if (st.detail != null) p.detail = st.detail
        if (st.status) p.status = st.status
        // 完整工具输入/输出只用于落盘（文件全量），渲染取 detail
        if (st.input !== undefined) p.input = st.input
        if (st.output !== undefined) p.output = st.output
      }
      if (p.status && p.status !== 'running' && p.ms == null) p.ms = Date.now() - p.t0
      return p
    },
    finish() {
      closeThink()
      for (const p of parts) if (p.t === 'tool' && p.status === 'running') {
        p.status = 'done'
        if (p.ms == null) p.ms = Date.now() - p.t0
      }
      const out = parts.map((p) => {
        if (p.t === 'text') return { t: 'text', text: p.text }
        if (p.t === 'think') return { t: 'think', text: p.text, ms: p.ms }
        const o = { t: 'tool', id: p.id, name: p.name, detail: p.detail || '', status: p.status, ms: p.ms }
        if (p.input !== undefined) o.input = p.input
        if (p.output !== undefined) o.output = p.output
        return o
      })
      return { parts: out, durationMs: Date.now() - t0 }
    }
  }
  return api
}

async function init(taskId, sessionId) {
  const S = getStore()
  const task = S.getTask(taskId)
  if (!task) return { task: null, messages: [], sessions: [] }
  // 打开任务时把 .zzwork/sessions 与 DB 缓存双向收敛（文件为准 + 旧数据惰性迁移）。
  // 远端 transcript 可能很大，SFTP 也可能抖动：最多等 2 秒，随后先用 DB 缓存渲染；
  // 后台继续同步，避免切任务被一个挂起的远端读操作卡死。
  const reconcileP = sessionFiles.reconcileTask(task, S).catch(() => {})
  if (/^ssh:\/\//i.test(String(task.path || ''))) {
    await Promise.race([reconcileP, new Promise((r) => setTimeout(r, 2000))])
  } else {
    await reconcileP
  }
  const session = resolveSession(S, taskId, sessionId)
  // 任务切换路径：不阻塞在执行体探测上，命中缓存即可，过期后后台刷新
  const { agent, model, env, fallbackFrom } = await pickAgentModel(S, task, session, { blocking: false })
  const messages = S.listMessages(taskId, session.id)
  const chars = messages.reduce((n, m) => n + String(m.content || '').length, 0)
  const sessions = S.listSessions(taskId).filter((s) => s.kind !== 'ask').map(publicSession)
  const agentNotice = fallbackFrom
    ? `执行体「${fallbackFrom.name}」在${envLabelOf(env)}不可用，已切换为「${agent.name}」`
    : ''
  return {
    task,
    session: publicSession(session),
    sessions,
    agentId: agent.id,
    agentName: agent.name,
    agentKind: agent.kind,
    agentNotice,
    modelId: model ? model.id : '',
    modelName: model ? model.name : '',
    envLabel: envLabelOf(env),
    brief: task.brief || '',
    memory: await readMemory(task),
    messages,
    // 本轮还在跑的助手消息只在内存里（收尾才落库），切回任务时用它重建气泡
    live: liveSnapshot(task.id, session.id),
    shells: shellList(session.id),
    models: S.listModels().map((m) => ({ id: m.id, name: m.name, provider_id: m.provider_id })),
    usage: { messages: messages.length, chars, tokens: Math.ceil(chars / 4) }
  }
}

function liveSnapshot(taskId, sessionId) {
  for (const [runId, entry] of runs) {
    if (!entry || entry.aborted || entry.taskId !== taskId || entry.sessionId !== sessionId) continue
    const snap = typeof entry.snapshot === 'function' ? entry.snapshot() : {}
    return {
      runId,
      startedAt: entry.startedAt || null,
      content: snap.content || '',
      thinking: snap.thinking || '',
      parts: Array.isArray(snap.parts) ? snap.parts : [],
      plan: Array.isArray(snap.plan) ? snap.plan : [],
      asks: entry.asks ? [...entry.asks].map(([requestId, input]) => ({ requestId, input })) : []
    }
  }
  return null
}

// 正在等待用户回答 AskUserQuestion 的任务（运行未结束但被提问阻塞）
function listAwaiting() {
  const S = getStore()
  const ids = new Set()
  for (const e of runs.values()) {
    if (!e || !e.asks || e.asks.size === 0 || !e.taskId) continue
    // 仅面向用户的顶层会话（隐藏询问/子代理的提问无法在便签里回答，不计入）
    let kind = ''
    try { const sess = e.sessionId ? S.getSession(e.sessionId) : null; kind = sess ? sess.kind : '' } catch {}
    if (kind === 'chat' && !e.parentRunId) ids.add(e.taskId)
  }
  return [...ids]
}

function finishRun(runId, status, result, usage) {
  const S = getStore()
  const entry = runs.get(runId)
  const u = usage || {}
  const input = Number(u.input) || 0
  const output = Number(u.output) || 0
  const cached = Number(u.cached) || 0
  try {
    S.updateRun(runId, {
      status, result: String(result || ''), tokens: (input + output) || approxTokens(result),
      input_tokens: input, output_tokens: output, cached_tokens: cached,
      finished_at: new Date().toISOString()
    })
  } catch {}
  // 面向用户的会话（kind='chat'）在顶层轮次结束时记为「有未读的 AI 回复」；
  // 隐藏询问(ask)/子代理(subagent)与子轮次不算，避免干扰未读标记
  if (entry && status !== 'stopped') {
    let kind = ''
    try { const sess = entry.sessionId ? S.getSession(entry.sessionId) : null; kind = sess ? sess.kind : '' } catch {}
    if (kind === 'chat' && !entry.parentRunId) {
      markTaskReply(S, entry.taskId)
      post({ type: 'unread', taskId: entry.taskId })
    }
  }
  // 本轮可能改写了 memory/keyinfo/info：让下一次读取拿到新内容
  if (entry && entry.taskId) {
    try {
      const t = S.getTask(entry.taskId)
      if (t && t.path) invalidateTextCache(String(t.path) + path.sep)
      if (t && t.scope === 'orchestrator' && status === 'done') autoNameOrchestratorTask(entry.taskId).catch(() => {})
    } catch {}
  }
  if (entry && entry.onFinish) { try { entry.onFinish({ status, result: String(result || ''), usage: usage || null }) } catch {} }
  runs.delete(runId)
}

// 记录任务「最近一次 AI 回复结束」时间，供渲染层与 ui:taskRead 比较得出未读
function markTaskReply(S, taskId) {
  if (!taskId) return
  try {
    let m = {}
    try { m = JSON.parse(S.getSetting('ui:taskReplyAt', '') || '{}') || {} } catch {}
    m[taskId] = Date.now()
    const keys = Object.keys(m)
    if (keys.length > 800) {
      keys.sort((a, b) => (m[a] || 0) - (m[b] || 0))
      for (const k of keys.slice(0, keys.length - 600)) delete m[k]
    }
    S.setSetting('ui:taskReplyAt', JSON.stringify(m))
  } catch {}
}

function sessionMetaUpdate(S, sessionId, patch) {
  const s = S.getSession(sessionId)
  if (!s) return
  const meta = { ...parseMeta(s.meta), ...patch }
  S.updateSession(sessionId, { meta: JSON.stringify(meta) })
  return meta
}

// 会话的后台 shell：首次访问从会话 meta 恢复（应用重启后仍可见）
function shellMap(S, sessionId) {
  let m = shells.get(sessionId)
  if (m) return m
  m = new Map()
  try {
    const arr = parseMeta(S.getSession(sessionId) && S.getSession(sessionId).meta).bgShells
    if (Array.isArray(arr)) for (const sh of arr) if (sh && sh.id) m.set(sh.id, sh)
  } catch {}
  shells.set(sessionId, m)
  return m
}

function shellPersist(S, sessionId, m) {
  const arr = [...m.values()].slice(-SHELL_LIMIT)
  sessionMetaUpdate(S, sessionId, { bgShells: arr })
  return arr
}

function shellList(sessionId) {
  const S = getStore()
  return [...shellMap(S, sessionId).values()].filter((s) => s && s.status === 'running')
}

function shellUpsert(S, sessionId, patch) {
  if (!patch || !patch.id) return null
  const m = shellMap(S, sessionId)
  // 只有运行中的后台 shell 需要展示；结束/失败的直接移除
  if (patch.status && patch.status !== 'running') {
    m.delete(patch.id)
    shellPersist(S, sessionId, m)
    return { id: patch.id, removed: true }
  }
  const cur = { ...(m.get(patch.id) || {}), ...patch }
  m.set(cur.id, cur)
  shellPersist(S, sessionId, m)
  return cur
}

// 应用重启后，上一进程启动的后台 shell 已经不存在；清掉持久化的 bgShells，避免 UI 一直显示「运行中」
function clearStaleShells() {
  const S = getStore()
  try {
    for (const t of S.listTasks()) {
      let sessions = []
      try { sessions = S.listSessions(t.id) || [] } catch {}
      for (const sess of sessions) {
        const meta = parseMeta(sess.meta)
        if (!Array.isArray(meta.bgShells) || !meta.bgShells.length) continue
        delete meta.bgShells
        try { S.updateSession(sess.id, { meta: JSON.stringify(meta) }) } catch {}
      }
    }
    shells.clear()
  } catch {}
}

function stopShell(p) {
  const S = getStore()
  const sessionId = p && p.sessionId
  if (!sessionId || !p.id) return false
  const m = shellMap(S, sessionId)
  const sh = m.get(p.id)
  if (!sh) return false
  m.delete(p.id)
  shellPersist(S, sessionId, m)
  // 执行体仍在运行：终止其进程树（后台命令是它的子进程）
  const entry = sh.runId ? runs.get(sh.runId) : null
  if (entry && typeof entry.kill === 'function') { try { entry.kill() } catch {} }
  post({ taskId: p.taskId || sh.taskId, sessionId, runId: sh.runId || '', type: 'shell', shell: { id: p.id, removed: true } })
  return true
}

// 归档 = 已完成的非看板任务；只读，不允许继续对话（隐藏 ask 会话除外，保证 @ 仍可作答）
const taskIsArchived = (t) => !!t && (t.scope || 'long') !== 'board' && t.status === 'done'

async function send(p) {
  const S = getStore()
  const task = S.getTask(p.taskId)
  const runId = nextRunId()
  if (!task) {
    post({ taskId: p.taskId, runId, type: 'done', error: '任务不存在' })
    return { runId }
  }
  const session = resolveSession(S, p.taskId, p.sessionId)
  if (taskIsArchived(task) && session && session.kind !== 'ask') {
    post({ taskId: task.id, runId, type: 'done', error: '该任务已完成并归档，不能继续对话；可在左侧「归档」恢复为进行中' })
    return { runId }
  }
  const { agent, model, env } = await pickAgentModel(S, task, session)
  S.createRun({
    id: runId, taskId: task.id, sessionId: session.id, parentRunId: p.parentRunId || '',
    agentId: agent.id, modelId: model ? model.id : '', prompt: p.text || ''
  })
  const entry = {
    kill: null, taskId: task.id, sessionId: session.id, childRunIds: new Set(),
    onFinish: p.onFinish || null, aborted: false, parentRunId: p.parentRunId || '',
    startedAt: Date.now(), snapshot: null, asks: null,
    // 运行中插入：仅 claude 系列支持向运行中的进程追加 user 帧；其余走排队兜底。
    // 首个 runner 挂载前到达的消息先缓冲（pendingInject），挂载后立即冲刷。
    injectCapable: agent.id === 'claude-code', everMounted: false, pendingInject: []
  }
  runs.set(runId, entry)
  if (p.parentRunId && runs.has(p.parentRunId)) runs.get(p.parentRunId).childRunIds.add(runId)

  const depth = Number(p.depth) || 0
  processRun({ runId, entry, task, session, agent, model, env, prompt: p.text || '', attachments: Array.isArray(p.attachments) ? p.attachments : [], depth, onAsk: p.onAsk }).catch((e) => {
    post({ taskId: task.id, sessionId: session.id, runId, type: 'done', error: e.message })
    finishRun(runId, 'error', '')
  })
  return { runId, sessionId: session.id }
}

// 运行中插入：把用户新消息作为额外 user 帧写入仍在运行的 claude 进程（同一 run，不另起回合），
// 立即落库并回显。执行体不支持（非 claude / 进程已结束 / 正处于 @@ASK 间隙）时返回 injected:false，
// 由前端退回「排队，等本轮结束后再发」。
async function inject(p) {
  const S = getStore()
  const runId = p && p.runId
  const entry = runId ? runs.get(runId) : null
  if (!entry || entry.aborted) return { injected: false }
  const task = S.getTask(entry.taskId)
  const session = S.getSession(entry.sessionId)
  if (!task || !session) return { injected: false }
  const text = p.text || ''
  const savedFull = await persistAttachments({ task, attachments: Array.isArray(p.attachments) ? p.attachments : [] })
  const saved = savedFull.map(({ dataUrl, ...rest }) => rest)
  // 先写帧成功才落库，避免进程已不可写时留下重复消息。
  // 首个 runner 挂载前（processRun 仍在做变更检测、尚未 spawn 执行体）先缓冲，挂载后立即冲刷；
  // 非 claude 或挂载后再次到达但进程已结束 → 交给前端排队兜底。
  if (typeof entry.inject === 'function') {
    if (!entry.inject(text, savedFull)) return { injected: false }
  } else if (entry.injectCapable && !entry.everMounted && !entry.aborted) {
    entry.pendingInject.push({ text, atts: savedFull })
  } else {
    return { injected: false }
  }
  let mid = ''
  try {
    mid = S.addMessage(entry.taskId, 'user', text, {
      sessionId: entry.sessionId, runId,
      meta: { injected: true, ...(saved.length ? { attachments: saved } : {}) }
    })
    const chatLog = [text, saved.length ? '[图片] ' + saved.map((s) => s.name).join(', ') : ''].filter(Boolean).join('\n\n')
    appendChatFile(task, 'user', chatLog || '(图片)', { sessionTitle: session.title })
  } catch {}
  post({ taskId: entry.taskId, sessionId: entry.sessionId, runId, type: 'user', text, messageId: mid, attachments: saved, injected: true })
  return { injected: true, messageId: mid }
}

async function processRun({ runId, entry, task, session, agent, model, env: envIn, prompt, attachments, depth = 0, onAsk: onAskHook }) {
  const S = getStore()
  const post2 = (o) => post({ taskId: task.id, sessionId: session.id, runId, ...o })
  const env = envIn || taskEnv(S, task)
  post2({ type: 'phase', phase: 'changes' })

  // 先把用户消息落盘并回显，再去做可能很慢的工作区变更检测（git status/diff 等），
  // 避免「点了发送却要等几秒消息气泡才出现」。
  // 图片附件落盘（.zzwork/uploads），全分辨率 dataUrl 仅本轮内存流转、不落 meta
  const savedFull = await persistAttachments({ task, attachments })
  const saved = savedFull.map(({ dataUrl, ...rest }) => rest)
  const userText = prompt || ''

  const mid = S.addMessage(task.id, 'user', userText, {
    sessionId: session.id, runId,
    meta: {
      agentId: agent.id, agentName: agent.name,
      modelId: model ? model.id : '', modelName: model ? model.name : '',
      ...(saved.length ? { attachments: saved } : {})
    }
  })
  const chatLog = [userText, saved.length ? '[图片] ' + saved.map((s) => s.name).join(', ') : ''].filter(Boolean).join('\n\n')
  appendChatFile(task, 'user', chatLog || '(图片)', { sessionTitle: session.title })
  post2({ type: 'user', text: userText, messageId: mid, attachments: saved })

  let ch = null
  let turnStartP = null
  try {
    const collectP = changes.collect({ task, agent, env, ck: parseMeta(session.meta).ck })
      .catch((e) => ({ text: '', summary: '变更检测失败：' + e.message, count: 0, detail: '', ck: null }))
    // 回合开始的快照既要尽快启动，又必须在本轮执行前完成——否则执行体可能在快照前就改好了文件，
    // 导致本次改动被算进基线、diff 卡片漏掉该文件。collect 与 capture 并行，两者都 await 后再分发。
    const captureP = changes.captureTurn(task, env).catch(() => null)
    ch = await collectP
    turnStartP = Promise.resolve(await captureP)
  } catch { ch = null }

  if (entry.aborted) {
    try {
      S.addMessage(task.id, 'assistant', '(已停止)', {
        sessionId: session.id, kind: 'text', runId, meta: { status: 'stopped' }
      })
    } catch {}
    post2({ type: 'done', content: '(已停止)' })
    finishRun(runId, 'stopped', '')
    return
  }

  if (ch && ch.text) {
    const cmid = S.addMessage(task.id, 'assistant', ch.summary, {
      sessionId: session.id, kind: 'context', runId,
      meta: { summary: ch.summary, details: ch.detail, count: ch.count }
    })
    post2({
      type: 'context', messageId: cmid,
      summary: ch.summary, details: ch.detail, count: ch.count
    })
  } else if (ch && ch.summary) {
    post2({ type: 'phase', phase: 'changes', summary: ch.summary })
  }

  if (agent.kind === 'external') runExternal({ runId, task, session, agent, prompt: userText })
  else runCli({ runId, task, session, agent, changes: ch, prompt: userText, env, turnStartP, attachments: savedFull, depth })
}

// 外部执行体：把本任务的提问转发到远端被分享任务，用远端隐藏会话作答后回填到本地对话
async function runExternal({ runId, task, session, agent, prompt }) {
  const S = getStore()
  const post2 = (o) => post({ taskId: task.id, sessionId: session.id, runId, ...o })
  let answer = ''
  let err = ''
  const pl = require('../../core/shareLink').parseShareLink(agent && agent.link)
  if (!pl) err = '外部执行体链接无效'
  else {
    try {
      const r = await fetch(pl.base + '/s/' + pl.token + '/ask', {
        method: 'POST',
        headers: { 'x-zzwork-share': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ question: prompt, fromTask: task.name })
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok || !j.ok) throw new Error(j.error || ('远端返回 HTTP ' + r.status))
      answer = String(j.answer || '（远端无内容）')
    } catch (e) { err = String((e && e.message) || e) }
  }
  if (err) {
    const content = '远程执行体调用失败：' + err
    const mid = S.addMessage(task.id, 'assistant', content, { sessionId: session.id, kind: 'error', runId, meta: { status: 'error' } })
    post2({ type: 'done', content, messageId: mid, error: err })
    finishRun(runId, 'error', '')
    return
  }
  // 远端一次性返回，这里分段回填以复用前端的增量渲染观感
  try {
    const step = Math.max(1, Math.ceil(answer.length / 40))
    for (let i = 0; i < answer.length; i += step) {
      post2({ type: 'delta', text: answer.slice(i, i + step) })
      await new Promise((res) => setTimeout(res, 15))
    }
  } catch {}
  const mid = S.addMessage(task.id, 'assistant', answer, {
    sessionId: session.id, kind: 'text', runId, meta: { agentId: agent.id, agentName: agent.name }
  })
  appendChatFile(task, 'assistant', answer, { sessionTitle: session.title })
  post2({ type: 'done', content: answer, messageId: mid })
  finishRun(runId, 'done', answer)
  scheduleAfterTurn(task.id, session.id)
}

// 回合结束后的文件差异卡片：对话后展示本次改动的文件与 diff
function scheduleTurnDiff({ task, session, runId, env, turnStartP }) {
  if (!turnStartP) return
  setTimeout(async () => {
    try {
      const turnStart = await turnStartP
      if (!turnStart) return
      const d = await changes.turnDiff(task, env, turnStart)
      if (!d || !Array.isArray(d.files) || !d.files.length) return
      const S = getStore()
      const summary = `本次修改 ${d.files.length} 个文件`
      const meta = { files: d.files, note: d.note || '' }
      const mid = S.addMessage(task.id, 'assistant', summary, {
        sessionId: session.id, kind: 'diff', runId, meta
      })
      post({
        taskId: task.id, sessionId: session.id, runId, type: 'diff',
        messageId: mid, summary, files: d.files, note: meta.note
      })
    } catch {}
  }, 40)
}

function buildHistory(S, taskId, sessionId) {
  const session = S.getSession(sessionId)
  const meta = parseMeta(session && session.meta)
  const all = S.listMessages(taskId, sessionId).filter((m) => m.role && (m.kind || 'text') === 'text')
  let list = all
  if (meta.summaryMsgId) {
    const i = all.findIndex((m) => m.id === meta.summaryMsgId)
    if (i >= 0) list = all.slice(i + 1)
  }
  list = list.slice(-40)
  let chars = 0
  const out = []
  for (let i = list.length - 1; i >= 0; i--) {
    const c = String(list[i].content || '')
    if (chars + c.length > HISTORY_CHARS && out.length) break
    chars += c.length
    out.unshift({ role: list[i].role === 'user' ? 'user' : 'assistant', content: c })
  }
  return out
}

// 笔记库 / llmwiki 注入块：笔记库任务用「策展人」提示词，其余任务注入笔记概要 + @@WIKI 用法
function notesBlock(task) {
  let summary = ''
  try { summary = notes.notesSummary() } catch {}
  if (notes.isNotesVaultTask(task)) {
    const parts = ['【笔记库】你正在「笔记库」中，只负责帮助用户记录、整理、检索、写作笔记；不要处理与笔记无关的编码或工程任务。']
    if (summary) parts.push('现有笔记：\n' + summary)
    parts.push('需要笔记原文时，可单独输出一行 @@WIKI{"q":"<检索问题>"}@@ 检索。')
    parts.push('需要新建或更新笔记时，单独输出一行 @@NOTE{"op":"create|append|overwrite","title":"<笔记标题>","content":"<markdown 正文>"}@@（create 新建、append 追加到同名笔记、overwrite 整篇覆盖；系统会落盘并记录）。')
    return parts.join('\n\n')
  }
  const noteHint = '当用户要求把内容记录/沉淀为知识笔记时，说明你建议把哪些内容加入笔记，并单独输出一行 @@NOTESUGGEST{"title":"<笔记标题建议>","content":"<建议加入的正文>"}@@。注意：你无权决定如何修改笔记，笔记智能体会自行判断是新建、追加、覆盖还是不记录（未要求时不要主动建议）。'
  if (!summary) return '【知识库笔记·llmwiki】\n' + noteHint
  return '【知识库笔记·llmwiki】用户维护的知识笔记（与这些主题相关时可参考）：\n' + summary +
    '\n需要更具体的笔记细节时，单独输出一行 @@WIKI{"q":"<检索问题>"}@@ 检索笔记原文。\n' + noteHint
}

// ── 跨任务只读询问（@@ASK 协议）──
// 执行体在确实缺少信息时输出 @@ASK{"task":"<名或ID>","q":"问题"}@@，主进程在对方任务的
// 隐藏常驻会话（kind='ask'）里只读问答，再把答案接续回当前 run，继续作答。
const ASK_MAX_ROUNDS = 4
const ASK_MAX_DEPTH = 1
// 只锚定开头的 `{`、截到 `@@` 为止；具体对象边界交给 extractJsonObject 按括号配平切出。
// 不能再用 `(\{[\s\S]*?\})@@`：模型实测会多写一个 `}`（`…"}}@@`），lazy 捕获会把多余的那个也带进来导致 JSON.parse 失败。
const ASK_MARKER_RE = /@@ASK\s*(\{[\s\S]*?)@@/g

// 从「含 JSON 对象」的片段里取出首个括号配平的完整对象（字符串字面量感知）。
// 应对模型偶尔在对象后多写 `}`、或问题正文里含 {session}/{run_id} 这类花括号：
// 直接 JSON.parse 会报错并被静默丢弃（曾导致跨任务 @@ASK 被吞、对方任务收不到问题）。
function extractJsonObject(seg) {
  const s = String(seg || '')
  const start = s.indexOf('{')
  if (start < 0) return null
  let depth = 0, inStr = false, esc = false
  for (let i = start; i < s.length; i++) {
    const c = s[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return s.slice(start, i + 1)
  }
  return null
}
function parseMarkerJson(seg) {
  const raw = extractJsonObject(seg)
  if (raw == null) return null
  try { return JSON.parse(raw) } catch { return null }
}

function parseAskMarkers(text) {
  const out = []
  const s = String(text || '')
  ASK_MARKER_RE.lastIndex = 0
  let m
  while ((m = ASK_MARKER_RE.exec(s)) !== null) {
    const o = parseMarkerJson(m[1])
    if (o && (o.task != null || o.q != null)) out.push({ task: String(o.task || '').trim(), q: String(o.q || '').trim() })
  }
  return out
}

function stripAskMarkers(text) {
  return String(text || '').replace(/@@ASK[\s\S]*?@@/g, '')
}

// 流式安全过滤器：完整 @@ASK/@@WIKI{...}@@ 直接移除；未完成的标记先暂存，避免半截协议泄漏到界面
function makeAskFilter() {
  let hold = ''
  const starts = ['@@ASK', '@@WIKI', '@@NOTE', '@@NOTESUGGEST']
  const earliest = (buf, from) => {
    let best = -1
    for (const p of starts) { const i = buf.indexOf(p, from); if (i >= 0 && (best < 0 || i < best)) best = i }
    return best
  }
  // 末尾可能是某个标记的前半截（如 `@@WI`）→ 暂存，避免半截标记泄漏到界面
  const partialTail = (buf) => {
    for (const p of starts) {
      for (let k = 1; k < p.length; k++) {
        if (buf.endsWith(p.slice(0, k))) return buf.length - k
      }
    }
    return -1
  }
  const process = (buf) => {
    let out = ''
    let i = 0
    while (i < buf.length) {
      const s = earliest(buf, i)
      if (s < 0) {
        const pt = partialTail(buf.slice(i))
        if (pt >= 0) return { out: out + buf.slice(i, i + pt), hold: buf.slice(i + pt) }
        out += buf.slice(i); i = buf.length; break
      }
      out += buf.slice(i, s)
      const close = buf.indexOf('}@@', s)
      if (close < 0) return { out, hold: buf.slice(s) }
      i = close + 3
    }
    return { out, hold: '' }
  }
  return {
    push(text) { const r = process(hold + text); hold = r.hold; return r.out },
    flush() { const h = hold; hold = ''; return h }
  }
}

function askTargetsLine(S, fromTaskId) {
  let tasks = [], groups = []
  try { tasks = S.listTasks().filter((t) => (t.scope || 'long') !== 'board' && !notes.isNotesVaultTask(t) && t.id !== fromTaskId) } catch {}
  try { groups = S.listGroups() } catch {}
  if (!tasks.length) return ''
  let from = {}
  try { from = S.getTask(fromTaskId) || {} } catch {}
  const curGroup = from.group_id || ''
  const gMap = new Map(groups.map((g) => [g.id, g]))
  const short = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n)
  const kiNames = (t) => { try { const a = parseMeta(t.meta).keyinfoNames || []; return (Array.isArray(a) ? a : []).slice(0, 6) } catch { return [] } }
  const one = (t) => {
    const b = short(t.brief, 80)
    const base = b ? `${t.name}：${b}` : t.name
    const names = kiNames(t)
    return names.length ? `${base}（掌握：${names.join('、')}）` : base
  }
  const gname = (gid) => (gMap.get(gid) || {}).name || '未分组'

  const out = []
  // 本组兄弟任务：带完整简介（最相关，优先让模型判断该问谁）
  const siblings = tasks.filter((t) => (t.group_id || '') === curGroup)
  if (siblings.length) {
    out.push(`【本组 · ${gname(curGroup)}】`)
    for (const t of siblings.slice(0, 20)) out.push('- ' + one(t))
  }
  // 其他组：只给组简介（组简介已含各任务一句话说明），避免把每组的完整简介都塞进来
  const others = new Map()
  for (const t of tasks) {
    const gid = t.group_id || ''
    if (gid === curGroup) continue
    if (!others.has(gid)) others.set(gid, [])
    others.get(gid).push(t)
  }
  if (others.size) {
    out.push('【其他组】')
    let n = 0
    for (const [gid, list] of others) {
      if (n >= 30) break
      const gb = short((gMap.get(gid) || {}).brief, 400)
      out.push(`- ${gname(gid)}：${gb || ('任务：' + list.map((t) => t.name).join('、'))}`)
      n++
    }
  }
  return out.join('\n') + (tasks.length > 40 ? `\n…（共 ${tasks.length} 个可询问任务）` : '')
}

function askGuidance(S, fromTaskId, sharedTasks) {
  const line = askTargetsLine(S, fromTaskId)
  const parts = [
    '【跨任务只读询问】若所需信息不在当前上下文/任务记忆/关键信息中，你可以询问其他任务（它们各自拥有独立上下文）。',
    '确实需要时，单独输出一行协议（可一次多条）：',
    '@@ASK{"task":"<任务名或ID>","q":"<具体问题>"}@@',
    '系统会在对方任务的隐藏常驻会话里只读问答，并把答案补给你继续；不要编造对方的信息。'
  ]
  parts.push(line ? '可询问的任务（附简介）：\n' + line : '当前没有可询问的其他任务。')
  const shared = (sharedTasks || []).slice(0, 20)
  if (shared.length) {
    parts.push('可询问的共享任务（用 shared:<id> 作为 task）：\n' + shared.map((x) =>
      `- shared:${x.share_id}「${x.task_name}」分享人 ${x.owner_name || ''} ${x.online ? '在线' : '离线'}${x.task_available ? ' · 可用' : ' · 不可用'}`
    ).join('\n'))
  }
  return parts.join('\n')
}

// 用户消息中通过 @[任务名] 引用的其他任务 → 只读上下文块（附简介/关键信息名，细节可 @@ASK 询问）
const TASK_REF_RE = /@\[([^\]\n]{1,80})\]/g
function taskRefContext(S, fromTaskId, text, canAsk, sharedTasks) {
  const names = []
  const seen = new Set()
  let m
  TASK_REF_RE.lastIndex = 0
  while ((m = TASK_REF_RE.exec(String(text || '')))) {
    const n = String(m[1] || '').trim()
    if (n && !seen.has(n)) { seen.add(n); names.push(n) }
  }
  if (!names.length) return ''
  let tasks = []
  try { tasks = S.listTasks().filter((t) => (t.scope || 'long') !== 'board' && !notes.isNotesVaultTask(t) && t.id !== fromTaskId) } catch {}
  const shared = Array.isArray(sharedTasks) ? sharedTasks : []
  const resolve = (q) => tasks.find((x) => x.id === q) || tasks.find((x) => String(x.name) === q)
    || tasks.find((x) => String(x.name || '').toLowerCase() === q.toLowerCase())
    || tasks.find((x) => String(x.name || '').includes(q)) || null
  const resolveShared = (q) => shared.find((x) => x.task_name === q)
    || shared.find((x) => String(x.task_name || '').toLowerCase() === q.toLowerCase())
    || shared.find((x) => String(x.task_name || '').includes(q)) || null
  const lines = []
  let hasShared = false
  for (const n of names.slice(0, 8)) {
    const t = resolve(n)
    if (!t) {
      const sh = resolveShared(n)
      if (sh) {
        hasShared = true
        lines.push(`- 共享任务「${sh.task_name}」（分享人 ${sh.owner_name || '未知'}，${sh.online ? '在线' : '离线'}，${sh.task_available ? '可用' : '不可用'}）；详细内容用 @@ASK{"task":"shared:${sh.share_id}","q":"..."}@@ 询问，可能需要排队。`)
        continue
      }
      lines.push(`- 「${n}」：未找到该任务`)
      continue
    }
    const tm = parseMeta(t.meta)
    const kinfo = Array.isArray(tm.keyinfoNames) ? tm.keyinfoNames.slice(0, 8) : []
    const b = String(t.brief || '').replace(/\s+/g, ' ').trim()
    let s = `- 任务「${t.name}」（类型 ${t.type || 'work'}）`
    if (b) s += '：' + b.slice(0, 400)
    if (kinfo.length) s += `（掌握：${kinfo.join('、')}）`
    let summ = ''
    try {
      const ss = S.listSessions(t.id).filter((x) => x.kind !== 'ask')
      const m0 = ss[0]
      if (m0 && m0.summary) summ = String(m0.summary).replace(/\s+/g, ' ').trim().slice(0, 500)
    } catch {}
    if (summ) s += `\n  最近进展：${summ}`
    lines.push(s)
  }
  let out = '【用户引用的其他任务（只读参考）】\n' + lines.join('\n')
  if (canAsk) out += hasShared
    ? '\n共享任务需要细节时用 @@ASK{"task":"shared:<id>","q":"..."}@@ 询问；可能需要排队，系统会把排队/等待状态显示在执行步骤里。'
    : '\n如需这些任务中未包含的具体细节，请输出 @@ASK 协议询问对应任务，不要编造。'
  return out
}

function resolveAskTarget(S, spec) {
  const q = String(spec || '').trim()
  if (!q) return null
  const list = S.listTasks().filter((t) => (t.scope || 'long') !== 'board' && !notes.isNotesVaultTask(t))
  return list.find((x) => x.id === q)
    || list.find((x) => String(x.name) === q)
    || list.find((x) => String(x.name || '').toLowerCase() === q.toLowerCase())
    || list.find((x) => String(x.name || '').includes(q))
    || null
}

// 每个被询问任务常驻一个隐藏会话，持续积累问答上下文
function ensureAskSession(S, target) {
  S.ensureSession(target.id) // 先确保主会话存在，避免隐藏会话被当成主会话
  const list = S.listSessions(target.id).filter((s) => s.kind === 'ask')
  if (list.length) return list[0]
  return S.createSession({ taskId: target.id, kind: 'ask', title: '跨任务询问', agentId: target.agent_id || '', modelId: target.model_id || '' })
}

function askReadOnlyPrompt(fromName, question) {
  return `【跨任务只读询问 · 来自任务「${fromName}」】\n请只依据你已掌握的信息简洁作答，不要修改任何文件、不要执行有副作用的操作，也不要再使用 @@ASK 协议。\n\n问题：\n${question}`
}

function formatAskAnswers(answers) {
  const blocks = (answers || []).map((a) => {
    const head = `问题：${a.q || ''}`
    return a.ok === false ? `${head}\n（无法获取：${a.error || '无结果'}）` : `${head}\n回答：${a.answer || '（对方无内容）'}`
  })
  return `【跨任务询问结果】\n${blocks.join('\n\n')}\n\n请基于以上信息继续完成原任务；如仍缺少其他任务的信息，可继续输出 @@ASK 协议。`
}

// ── llmwiki 检索（@@WIKI 协议）──
// 任务在需要笔记知识时输出 @@WIKI{"q":"..."}@@，主进程对笔记做只读检索并把相关片段补回，继续作答。
const WIKI_MARKER_RE = /@@WIKI\s*(\{[\s\S]*?)@@/g
function parseWikiMarkers(text) {
  const out = []
  const s = String(text || '')
  WIKI_MARKER_RE.lastIndex = 0
  let m
  while ((m = WIKI_MARKER_RE.exec(s)) !== null) {
    const o = parseMarkerJson(m[1]); if (o && o.q != null) out.push({ q: String(o.q).trim() })
  }
  return out
}
function stripWikiMarkers(text) { return String(text || '').replace(/@@WIKI[\s\S]*?@@/g, '') }
function stripProtoMarkers(text) { return stripNoteSuggestMarkers(stripNoteMarkers(stripWikiMarkers(stripAskMarkers(text)))) }
function formatWikiResults(results) {
  const blocks = (results || []).filter((r) => r && Array.isArray(r.results) && r.results.length).map((r) => {
    const list = r.results.map((n) => `--- 《${n.name}》 ---\n${n.excerpt}`).join('\n\n')
    return `问题：${r.q}\n相关笔记：\n${list}`
  })
  if (!blocks.length) return ''
  return `【llmwiki 检索结果 · 来自笔记】\n${blocks.join('\n\n')}\n\n请基于以上笔记内容作答；如需其它主题，可继续输出 @@WIKI 协议。`
}

// ── 写笔记（@@NOTE 协议）──
// 任务不能直接写笔记目录（沙箱之外）：输出 @@NOTE，由主进程落盘到笔记库并记录到其隐藏会话。
const NOTE_MARKER_RE = /@@NOTE\s*(\{[\s\S]*?)@@/g
function parseNoteMarkers(text) {
  const out = []
  const s = String(text || '')
  NOTE_MARKER_RE.lastIndex = 0
  let m
  while ((m = NOTE_MARKER_RE.exec(s)) !== null) {
    const o = parseMarkerJson(m[1])
    if (o && o.title != null) {
      out.push({ op: String(o.op || 'create'), title: String(o.title), content: String(o.content == null ? '' : o.content) })
    }
  }
  return out
}
function stripNoteMarkers(text) { return String(text || '').replace(/@@NOTE[\s\S]*?@@/g, '') }
const NOTE_OP_LABEL = { create: '新建', append: '追加', overwrite: '覆盖' }
function formatNoteResults(results) {
  const list = (results || []).filter((r) => r && r.ok !== false && r.name)
  if (!list.length) return ''
  return `【笔记操作结果】\n${list.map((r) => `已${NOTE_OP_LABEL[r.action] || '更新'}笔记《${r.name}》`).join('\n')}\n\n已写入知识库笔记，请继续完成原任务。`
}

// ── 建议写笔记（@@NOTESUGGEST 协议）──
// 其他任务无权决定如何改笔记：只能把内容「建议」给笔记智能体（笔记库的隐藏会话），
// 由笔记智能体自行判断是否/如何更新（新建/追加/覆盖/不记录）。
const NOTE_SUGGEST_RE = /@@NOTESUGGEST\s*(\{[\s\S]*?)@@/g
function parseNoteSuggestMarkers(text) {
  const out = []
  const s = String(text || '')
  NOTE_SUGGEST_RE.lastIndex = 0
  let m
  while ((m = NOTE_SUGGEST_RE.exec(s)) !== null) {
    const o = parseMarkerJson(m[1])
    if (o && (o.title != null || o.content != null)) {
      out.push({ title: String(o.title || ''), content: String(o.content == null ? '' : o.content) })
    }
  }
  return out
}
function stripNoteSuggestMarkers(text) { return String(text || '').replace(/@@NOTESUGGEST[\s\S]*?@@/g, '') }
function formatNoteSuggestResults(results) {
  const list = (results || []).filter(Boolean)
  if (!list.length) return ''
  const lines = list.map((r) => r.ok === false
    ? `建议笔记《${r.title || '?'}》未处理：${r.error || '未知原因'}`
    : `建议笔记《${r.title || '?'}》：笔记智能体已评估${r.answer ? '并处理——' + String(r.answer).slice(0, 300) : ''}`)
  return `【笔记建议结果】（笔记智能体已自行决定是否/如何更新笔记）\n${lines.join('\n')}\n\n如需补充或修正，可再次建议。`
}

// 把「建议」交给笔记智能体：在笔记库隐藏会话里真实跑一轮 AI，由它决定并落盘
async function suggestNote({ fromTaskId, title, content, depth = 1 }) {
  const S = getStore()
  let vault
  try { vault = notes.ensureVault() } catch { vault = null }
  if (!vault || !vault.taskId) return { ok: false, title, error: '笔记库不可用' }
  if (vault.taskId === fromTaskId) return { ok: false, title, error: '笔记库不通过建议写入' }
  const from = fromTaskId ? S.getTask(fromTaskId) : null
  const fromName = from ? from.name : '其他任务'
  let sess
  try { sess = notes.noteOpsSession(S, vault.taskId) } catch { sess = null }
  if (!sess) return { ok: false, title, error: '笔记操作会话不可用' }
  const suggestion = `【笔记建议 · 来自任务「${fromName}」】\n邻近任务建议把以下内容沉淀为知识笔记（标题建议：${title || '未命名'}）。\n请自行判断是否值得加入笔记库，以及应新建、追加到同名笔记、整篇覆盖，还是不必记录；若需要，用 @@NOTE 协议落盘。\n\n内容：\n${content || ''}`
  const answer = await new Promise((resolve) => {
    let settled = false
    const done = (v) => { if (!settled) { settled = true; resolve(String(v || '')) } }
    try {
      send({ taskId: vault.taskId, sessionId: sess.id, text: suggestion, depth, onFinish: (r) => done(r && r.result) })
        .then((x) => { if (!x || !x.runId) done('') })
        .catch(() => done(''))
    } catch { done('') }
  })
  if (!answer.trim()) return { ok: false, title, error: '笔记智能体未响应（可能未配置模型）' }
  return { ok: true, title, answer }
}

async function askTask({ fromTaskId, targetTaskId, targetName, question, depth = 1, sharedTasks, onProgress }) {
  const S = getStore()
  const from = fromTaskId ? S.getTask(fromTaskId) : null
  const fromName = from ? from.name : '其他任务'
  let sharedList = Array.isArray(sharedTasks) ? sharedTasks : null
  if (!sharedList) {
    try { sharedList = await require('./shareRelay').sharedTasks() } catch { sharedList = [] }
  }
  const spec = String(targetName || '').trim()
  const findShared = () => {
    if (spec.startsWith('shared:')) {
      const id = spec.slice(7)
      return sharedList.find((x) => String(x.share_id) === id)
        || { share_id: id, task_name: id, online: false, task_available: false, owner_name: '' }
    }
    return sharedList.find((x) => x.task_name === spec)
      || sharedList.find((x) => String(x.task_name || '').toLowerCase() === spec.toLowerCase())
      || sharedList.find((x) => String(x.task_name || '').includes(spec))
      || null
  }
  const sharedHit = findShared()
  const target = targetTaskId ? S.getTask(targetTaskId) : resolveAskTarget(S, targetName)
  if (!target && sharedHit) {
    let rr = null
    try {
      rr = await require('./shareRelay').askShared(sharedHit.share_id, question, onProgress)
    } catch (e) {
      rr = { ok: false, error: (e && e.message) || String(e), code: 'share_error' }
    }
    return rr && rr.ok
      ? { ok: true, task: sharedHit.task_name || spec, q: question, answer: rr.answer, shared: true }
      : { ok: false, task: sharedHit.task_name || spec, q: question, error: (rr && rr.error) || '共享任务未返回结果', code: (rr && rr.code) || '' }
  }
  if (sharedHit && !target) {
    // 理论上不会到这里；保留兜底
    return { ok: false, unresolved: true, task: spec, q: question, error: '共享任务未找到' }
  }
  if (!target) return { ok: false, unresolved: true, task: targetName || targetTaskId || '', q: question, error: '未找到该任务' }
  if ((target.scope || 'long') === 'board') return { ok: false, unresolved: true, task: target.name, q: question, error: '看板任务不能被询问' }
  if (notes.isNotesVaultTask(target)) return { ok: false, unresolved: true, task: target.name, q: question, error: '笔记库不能被询问' }
  const ask = ensureAskSession(S, target)
  const answer = await new Promise((resolve) => {
    let settled = false
    const done = (v) => { if (!settled) { settled = true; resolve(String(v || '')) } }
    try {
      send({ taskId: target.id, sessionId: ask.id, text: askReadOnlyPrompt(fromName, question), depth, onFinish: (r) => done(r && r.result) })
        .then((x) => { if (!x || !x.runId) done('') })
        .catch(() => done(''))
    } catch { done('') }
  })
  return { ok: true, task: target.name, q: question, answer }
}

// 远端共享问询：每个 task 固定一个 kind='share' 会话，保留多轮上下文；
// 用任务自己的执行体/模型处理，能读取工作区文件，但提示词强制只读。
const shareAskLocks = new Map()
function withShareLock(taskId, fn) {
  const prev = shareAskLocks.get(taskId) || Promise.resolve()
  const run = prev.catch(() => {}).then(fn)
  shareAskLocks.set(taskId, run.catch(() => {}))
  return run
}

function ensureShareSession(S, task, requesterId, requesterName) {
  S.ensureSession(task.id)
  const rid = String(requesterId || '').trim()
  const list = S.listSessions(task.id).filter((s) => s.kind === 'share')
  if (rid) {
    const hit = list.find((s) => String(parseMeta(s.meta).shareRequesterId || '') === rid)
    if (hit) return hit
  } else if (list.length) {
    return list[0]
  }
  const label = String(requesterName || rid || '远端访问者').replace(/\s+/g, ' ').trim().slice(0, 40)
  return S.createSession({
    taskId: task.id, kind: 'share', title: '共享问询 · ' + label,
    agentId: task.agent_id || '', modelId: task.model_id || '',
    meta: { shareRequesterId: rid, shareRequesterName: label }
  })
}

function shareAskPrompt(question, fromLabel) {
  return `【远端共享问询】\n有通过共享链接访问的用户（${fromLabel || '远端访问者'}）向本任务提问：\n${question}\n\n`
    + '请基于本任务的工作区文件、任务简介/记忆、关键信息和已有上下文直接回答。\n'
    + '不要介绍你自己的定位、能力或工作方式；只回答用户问的具体内容。\n'
    + '只读：不要修改/创建/删除文件，不要执行有副作用的命令，不要发送消息或提交任何东西。\n'
    + '信息不足时直接说明缺少什么，不要编造。'
}

async function askSharedTask({ taskId, question, fromLabel, requesterId, requesterName }) {
  const S = getStore()
  const target = S.getTask(taskId)
  if (!target) return { ok: false, error: '任务不存在' }
  if ((target.scope || 'long') === 'board') return { ok: false, error: '该任务不支持远程问答' }
  const lockKey = taskId + ':' + (requesterId || 'anonymous')
  return withShareLock(lockKey, async () => {
    const session = ensureShareSession(S, target, requesterId, requesterName)
    const answer = await new Promise((resolve) => {
      let settled = false
      const done = (v) => { if (!settled) { settled = true; resolve(String(v || '')) } }
      try {
        send({
          taskId: target.id, sessionId: session.id,
          text: shareAskPrompt(question, fromLabel),
          onFinish: ({ status }) => {
            if (status !== 'done') return done('')
            try {
              const msgs = S.listMessages(target.id, session.id) || []
              const last = [...msgs].reverse().find((m) => m.role === 'assistant' && String(m.content || '').trim() && m.kind !== 'aux')
              done(last ? last.content : '')
            } catch { done('') }
          }
        }).then((x) => { if (!x || !x.runId) done('') }).catch(() => done(''))
      } catch { done('') }
    })
    return { ok: true, answer: answer.trim() || '（共享任务无内容）' }
  })
}

// 注入被分享任务的工作区顶层文件树（仅名称），让远端模型有基本上下文
async function remoteFileTree(task) {
  if (!task || !task.path) return ''
  try {
    const list = await listTaskDir(task.path)
    if (!list.length) return ''
    const lines = list.slice(0, 80).map((x) => (x.dir ? '[目录] ' : '') + x.name)
    return '【工作区文件（顶层，仅名称）】\n' + lines.join('\n')
  } catch { return '' }
}

async function askRemote(taskId, question, fromLabel) {
  const S = getStore()
  const target = S.getTask(taskId)
  if (!target) return { ok: false, error: '任务不存在' }
  if ((target.scope || 'long') === 'board') return { ok: false, error: '该任务不支持远程问答' }
  // 只读隔离：外部输入绝不驱动 CLI/工具，只用一次普通模型补全作答（无 shell、无文件写入）
  const model = pickDefaultModel(S)
  const key = model ? keyOf(S, model) : ''
  if (!model || !key) return { ok: false, error: '被分享任务未配置可用模型' }
  const tree = await remoteFileTree(target)
  const text = `【远程只读询问 · 来自任务「${fromLabel || '外部任务'}】\n`
    + `问题：\n${question}` + (tree ? `\n\n${tree}` : '')
  const sys = '你是 zzwork 工作助手，正在以只读方式回答外部提问。只依据任务已知信息与下方工作区内容简洁作答；不要修改任何文件、不要执行任何操作，只输出纯文字回答。'
  let answer = ''
  try {
    await chatStream(modelLike(S, model), key, [{ role: 'user', content: text }], sys, (d) => { answer += d })
  } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
  return { ok: true, answer: answer.trim() || '（远端无内容）' }
}

// 判断一条 CLI 输出是否为「会话上下文超出模型网关上限」的错误（如内部 MaaS 网关拒绝超大请求体）。
// 命中后 runCli 会自动压缩上下文并重试一次。
function isContextOverflow(agent, content) {
  const t = String(content || '')
  if (!t) return false
  if (/context_length_exceeded|maximum context length|this model'?s maximum context|prompt is too long/i.test(t)) return true
  if (!/API Error:\s*400/i.test(t)) return false
  return /(internal MaaS component|invalid_request|请求不合法|request body|request format|maximum context|context length|too many tokens|token limit)/i.test(t)
}

// 判断一次 CLI 失败是否为「本地记着的执行体会话已不存在」。
// 典型场景：换了环境（本机/WSL/SSH）、CLI 会话缓存被清理、会话文件被删——仍带着旧 sid 去 --resume，
// CLI 直接以非零码退出（如 claude：No conversation found with session ID）。命中后应丢弃 sid、重建会话重试一次。
function isResumeMissing(content) {
  const t = String(content || '')
  if (!t) return false
  return /No conversation found with session ID/i.test(t)
    || /(?:session|conversation)[^\n]{0,60}(?:not found|does not exist|no longer exists|不存在)/i.test(t)
}

// CLI 把模型/鉴权错误当普通输出（退出码仍为 0）时，转成明确的错误提示
const CLI_FAIL_RE = /Error:\s*(This model is not available in your country|身份验证失败)|Not logged in|Please run \/login/i
const CLI_OVERFLOW_RE = /API Error:\s*400[\s\S]*?(internal MaaS component|invalid_request|请求不合法|request body|request format)/i
function cliFailureHint(agent, content, model) {
  if (!content) return ''
  // 自动压缩后仍被网关以 400 拒绝：给出明确指引，避免把错误串当正常回复
  if (CLI_OVERFLOW_RE.test(content)) {
    return `${agent.name} 的请求被模型网关拒绝：会话上下文可能仍超出上限。已尝试自动压缩上下文；若仍失败，请新建会话后再试。`
  }
  if (!CLI_FAIL_RE.test(content)) return ''
  const m = model ? `模型「${model}」` : '默认模型'
  if (/Not logged in|Please run \/login/i.test(content)) {
    return `${agent.name} 未获得登录态：请确认「模型」页选中的 provider 网关支持 Anthropic 协议（POST /v1/messages），或先在该环境登录执行体。`
  }
  if (/身份验证失败/.test(content)) {
    return `${agent.name} 的${m}认证失败：请在该环境重新登录执行体（如 opencode auth login）或更换模型。`
  }
  return `${agent.name} 的${m}在当前地区不可用：请在「环境」页为 ${agent.name} 选择其他模型。`
}

// 中止回合的「续接便笺」：把已执行的操作与已改动文件压缩成一段文本，
// 仅供下一轮（尤其续接 CLI 会话、构建历史会跳过被中止回合时）注入提示词，
// 让停止后再发请求时知道上一轮做过什么、改过哪些文件，避免一无所知或重复已完成部分。
// 注意：这段文本不写进可见的对话消息，只存 session meta 的 abortNote。
function abortResumeNote(steps, files) {
  const ops = (steps || [])
    .filter((s) => s && s.name && s.name !== '步骤' && !/^(询问任务|检索笔记|记录笔记|建议笔记)/.test(s.name))
    .slice(-24)
    .map((s) => '- ' + s.name + (s.detail ? '：' + s.detail : ''))
  const fl = (files || []).slice(0, 80).map((f) => '- ' + (f.status || 'modified') + '：' + f.path)
  if (!ops.length && !fl.length) return ''
  const parts = ['【本回合在执行中途被中止，以下是中止前已执行的操作与已改动文件；请据此继续，不要重复已完成的部分】']
  if (ops.length) parts.push('已执行的操作：\n' + ops.join('\n'))
  if (fl.length) parts.push('已改动文件（相对任务目录）：\n' + fl.join('\n'))
  return parts.join('\n')
}

// 记录一次被中止的 CLI 回合：落盘半截内容 + 续接便笺 + 改动文件卡片。
// userAborted=true 表示用户手动停止（区别于看门狗/报错），此时才生成续接便笺供下一轮感知。
async function recordAbortedTurn({ S, task, session, runId, env, turnStartP, steps, partial, agentMeta, think, turnLog, post2, userAborted }) {
  let files = []
  // 仅在用户手动停止时统计改动文件（续接便笺 + 卡片）；看门狗/报错保持原有的「只留半截文本」行为
  if (userAborted) {
    try {
      const start = turnStartP ? await turnStartP : null
      const d = start ? await changes.turnDiff(task, env, start) : null
      if (d && Array.isArray(d.files)) files = d.files
    } catch {}
  }
  const note = userAborted ? abortResumeNote(steps, files) : ''
  const marker = userAborted ? '（本条回复在生成过程中被用户中止）' : '（本条回复在生成过程中被中断）'
  // 可见消息只保留半截回复 + 简短中止标记；命令/文件清单（note）仅供下一轮续接注入，
  // 不再拼进对话气泡——否则停止后聊天里会刷出一大段已执行命令，观感很乱。
  const content = (partial ? partial + '\n\n' : '') + marker
  if (partial || userAborted) {
    try {
      const fin = turnLog.finish()
      const fullMeta = { ...agentMeta, thinking: think, status: 'error', parts: fin.parts, durationMs: fin.durationMs }
      const cacheMeta = sessionFiles.slimMeta(fullMeta)
      S.addMessage(task.id, 'assistant', content, { sessionId: session.id, kind: 'text', runId, meta: cacheMeta, fileMeta: fullMeta })
      appendChatFile(task, 'assistant', partial || '（已中止）', { ...agentMeta, sessionTitle: session.title, aborted: true })
    } catch {}
  }
  // 供下一轮续接时注入（runCli 会在构建提示词时消费并清空）
  if (note) { try { sessionMetaUpdate(S, session.id, { abortNote: note }) } catch {} }
  // 改动文件卡片（可见，便于中止后确认这一轮改了什么）
  if (files.length) {
    try {
      const summary = `本次修改 ${files.length} 个文件`
      const mid = S.addMessage(task.id, 'assistant', summary, { sessionId: session.id, kind: 'diff', runId, meta: { files } })
      post2({ type: 'diff', messageId: mid, summary, files })
    } catch {}
  }
  return { note, files }
}

async function runCli({ runId, task, session, agent, changes: ch, prompt, env, turnStartP, attachments, depth = 0, retriedOverflow = false, retriedResume = false }) {
  const S = getStore()
  const stream = makeStream({ taskId: task.id, sessionId: session.id, runId })
  const post2 = stream.emit
  const meta = { ...parseMeta(task.meta), ...parseMeta(session.meta) }
  const isShareSession = session.kind === 'share'
  const canAsk = !isShareSession && depth < ASK_MAX_DEPTH && (task.scope || 'long') !== 'board'
  const isVault = notes.isNotesVaultTask(task)
  const canWiki = isVault || depth < ASK_MAX_DEPTH
  const canNote = isVault
  const canSuggest = !isVault && !isShareSession && depth < ASK_MAX_DEPTH
  let selection = { skills: [], mcps: [] }
  try {
    const tenv = env || resolveTaskEnv(S, task)
    const exS = S.taskExcludedSkills(task.id)
    const exM = S.taskExcludedMcp(task.id)
    // 本机 skills 入库在 global 名下，远端 skills 按环境 id 入库
    const skillEnv = tenv.kind === 'local' ? GLOBAL_ENV : tenv.id
    selection.skills = S.listSkills(skillEnv).filter((s) => !exS.includes(s.id))
    const mcpList = [...S.listMcp(GLOBAL_ENV), ...(tenv.id !== GLOBAL_ENV && tenv.kind !== 'local' ? S.listMcp(tenv.id) : [])]
    selection.mcps = mcpList.filter((m) => !exM.includes(m.id))
  } catch {}

  const extraParts = []
  if (task.brief) extraParts.push('【任务简介】\n' + task.brief.slice(0, 2000))
  // 看板任务：无人实时坐等，禁止交互式提问；待确认的问题作为结论输出，回合结束后卡片转待审核
  if ((task.scope || 'long') === 'board') {
    extraParts.push('【看板任务约束】这是看板自动执行的任务，没有用户实时坐等回答，不要使用任何交互式提问工具。若遇到必须由用户确认/决策的问题，直接把问题本身与你的建议结论写清楚作为回复输出，然后结束本轮；系统会把卡片转「待审核」，由用户在卡片上处理。')
  }
  // 新手指引安装：用户期望「自动装好」，不允许逐项询问/等待选择。
  // 分支时按稳妥默认继续，必须人工完成的步骤在结论里列清单。
  if ((task.scope || 'long') === 'onboard') {
    extraParts.push('【新手指引安装约束】这是新手指引的自动安装流程，用户已开启自动放行，不希望被逐项询问。不要使用任何交互式提问/确认工具，也不要等待用户选择；遇到分支时按最稳妥、可回退的默认方案继续（如优先免 sudo、优先官方预编译包、无法判断时跳过非必需步骤）。确实必须由用户手动完成的步骤（如网页授权/PAT），写进最终回复的「需要你完成」清单后结束本轮。')
  }
  // AI 总管：只做跨任务分发与汇总，通过本机编排接口操作
  if ((task.scope || '') === 'orchestrator') {
    try { extraParts.push(require('./orchestrator').prompt()) } catch {}
  }
  if (isShareSession) {
    extraParts.push('【共享问询会话】这是远端共享访问者的固定问询会话。只读回答；不要修改文件、执行写操作或发送消息；不要泛泛介绍自己，直接基于任务内容回答。')
  }
  // 本机 claude-code 可用内置浏览器（zzwork-browser MCP）：给模型明确的使用规范
  if (agent.id === 'claude-code' && env && env.kind === 'local') {
    try {
      if (require('./browser').mcpConfig(task)) {
        extraParts.push([
          '【内置浏览器】浏览器是最后手段：优先用 API/Skill/CLI/WebFetch/文件工具；飞书文档、多维表格、任务等有对应 Skill 的，优先用 Skill，不要用浏览器。只有需要登录、点击、填表、编辑网页且其它方式不可行时才使用。',
          '浏览器未开启时，系统会自动弹窗询问用户是否允许使用浏览器；用户同意后自动打开，不需要让用户手动打开。用户拒绝时改用其它方式，不要假装已经打开。',
          '工作方式：先 browser_open 打开网址；需要操作时先 browser_snapshot 读取页面，使用返回的元素 ref 执行 browser_click / browser_type；页面变化后重新 snapshot；需要确认布局或结果时 browser_screenshot。',
          '浏览器支持多标签页：browser_tabs 列出、browser_new_tab 新建、browser_switch_tab 切换、browser_close_tab 关闭；browser_open 传 newTab=true 可保留当前页。',
          '登录/扫码/验证码：不要猜测或编造账号密码。遇到登录页先 browser_focus 把窗口带给用户，请用户手动登录，再用 browser_wait 等待并重新 snapshot。',
          '安全：提交表单、发布文档、发送消息、删除数据等有外部副作用的动作，先向用户说明将要做什么并确认；只执行用户要求范围内的操作。'
        ].join('\n'))
      }
    } catch {}
  }
  const mem = await readMemory(task)
  if (mem) extraParts.push('【任务记忆】\n' + mem.slice(0, 2000))
  if (session.summary) extraParts.push('【会话摘要】\n' + session.summary)
  const sessionPrompt = S.getSetting('session:prompt:' + task.id, '')
  if (sessionPrompt) extraParts.push('【本次会话提示词】\n' + sessionPrompt)
  const keyinfo = await readKeyInfo(task)
  if (keyinfo) extraParts.push('【关键信息】\n' + keyinfo.slice(0, 2000))
  try { if (parseMeta(session && session.meta).remote !== true) { const nb = notesBlock(task); if (nb) extraParts.push(nb) } } catch {}
  // 执行体有文件工具：让它把重要信息沉淀到 keyinfo.md，任务信息页可直接查看
  const nativeBase = (env && env.unixPath) || resolveTaskEnv(S, task).unixPath || task.path
  extraParts.push(`【关键信息记录】当用户提供或你确认了账号、密码、密钥、API Key、关键人名等重要信息时，用文件工具把要点追加到 ${taskJoin(String(nativeBase).replace(/[\\/]+$/, ''), '.zzwork', 'keyinfo.md')}，每行一条，不要编造。`)
  extraParts.push(`【产出物位置】需要给用户查看或打开的文件（报告、截图、导出的数据等）直接放在会话目录 ${String(nativeBase).replace(/[\\/]+$/, '')} 下，用清晰的文件名；.zzwork 目录只放内部状态，不要把交付物放进去。`)
  const systemExtra = extraParts.join('\n\n')
  // 易变内容（看板/跨任务清单）走用户消息尾部，claude-code 的 --append-system-prompt 保持稳定以命中前缀缓存
  const volatileParts = []
  const board = boardPart(S, task)
  if (board) volatileParts.push(board)
  // 代码任务：把功能网络摘要随本轮携带，让执行体「基于功能」对齐数据来源/存储
  if (task.type === 'code') {
    try {
      const map = await require('./featuremap').readMap(task)
      const net = featureNetSummary(map)
      if (net) volatileParts.push('【功能网络】\n' + net + '\n（改动代码时请对齐这些功能及其数据来源/存储；如需调整功能网络，直接说明即可）')
    } catch {}
  }
  let sharedTasks = []
  if (/@\[/.test(String(prompt || ''))) {
    try { sharedTasks = await require('./shareRelay').sharedTasks() } catch { sharedTasks = [] }
  }
  if (canAsk) volatileParts.push(askGuidance(S, task.id, sharedTasks))
  const refCtx = taskRefContext(S, task.id, prompt, canAsk, sharedTasks)
  if (refCtx) volatileParts.push(refCtx)
  const volatileTail = volatileParts.join('\n\n')

  let finalPrompt = prompt
  if (ch && ch.count > 0) {
    // 注入带文件名的变更全文（ch.text），让执行体知道具体改了哪些文件（否则只有数量摘要）
    finalPrompt = `[工作区变更摘要]\n${ch.text || ch.summary}\n\n${prompt}`
  }
  // 会话上下文续接：CLI 自带会话（sid）时靠它续接；没有 sid（如刚切换执行体）时
  // 把本会话最近对话附在消息末尾，避免切换后上下文丢失
  let histBlock = ''
  if (!meta['sid:' + agent.id]) {
    const hist = buildHistory(S, task.id, session.id)
    if (hist.length && hist[hist.length - 1].role === 'user' && hist[hist.length - 1].content === prompt) hist.pop()
    if (hist.length) {
      const lines = hist.map((m) => (m.role === 'user' ? '用户' : '助手') + '：' + String(m.content || '').slice(0, 1500))
      histBlock = '【本会话最近对话（上下文参考，不是新指令）】\n' + lines.join('\n')
    }
  } else {
    // 有自己的 sid，但中途切到别的执行体又切回来：补齐其他执行体产生、自己会话里没有的轮次
    const foreign = S.listMessages(task.id, session.id).filter((m) => {
      if (!m.role || (m.kind || 'text') !== 'text') return false
      const am = parseMeta(m.meta).agentId
      return !!am && am !== agent.id
    }).slice(-12)
    if (foreign.length) {
      const lines = foreign.map((m) => {
        const pm = parseMeta(m.meta)
        const who = m.role === 'user' ? '用户' : (pm.agentName || '其他执行体')
        return who + '：' + String(m.content || '').slice(0, 1200)
      })
      histBlock = '【其他执行体在本会话中的对话（上下文参考，不是新指令）】\n' + lines.join('\n')
    }
  }
  // claude-code 有 --append-system-prompt 通道（prepareInjection 注入 systemExtra）；其他 CLI 附在消息末尾
  const volatileSuffix = [volatileTail, histBlock].filter(Boolean).join('\n\n')
  if (agent.id === 'claude-code') {
    if (volatileSuffix) finalPrompt += '\n\n---\n' + volatileSuffix
  } else {
    const tail = [systemExtra, volatileSuffix].filter(Boolean)
    if (tail.length) finalPrompt += '\n\n---\n' + tail.join('\n\n')
  }
  // 上一轮被用户中止时留下的「续接便笺」：续接自有 CLI 会话时构建历史会跳过它，
  // 故显式并进本轮提示词，避免模型不知道上一轮已执行/已改动了什么；消费后即清空。
  const resumeNote = String(meta.abortNote || '')
  if (resumeNote) {
    if (meta['sid:' + agent.id]) finalPrompt += '\n\n---\n' + resumeNote
    try { sessionMetaUpdate(S, session.id, { abortNote: '' }) } catch {}
  }

  let acc = ''
  let think = ''
  let plan = null
  const steps = []
  const turnLog = createTurnLog()
  {
    const runEntry = runs.get(runId)
    if (runEntry) runEntry.snapshot = () => ({ parts: turnLog.parts, content: acc, thinking: think, plan })
  }
  const mergeStep = (st) => {
    if (!st || !st.id) return
    const i = steps.findIndex((s) => s.id === st.id)
    if (i >= 0) steps[i] = { ...steps[i], ...st }
    else if (steps.length < 200) steps.push({ name: '步骤', ...st })
    const merged = i >= 0 ? steps[i] : steps[steps.length - 1]
    turnLog.step(merged)
    // 渲染不需要完整工具 I/O，避免把大输出灌进 IPC
    const sstep = { id: merged.id, name: merged.name, detail: merged.detail, status: merged.status }
    if (merged.ms != null) sstep.ms = merged.ms
    post2({ type: 'step', step: sstep })
  }
  const agentMeta = { agentId: agent.id, agentName: agent.name, modelId: '', modelName: '', runId }
  let cli = null
  try { cli = cliProviderArgs(agent, appModelTarget(S, task, session)) } catch {}
  agentMeta.modelName = (cli && cli.model) || ''
  let cliEnvVars = cli && cli.envVars
  if ((task.scope || '') === 'orchestrator') {
    try { cliEnvVars = { ...(cliEnvVars || {}), ...require('./orchestrator').agentEnv(task) } } catch {}
  }
  // 执行体回传的真实 token 用量（如 Claude Code 的 result 帧），跨 @@ASK 多轮累加
  let cliUsage = null

  // 单轮 runAgent 用 Promise 包住 onDone/onError，便于 @@ASK 多轮接续（同一次 run）
  const runRound = (promptText, useAtts) => new Promise((resolve, reject) => {
    const filter = makeAskFilter()
    let roundText = ''
    let settled = false
    // 本轮进行中：运行中插入在本轮 runner 挂载之前到达时先缓冲（pendingInject 不清空，跨轮次保留到挂载时冲刷）
    const roundEntry = runs.get(runId)
    if (roundEntry) roundEntry.roundActive = true
    const settle = () => { const e = runs.get(runId); if (e) { e.inject = null; e.roundActive = false } }
    const okv = (v) => { if (!settled) { settled = true; settle(); resolve(v) } }
    const fail = (e) => { if (!settled) { settled = true; settle(); reject(e instanceof Error ? e : new Error(String(e))) } }
    runAgent({
      task, agent, env, prompt: promptText, meta, selection, systemExtra,
      attachments: useAtts ? (attachments || []) : [],
      model: cli && cli.model, envVars: cliEnvVars, extraArgs: cli && cli.extraArgs,
      onMeta: (k, v) => {
        meta[k] = v
        sessionMetaUpdate(S, session.id, { [k]: v })
      },
      onShell: (sh) => {
        const cur = shellUpsert(S, session.id, {
          ...sh, taskId: task.id, sessionId: session.id, runId
        })
        if (cur) post2({ type: 'shell', shell: cur })
      },
      onDelta: (s) => {
        roundText += s
        const safe = filter.push(s)
        if (safe) { acc += safe; turnLog.text(safe); stream.delta(safe) }
      },
      onThinking: (t) => { think += t; turnLog.think(t); stream.thinking(t) },
      onStep: mergeStep,
      onPlan: (items) => {
        plan = items
        post2({ type: 'plan', plan: items })
      },
      onDone: (result, usage) => {
        if (usage) {
          cliUsage = cliUsage || { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
          cliUsage.input_tokens += Number(usage.input_tokens) || 0
          cliUsage.output_tokens += Number(usage.output_tokens) || 0
          cliUsage.cache_read_input_tokens += Number(usage.cache_read_input_tokens) || 0
          cliUsage.cache_creation_input_tokens += Number(usage.cache_creation_input_tokens) || 0
        }
        const left = filter.flush()
        if (left) { acc += left; turnLog.text(left); stream.delta(left) }
        okv({ content: stripProtoMarkers((result && result.trim()) ? result : roundText), roundText })
      },
      onError: (err) => fail(err),
      onAsk: canAsk ? ({ requestId, input }) => {
        const e = runs.get(runId)
        if (e) { if (!e.asks) e.asks = new Map(); e.asks.set(requestId, input || {}) }
        post2({ type: 'ask', requestId, input })
        if (typeof onAskHook === 'function') {
          try { onAskHook({ requestId, input }) } catch {}
        }
      } : undefined
    }).then((runner) => {
      const entry = runs.get(runId)
      if (!entry) { try { runner.kill() } catch {}; return }
      entry.kill = () => { try { runner.kill() } catch {} }
      if (typeof runner.answer === 'function') entry.answer = (requestId, answers) => runner.answer(requestId, answers)
      // 本轮在 runner 挂载前就被用户停止（执行体已在 runAgent 中拉起）：立即杀掉，
      // 且不冲刷缓冲的插入帧，避免「点了停止却仍继续执行」
      if (entry.aborted) { try { runner.kill() } catch {}; return }
      // 运行中插入：把新消息写入仍在运行的执行体进程（有该能力时）
      if (typeof runner.inject === 'function') {
        entry.inject = (text, atts) => runner.inject(text, atts)
        entry.everMounted = true
        // 冲刷挂起中的插入（本轮 runner 挂载前到达的消息）
        if (entry.pendingInject && entry.pendingInject.length) {
          for (const it of entry.pendingInject) { try { runner.inject(it.text, it.atts) } catch {} }
          entry.pendingInject = []
        }
      }
    }).catch((e) => fail(e))
  })

  try {
    let nextPrompt = finalPrompt
    let content = ''
    for (let round = 0; ; round++) {
      // 回合间隙被用户停止：不再拉起新一轮执行体（否则点了停止又会自己跑起来）
      const gate = runs.get(runId)
      if (gate && gate.aborted) break
      const r = await runRound(nextPrompt, round === 0)
      content = acc.trim() ? acc : r.content
      const asks = canAsk ? parseAskMarkers(r.roundText) : []
      const wikis = canWiki ? parseWikiMarkers(r.roundText) : []
      const noteOps = canNote ? parseNoteMarkers(r.roundText) : []
      const suggests = canSuggest ? parseNoteSuggestMarkers(r.roundText) : []
      if ((!asks.length && !wikis.length && !noteOps.length && !suggests.length) || round >= ASK_MAX_ROUNDS) break
      const ans = []
      for (const a of asks) {
        const cur = runs.get(runId)
        if (cur && cur.aborted) break
        const stepId = 'ask-' + round + '-' + Math.random().toString(36).slice(2, 6)
        const sharedHit = a.task.startsWith('shared:')
          ? sharedTasks.find((x) => 'shared:' + x.share_id === a.task)
          : sharedTasks.find((x) => x.task_name === a.task)
        const stepName = sharedHit ? '询问共享任务：' + (sharedHit.task_name || a.task) : '询问任务：' + (a.task || '?')
        mergeStep({ id: stepId, name: stepName, detail: a.q, status: 'running' })
        const rr = await askTask({
          fromTaskId: task.id, targetName: a.task, question: a.q, depth: depth + 1, sharedTasks,
          onProgress: (p) => {
            if (!p) return
            let detail = a.q
            if (p.status === 'queued') detail = `排队第 ${p.queuePosition || 0} 位，预计 ${p.estimatedWaitSeconds || 0} 秒`
            else if (p.status === 'claimed' || p.status === 'running') detail = '分享者正在处理…'
            mergeStep({ id: stepId, name: stepName, detail, status: 'running' })
          }
        })
        mergeStep({ id: stepId, name: stepName, detail: a.q, status: rr.ok === false ? 'error' : 'done' })
        // 无法解析到真实任务（含协议示例占位符）时不追加、不续轮
        if (!rr.unresolved) ans.push({ q: a.q, ok: rr.ok, answer: rr.answer, error: rr.error })
      }
      const wikiResults = []
      for (const w of wikis) {
        const cur = runs.get(runId)
        if (cur && cur.aborted) break
        const stepId = 'wiki-' + round + '-' + Math.random().toString(36).slice(2, 6)
        const stepName = '检索笔记：' + (w.q || '')
        mergeStep({ id: stepId, name: stepName, status: 'running' })
        let res = { q: w.q, results: [] }
        try { res = await notes.wikiQuery(w.q) } catch {}
        const hits = (res.results || []).map((n) => n.name).join('、')
        const status = (res.results && res.results.length) ? 'done' : 'error'
        mergeStep({ id: stepId, name: stepName, detail: hits, status })
        wikiResults.push(res)
      }
      const noteResults = []
      for (const n of noteOps) {
        const cur = runs.get(runId)
        if (cur && cur.aborted) break
        const stepId = 'note-' + round + '-' + Math.random().toString(36).slice(2, 6)
        const stepName = '记录笔记：' + (n.title || '?')
        mergeStep({ id: stepId, name: stepName, status: 'running' })
        let rr = { ok: false }
        try { rr = notes.applyNoteOp({ ...n, fromName: task.name, fromTaskId: task.id }) } catch (e) { rr = { ok: false, error: e.message } }
        const status = rr.ok === false ? 'error' : 'done'
        const detail = rr.ok === false ? (rr.error || '') : (NOTE_OP_LABEL[rr.action] || '') + '《' + rr.name + '》'
        mergeStep({ id: stepId, name: stepName, detail, status })
        noteResults.push(rr)
      }
      const suggestResults = []
      for (const g of suggests) {
        const cur = runs.get(runId)
        if (cur && cur.aborted) break
        const stepId = 'nsug-' + round + '-' + Math.random().toString(36).slice(2, 6)
        const stepName = '建议笔记：' + (g.title || '?')
        mergeStep({ id: stepId, name: stepName, status: 'running' })
        let rr = { ok: false }
        try { rr = await suggestNote({ fromTaskId: task.id, title: g.title, content: g.content, depth: depth + 1 }) } catch (e) { rr = { ok: false, title: g.title, error: e.message } }
        const status = rr.ok === false ? 'error' : 'done'
        const detail = rr.ok === false ? (rr.error || '') : '笔记智能体已处理'
        mergeStep({ id: stepId, name: stepName, detail, status })
        suggestResults.push(rr)
      }
      const askText = ans.length ? formatAskAnswers(ans) : ''
      const wikiText = formatWikiResults(wikiResults)
      const noteText = formatNoteResults(noteResults)
      const suggestText = formatNoteSuggestResults(suggestResults)
      if (!askText && !wikiText && !noteText && !suggestText) break
      nextPrompt = [askText, wikiText, noteText, suggestText].filter(Boolean).join('\n\n')
    }
    // 在回合间隙（跑完一轮、正准备下一轮）被停止：按「已停止」收尾，且不丢弃已生成内容
    {
      const e0 = runs.get(runId)
      if (e0 && e0.aborted) {
        const partial = acc.trim()
        try {
          await recordAbortedTurn({ S, task, session, runId, env, turnStartP, steps, partial, agentMeta, think, turnLog, post2, userAborted: true })
        } catch {}
        post2({ type: 'done', content: partial || '(已停止)' })
        finishRun(runId, 'stopped', partial)
        return
      }
    }
    // 上下文超出模型网关上限（如内部 MaaS 网关拒绝超大请求体）：自动压缩上下文并重试本轮一次。
    // CLI 用 sid 续接自带会话，压缩 = 刷新会话摘要 + 丢弃 sid + 以「摘要＋最近对话」重建新会话。
    const turnText = acc.trim() ? acc : content
    const sidKey = 'sid:' + agent.id
    if (!retriedOverflow && meta[sidKey] && isContextOverflow(agent, turnText)) {
      try { stream.flush() } catch {}
      post2({ type: 'reset' })
      const aux = auxStart(task.id, session.id, '上下文压缩')
      let refreshed = session.summary || ''
      try {
        const sres = await summarizeSession(task.id, session.id)
        if (sres && sres.summary) refreshed = sres.summary
        aux.done('上下文超出模型网关上限，已自动压缩会话并重试本轮', refreshed)
      } catch (e) { aux.error(e && e.message) }
      try { sessionMetaUpdate(S, session.id, { [sidKey]: '' }) } catch {}
      const freshSession = S.getSession(session.id) || session
      return runCli({ runId, task, session: freshSession, agent, changes: ch, prompt, env, turnStartP, attachments, depth, retriedOverflow: true })
    }
    // 空回复兜底：模型/网关偶发对带图片的请求不返回任何文字（既非报错也非正常答复），
    // 界面会呈现一个空白助手气泡，看起来像「AI 没回复」。这里显式给出可读提示，避免困惑。
    const sentImages = (attachments || []).filter((a) => a && (/^image\//i.test(String(a.mime || '')) || /^data:image\//i.test(String(a.dataUrl || '')))).length
    if (!content.trim() && sentImages > 0) {
      content = `（模型未返回文字内容）本轮带图片但模型没有给出回复，可能是图片内容或模型网关异常。可重试一次；若仍无响应，试试更小的图片，或换用支持视觉的模型。`
    }
    const fin = turnLog.finish()
    const failHint = cliFailureHint(agent, content, cli && cli.model)
    if (failHint) {
      const fullMeta = { ...agentMeta, thinking: think, status: 'error', parts: fin.parts, durationMs: fin.durationMs, plan: plan || undefined }
      const cacheMeta = sessionFiles.slimMeta(fullMeta)
      S.addMessage(task.id, 'assistant', content, {
        sessionId: session.id, kind: 'text', runId, meta: cacheMeta, fileMeta: fullMeta
      })
      appendChatFile(task, 'assistant', content, { ...agentMeta, sessionTitle: session.title })
      post2({ type: 'done', error: failHint })
      finishRun(runId, 'error', content)
      return
    }
    // 优先用执行体回传的真实用量；拿不到时退回文本量估算
    const realIn = cliUsage
      ? (Number(cliUsage.input_tokens) || 0) + (Number(cliUsage.cache_read_input_tokens) || 0) + (Number(cliUsage.cache_creation_input_tokens) || 0)
      : 0
    const inputTok = realIn || estimateInputTokens(finalPrompt, [])
    const outputTok = (cliUsage && Number(cliUsage.output_tokens)) || approxTokens(content)
    const cachedTok = cliUsage ? (Number(cliUsage.cache_read_input_tokens) || 0) : 0
    const fullMeta = {
      ...agentMeta, thinking: think,
      steps: steps.length ? steps : undefined,
      parts: fin.parts, durationMs: fin.durationMs,
      plan: plan || undefined,
      inputTokens: inputTok, outputTokens: outputTok, cachedTokens: cachedTok
    }
    const cacheMeta = sessionFiles.slimMeta(fullMeta)
    const mid = S.addMessage(task.id, 'assistant', content, {
      sessionId: session.id, kind: 'text', runId, meta: cacheMeta, fileMeta: fullMeta
    })
    appendChatFile(task, 'assistant', content, { ...agentMeta, sessionTitle: session.title })
    await changes.saveBaseline(S, session.id, task, env, ch && ch.ck && ch.ck.kind)
    post2({
      type: 'done', content, messageId: mid, tokens: inputTok + outputTok,
      inputTokens: inputTok, outputTokens: outputTok, cachedTokens: cachedTok,
      durationMs: fin.durationMs, parts: cacheMeta.parts, plan: plan || undefined
    })
    finishRun(runId, 'done', content, { input: inputTok, output: outputTok, cached: cachedTok })
    scheduleAfterTurn(task.id, session.id)
    scheduleTurnDiff({ task, session, runId, env, turnStartP })
  } catch (e) {
    const reason = (e && e.message) || '本轮执行中断'
    // 存着的执行体会话在 CLI 侧已不存在（换环境/清理缓存/会话被删）：丢弃 sid，
    // 用「摘要 + 最近对话」重建会话并重试一次；否则同一错误会永久复现（如新手指引反复「未能确认安装」）。
    const sidKey = 'sid:' + agent.id
    if (!retriedResume && meta[sidKey] && isResumeMissing(reason)) {
      try { stream.flush() } catch {}
      post2({ type: 'reset' })
      try { sessionMetaUpdate(S, session.id, { [sidKey]: '' }) } catch {}
      const freshSession = S.getSession(session.id) || session
      return runCli({ runId, task, session: freshSession, agent, changes: ch, prompt, env, turnStartP, attachments, depth, retriedOverflow, retriedResume: true })
    }
    const partial = acc.trim()
    // 中断（看门狗自动中止 / 手动停止 / 报错）前已生成的内容不丢弃：
    // 落库并标注中断原因；手动停止时额外沉淀「已执行操作 + 已改动文件」，
    // 让下一轮续接时知道上一轮做过什么（而不是整轮凭空消失或一问三不知）。
    const userAborted = !!(runs.get(runId) && runs.get(runId).aborted)
    try {
      await recordAbortedTurn({ S, task, session, runId, env, turnStartP, steps, partial, agentMeta, think, turnLog, post2, userAborted })
    } catch {}
    post2({ type: 'done', error: reason })
    try { S.updateRun(runId, { error: reason, finished_at: new Date().toISOString() }) } catch {}
    finishRun(runId, 'error', partial)
  }
}

function stop(runId) {
  const entry = runs.get(runId)
  if (entry) {
    entry.aborted = true
    // 已中止：立即断开插入通道，且丢弃尚未冲刷的缓冲帧，避免停止后又被写入执行体、继续跑
    entry.inject = null
    entry.pendingInject = []
    try { entry.kill && entry.kill() } catch {}
    for (const child of entry.childRunIds) {
      try { stop(child) } catch {}
    }
    // 总管停止：级联停止它通过编排接口下发的所有子任务
    try {
      const S = getStore()
      const t = S.getTask(entry.taskId)
      if (t && t.scope === 'orchestrator') require('./orchestrator').stopChildren(t.id)
    } catch {}
    // 本回合启动的后台 shell 随回合停止，清掉记录，避免残留「后台 Shell 运行中」
    try {
      const S = getStore()
      const m = shellMap(S, entry.sessionId)
      let changed = false
      for (const sh of [...m.values()]) {
        if (sh && sh.runId === runId) {
          m.delete(sh.id)
          changed = true
          post({ taskId: entry.taskId, sessionId: entry.sessionId, runId, type: 'shell', shell: { id: sh.id, removed: true } })
        }
      }
      if (changed) shellPersist(S, entry.sessionId, m)
    } catch {}
    try { getStore().updateRun(runId, { status: 'stopped', finished_at: new Date().toISOString() }) } catch {}
  }
  return true
}

// ---------- 摘要 / 任务简介 ----------

function heuristicSummary(prev, msgs) {
  const bits = []
  for (const m of msgs.slice(-8)) {
    const text = String(m.content || '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    bits.push(`${m.role === 'user' ? '需求' : '结论'}：${text.slice(0, 180)}`)
  }
  const joined = [prev || '', ...bits].filter(Boolean).join('\n')
  return joined.length > 900 ? joined.slice(joined.length - 900) : joined
}

async function summarizeSession(taskId, sessionId) {
  const S = getStore()
  const task = S.getTask(taskId)
  const session = S.getSession(sessionId)
  if (!task || !session) return { ok: false, error: '会话不存在' }
  const all = S.listMessages(taskId, sessionId).filter((m) => m.role && (m.kind || 'text') === 'text')
  const meta = parseMeta(session.meta)
  let slice = all
  if (meta.summaryMsgId) {
    const i = all.findIndex((m) => m.id === meta.summaryMsgId)
    if (i >= 0) slice = all.slice(i + 1)
  }
  if (!slice.length) return { ok: true, summary: session.summary || '' }
  const transcript = slice.map((m) => `${m.role === 'user' ? '用户' : 'AI'}：${String(m.content).slice(0, 1200)}`).join('\n')
  const model = pickDefaultModel(S)
  const key = keyOf(S, model)
  let summary = ''
  if (model && key) {
    const aux = auxStart(taskId, sessionId, '会话摘要')
    try {
      let acc = ''
      await chatStream(modelLike(S, model), key, [{
        role: 'user',
        content: `已有摘要：\n${session.summary || '（无）'}\n\n新增对话：\n${transcript}`
      }], '你是会话摘要器。用不超过 300 字的中文更新会话摘要，保留目标、关键决定、结论和未完成事项；不要寒暄，不要编造。', (d) => { acc += d })
      summary = acc.trim()
      aux.done(summary ? '已更新会话摘要' : '摘要为空，已回退', summary)
    } catch (e) { aux.error(e && e.message) }
  }
  if (!summary) summary = heuristicSummary(session.summary, slice)
  if (!summary) return { ok: true, summary: session.summary || '' }
  const lastId = all.length ? all[all.length - 1].id : ''
  S.updateSession(sessionId, {
    summary,
    meta: JSON.stringify({ ...meta, summaryMsgId: lastId, summaryAt: new Date().toISOString() })
  })
  post({ taskId, sessionId, type: 'summary', summary })
  refreshBrief(taskId).catch(() => {})
  return { ok: true, summary }
}

// 回合结束后的后台维护（摘要/简介/功能图）串行执行，且仅在无进行中回合时运行：
// 这些任务常带 LLM 网络等待与文件扫描，若与下一轮的 collect/captureTurn 并发会挤满主线程导致卡顿。
let maintainChain = Promise.resolve()
function scheduleAfterTurn(taskId, sessionId) {
  setTimeout(() => {
    maintainChain = maintainChain.then(async () => {
      // 等当前没有正在进行的回合再跑，避免与用户紧接着的下一条消息抢主线程
      while (runs.size > 0) await new Promise((r) => setTimeout(r, 1500))
      try { await maybeSummarize(taskId, sessionId) } catch {}
      try { await autoSyncTaskInfo(taskId) } catch {}
      try { await require('./featuremap').maintainVisible(taskId, sessionId) } catch {}
    }).catch(() => {})
  }, 800)
}

// 回合结束后自动同步任务简介与关键信息（无需手动刷新）
const keyinfoCache = new Map()   // taskId -> 上次推送给前端的 keyinfo
const autoBriefAt = new Map()    // taskId -> 上次自动刷新简介的时间戳
const AUTO_BRIEF_GAP = 15000

async function autoSyncTaskInfo(taskId) {
  const S = getStore()
  const task = S.getTask(taskId)
  if (!task) return
  // 看板/主动任务不需要自动同步任务简介/关键信息
  if ((task.scope || 'long') === 'board' || task.scope === 'proactive' || task.scope === 'orchestrator') return
  // 关键信息：执行体可能在回合中改写了 .zzwork/keyinfo.md
  try {
    const content = await readKeyInfo(task)
    if (keyinfoCache.get(taskId) !== content) {
      keyinfoCache.set(taskId, content)
      post({ taskId, type: 'keyinfo', content })
    }
  } catch {}
  // 简介：有新消息、且距上次自动刷新足够久才重建（避免与摘要刷新重复）
  const msgs = S.listMessages(taskId).filter((m) => (m.kind || 'text') === 'text')
  const last = msgs[msgs.length - 1]
  if (!last) return
  const briefAt = task.brief_at ? Date.parse(task.brief_at) : 0
  if (briefAt && Date.parse(last.created_at || '') <= briefAt) return
  const now = Date.now()
  if (now - (autoBriefAt.get(taskId) || 0) < AUTO_BRIEF_GAP) return
  autoBriefAt.set(taskId, now)
  await refreshBrief(taskId).catch(() => {})
}

async function maybeSummarize(taskId, sessionId) {
  const S = getStore()
  // 总管的上下文靠 CLI 会话/完整消息维护，不需要每轮生成一张「会话摘要」辅助卡
  const task = S.getTask(taskId)
  if (task && task.scope === 'orchestrator') return
  const session = S.getSession(sessionId)
  if (!session) return
  const all = S.listMessages(taskId, sessionId).filter((m) => m.role && (m.kind || 'text') === 'text')
  const meta = parseMeta(session.meta)
  let slice = all
  if (meta.summaryMsgId) {
    const i = all.findIndex((m) => m.id === meta.summaryMsgId)
    if (i >= 0) slice = all.slice(i + 1)
  }
  const chars = slice.reduce((n, m) => n + String(m.content || '').length, 0)
  if (slice.length < 6 && chars < 6000) return
  await summarizeSession(taskId, sessionId)
}

const briefJobs = new Map()   // taskId -> 进行中的刷新，避免并发重复调用

function refreshBrief(taskId, opts) {
  const running = briefJobs.get(taskId)
  if (running) return running
  const p = doRefreshBrief(taskId, opts).finally(() => briefJobs.delete(taskId))
  briefJobs.set(taskId, p)
  return p
}

async function doRefreshBrief(taskId) {
  const S = getStore()
  const task = S.getTask(taskId)
  if (!task) return { ok: false, error: '任务不存在' }
  // 看板/主动任务是短流程/内部任务，不需要「任务简介」：避免生成多余的辅助卡片与模型调用
  if ((task.scope || 'long') === 'board' || task.scope === 'proactive' || task.scope === 'orchestrator') return { ok: false, error: '该类型任务不生成任务简介' }
  const isCode = task.type === 'code'
  const sessions = S.listSessions(taskId).filter((s) => s.kind !== 'ask')
  const summaries = sessions.filter((s) => s.summary).map((s) => `- ${s.title}${s.kind === 'subagent' ? '（子代理）' : ''}: ${s.summary}`)
  const info = await readInfo(task)
  const mem = await readMemory(task)
  const keyinfo = await readKeyInfo(task)
  // code 任务：附带项目文件树 / 关键文件 / 源码抽样，用于梳理全部功能与技术栈
  let digest = ''
  if (isCode) { try { digest = await require('./featuremap').projectDigest(task) } catch {} }
  // 最近几轮对话：摘要尚未生成时，简介也要跟上最新进展
  const recent = S.listMessages(taskId).filter((m) => (m.kind || 'text') === 'text').slice(-8)
    .map((m) => `${m.role === 'user' ? '用户' : 'AI'}：${String(m.content).slice(0, 600)}`).join('\n')
  const source = [
    `任务：${task.name}（${task.type}）`,
    `路径：${task.path}`,
    digest ? `项目摘要：\n${digest}` : '',
    info ? `.zzwork/info.md 节选：\n${info}` : '',
    summaries.length ? `会话摘要：\n${summaries.join('\n')}` : '',
    recent ? `最近对话：\n${recent}` : '',
    mem ? `任务记忆：\n${mem}` : '',
    keyinfo ? `已有【关键信息】：\n${keyinfo}` : ''
  ].filter(Boolean).join('\n\n')

  const model = pickDefaultModel(S)
  const key = keyOf(S, model)
  let acc = ''
  if (model && key) {
    const aux = auxStart(taskId, '', '任务简介')
    const rule1 = isCode
      ? '1）用不超过 240 字的中文概括该代码项目的**全部功能模块**与**技术栈**（语言、框架、关键依赖、架构分层、数据存储、运行/构建方式）；'
      : '1）用不超过 200 字的中文概括该任务**当前涉及的信息**：做了什么、目标、当前进展、关键决定、涉及的系统/数据与下一步；'
    try {
      await chatStream(modelLike(S, model), key, [{ role: 'user', content: source.slice(0, 14000) }],
        '你是任务简介生成器兼信息提取器。根据材料完成两件事：\n' + rule1 + '\n' +
        '2）仅当材料中出现账号、密码、密钥、API Key、关键人名、联系方式等重要信息时，逐行原样列出（已有的不要重复，不要编造）。\n' +
        '严格按以下格式输出：\n【简介】\n（简介内容）\n【关键信息】\n（每行一条，没有则留空）',
        (d) => { acc += d })
      aux.done('已刷新任务简介', acc.trim())
    } catch (e) { aux.error(e && e.message) }
  }
  let brief = acc.trim()
  let keyLines = []
  const mark = brief.indexOf('【关键信息】')
  if (mark >= 0) {
    keyLines = brief.slice(mark + '【关键信息】'.length).split('\n').map((l) => l.trim()).filter(Boolean)
    brief = brief.slice(0, mark)
  }
  brief = brief.replace(/^【简介】\s*/, '').trim()
  if (!brief) {
    const parts = []
    if (info) parts.push(info.replace(/\s+/g, ' ').slice(0, 600))
    if (summaries.length) parts.push(summaries.join(' '))
    brief = parts.join(' ').slice(0, 800) || '（暂无足够信息生成简介）'
  }
  // 新提取到的关键信息并入 keyinfo.md，并推送给信息页
  if (keyLines.length) {
    try {
      const cur = await readKeyInfo(task)
      const lines = cur.split('\n').map((l) => l.trim()).filter(Boolean)
      const seen = new Set(lines)
      let added = false
      for (const line of keyLines) { if (!seen.has(line)) { seen.add(line); lines.push(line); added = true } }
      if (added) {
        const merged = lines.join('\n')
        await writeTaskTextFile(taskJoin(task.path, '.zzwork', 'keyinfo.md'), merged + '\n')
        keyinfoCache.set(taskId, merged)
        post({ taskId, type: 'keyinfo', content: merged })
      }
    } catch {}
  }
  const at = new Date().toISOString()
  S.updateTask(taskId, { brief, brief_at: at })
  post({ taskId, type: 'brief', brief, briefAt: at })
  // 提取关键信息“名称”（分隔符前的标签，仅名称不含数据），供跨任务询问清单判断该问谁
  try {
    const finalKi = await readKeyInfo(task)
    const names = [...new Set(finalKi.split('\n').map((l) => l.trim())
      .map((l) => { const parts = l.split(/[:：=]/); return parts.length > 1 ? parts[0].trim() : '' })
      .filter((s) => s && s.length <= 24))].slice(0, 10)
    const meta = parseMeta(S.getTask(taskId).meta)
    if (JSON.stringify(meta.keyinfoNames || []) !== JSON.stringify(names)) {
      S.updateTask(taskId, { meta: JSON.stringify({ ...meta, keyinfoNames: names }) })
    }
  } catch {}
  // 组简介：组内任务有更新时按间隔自动重建（组简介含各任务一句话说明）
  if (task.group_id) {
    const now = Date.now()
    if (now - (autoGroupBriefAt.get(task.group_id) || 0) >= AUTO_GROUP_BRIEF_GAP) {
      autoGroupBriefAt.set(task.group_id, now)
      refreshGroupBrief(task.group_id).catch(() => {})
    }
  }
  return { ok: true, brief, brief_at: at }
}

// 组简介：一句话概括组职责 + 组内各任务一句话说明，供跨任务询问时快速定位
const AUTO_GROUP_BRIEF_GAP = 15000
const autoGroupBriefAt = new Map()
const groupBriefJobs = new Map()

function refreshGroupBrief(groupId) {
  if (!groupId) return Promise.resolve({ ok: false })
  const running = groupBriefJobs.get(groupId)
  if (running) return running
  const p = doRefreshGroupBrief(groupId).finally(() => groupBriefJobs.delete(groupId))
  groupBriefJobs.set(groupId, p)
  return p
}

async function doRefreshGroupBrief(groupId) {
  const S = getStore()
  const group = (S.listGroups() || []).find((g) => g.id === groupId)
  if (!group) return { ok: false, error: '分组不存在' }
  const short = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n)
  const tasks = S.listTasks().filter((t) => (t.group_id || '') === groupId && (t.scope || 'long') !== 'board')
  const at = new Date().toISOString()
  if (!tasks.length) {
    S.updateGroup(groupId, { brief: '', brief_at: at })
    return { ok: true, brief: '' }
  }
  const source = [
    `组名：${group.name}`,
    ...tasks.map((t) => `- ${t.name}（${t.type}）：${short(t.brief, 120) || '（暂无简介）'}`)
  ].join('\n')
  const model = pickDefaultModel(S)
  const key = keyOf(S, model)
  let acc = ''
  if (model && key) {
    try {
      await chatStream(modelLike(S, model), key, [{ role: 'user', content: source.slice(0, 12000) }],
        '你是分组简介生成器。根据组内任务列表，先一句话概括该组的整体职责（不超过 60 字），' +
        '再逐行列出每个任务的一句话说明（≤25 字，用于判断该问组里哪个任务）。严格按以下格式输出：\n' +
        '【组简介】\n（一句整体职责）\n【任务】\n- 任务名：一句话说明',
        (d) => { acc += d })
    } catch {}
  }
  let brief = acc.trim()
  brief = brief.replace(/^【组简介】\s*/, '').replace(/\n?【任务】\s*/, '\n').trim()
  if (!brief) brief = `组整体：${group.name}\n` + tasks.map((t) => `- ${t.name}：${short(t.brief, 24) || '暂无简介'}`).join('\n')
  S.updateGroup(groupId, { brief, brief_at: at })
  post({ taskId: '', type: 'groupBrief', groupId, brief, briefAt: at })
  return { ok: true, brief, brief_at: at }
}

// 看板卡片：用户未填名称（仍是占位名）时，执行完成后用模型根据需求与结果生成一句话名称
const PLACEHOLDER_NAMES = new Set(['未命名卡片', '未命名任务'])
const autoNameJobs = new Map()

function isPlaceholderName(name) {
  return PLACEHOLDER_NAMES.has(String(name || '').trim())
}

// 触发点：卡片本轮作答成功结束时由 board.js 调用；失败静默，绝不打扰用户
function autoNameBoardTask(taskId) {
  const running = autoNameJobs.get(taskId)
  if (running) return running
  const S = getStore()
  const task = S.getTask(taskId)
  if (!task || (task.scope || 'long') !== 'board') return Promise.resolve({ ok: false })
  if (!isPlaceholderName(task.name)) return Promise.resolve({ ok: false, reason: 'has-name' })
  const p = doAutoNameBoardTask(taskId).finally(() => autoNameJobs.delete(taskId))
  autoNameJobs.set(taskId, p)
  return p
}

async function doAutoNameBoardTask(taskId) {
  const S = getStore()
  const task = S.getTask(taskId)
  if (!task || !isPlaceholderName(task.name)) return { ok: false }
  const meta = parseMeta(task.meta)
  const content = String(meta.content || '').trim()
  const msgs = S.listMessages(taskId).filter((m) => (m.kind || 'text') === 'text' && m.content)
  const firstUser = msgs.find((m) => m.role === 'user')
  const lastAi = [...msgs].reverse().find((m) => m.role === 'assistant')
  const req = content || (firstUser && String(firstUser.content || '')) || ''
  const result = lastAi ? String(lastAi.content || '').slice(0, 1500) : ''
  const source = [
    req ? `用户需求：\n${String(req).slice(0, 2000)}` : '',
    result ? `执行结果（节选）：\n${result}` : ''
  ].filter(Boolean).join('\n\n')
  if (!source) return { ok: false }
  // 优先沿用该卡片执行时用的模型（board.start 会把配置模型写入 task.model_id），无则回退默认
  const model = (task.model_id && S.listModels().find((m) => m.id === task.model_id)) || pickDefaultModel(S)
  const key = keyOf(S, model)
  if (!model || !key) return { ok: false }
  let acc = ''
  try {
    await chatStream(modelLike(S, model), key, [{ role: 'user', content: source }],
      '你是任务命名器。根据「用户需求」与「执行结果」，用不超过 16 个汉字给这个任务起一个具体、准确的名字。' +
      '要求：只输出名字本身，不要解释、不要引号、不要书名号、不要以标点结尾。',
      (d) => { acc += d })
  } catch { return { ok: false } }
  const name = cleanTaskName(acc)
  if (!name) return { ok: false }
  // 生成期间用户可能已手动命名，二次确认后再生效
  const fresh = S.getTask(taskId)
  if (!fresh || !isPlaceholderName(fresh.name)) return { ok: false }
  S.updateTask(taskId, { name })
  post({ taskId, type: 'taskRenamed', name })
  return { ok: true, name }
}

function cleanTaskName(raw) {
  let s = String(raw || '').replace(/\s+/g, ' ').trim()
  s = s.replace(/^(任务名称|任务名|名称)[：:]\s*/, '')
  s = s.replace(/^["'「『“”‘’]+|["'」』“”‘’]+$/g, '').trim()
  s = s.replace(/[。．.，,；;：:！!？?、]+$/g, '').trim()
  return s.slice(0, 30)
}

// 总管对话：用户没改过默认名（“对话”/“对话 N”）时，第一轮回答后用模型自动起标题。
// 只尝试一次，避免每轮都调用模型；用户中途重命名则以用户为准。
const ORCH_DEFAULT_NAME_RE = /^(?:对话|AI 总管|AI 对话)(?:\s+\d+)?$/
const orchAutoNameJobs = new Map()

function isDefaultOrchestratorName(name) {
  return ORCH_DEFAULT_NAME_RE.test(String(name || '').trim())
}

function autoNameOrchestratorTask(taskId) {
  const running = orchAutoNameJobs.get(taskId)
  if (running) return running
  const S = getStore()
  const task = S.getTask(taskId)
  if (!task || task.scope !== 'orchestrator') return Promise.resolve({ ok: false })
  if (!isDefaultOrchestratorName(task.name)) return Promise.resolve({ ok: false, reason: 'has-name' })
  const meta = parseMeta(task.meta)
  if (meta.orchestratorAutoNameTried) return Promise.resolve({ ok: false, reason: 'tried' })
  const p = doAutoNameOrchestratorTask(taskId).finally(() => orchAutoNameJobs.delete(taskId))
  orchAutoNameJobs.set(taskId, p)
  return p
}

async function doAutoNameOrchestratorTask(taskId) {
  const S = getStore()
  const task = S.getTask(taskId)
  if (!task || task.scope !== 'orchestrator' || !isDefaultOrchestratorName(task.name)) return { ok: false }
  const meta = parseMeta(task.meta)
  const markTried = () => {
    try { S.updateTask(taskId, { meta: JSON.stringify({ ...meta, orchestratorAutoNameTried: true }) }) } catch {}
  }
  const msgs = (S.listMessages(taskId) || []).filter((m) => (m.kind || 'text') === 'text' && String(m.content || '').trim())
  const firstUser = msgs.find((m) => m.role === 'user')
  const lastAi = [...msgs].reverse().find((m) => m.role === 'assistant')
  if (!firstUser || !lastAi) return { ok: false }
  const source = `用户第一轮问题：\n${String(firstUser.content || '').slice(0, 2000)}\n\n回答（节选）：\n${String(lastAi.content || '').slice(0, 1500)}`
  const model = (task.model_id && S.listModels().find((m) => m.id === task.model_id)) || pickDefaultModel(S)
  const key = keyOf(S, model)
  if (!model || !key) { markTried(); return { ok: false } }
  let acc = ''
  try {
    await chatStream(modelLike(S, model), key, [{ role: 'user', content: source }],
      '你是对话命名器。根据用户的第一轮问题和助手的回答，用不超过 12 个汉字给这段对话起一个具体、准确的标题。' +
      '要求：只输出标题本身，不要解释、不要引号、不要书名号、不要以标点结尾。',
      (d) => { acc += d })
  } catch { markTried(); return { ok: false } }
  const name = cleanTaskName(acc)
  markTried()
  if (!name || name === '对话') return { ok: false }
  // 生成期间用户可能已手动命名，二次确认后再生效
  const fresh = S.getTask(taskId)
  if (!fresh || !isDefaultOrchestratorName(fresh.name)) return { ok: false }
  S.updateTask(taskId, { name })
  post({ taskId, type: 'taskRenamed', name })
  return { ok: true, name }
}

// ---------- 子代理 / 编排 ----------

async function spawnSubagent(p) {
  const S = getStore()
  const task = S.getTask(p.taskId)
  if (!task) return { error: '任务不存在' }
  const parent = resolveSession(S, p.taskId, p.parentSessionId)
  const { usableAgents, model: dfltModel } = await pickAgentModel(S, task, parent)
  const agent = usableAgents.find((a) => a.id === p.agentId) || usableAgents[0] || FALLBACK_AGENT
  let model = null
  if (p.modelId) model = S.listModels().find((m) => m.id === p.modelId) || null
  if (!model) model = dfltModel
  const title = String(p.title || '').trim() || ('子代理 · ' + agent.name)
  const child = S.createSession({
    taskId: task.id, parentSessionId: parent.id, kind: 'subagent', title,
    agentId: agent.id, modelId: model ? model.id : ''
  })
  const initial = {
    childSessionId: child.id, title, agentId: agent.id, agentName: agent.name,
    modelId: model ? model.id : '', modelName: model ? model.name : '',
    status: p.execute === false ? 'draft' : 'pending', prompt: p.prompt || '', result: ''
  }
  const messageId = S.addMessage(task.id, 'assistant', '', {
    sessionId: parent.id, kind: 'subagent', meta: initial
  })
  post({
    taskId: task.id, sessionId: parent.id, type: 'child', messageId, childSessionId: child.id,
    status: initial.status, title, agentName: agent.name
  })
  if (p.execute === false) return { sessionId: child.id, messageId, runId: null }

  let childRunId = ''
  const childRun = await send({
    taskId: task.id, text: p.prompt || p.title || '', sessionId: child.id,
    parentRunId: p.parentRunId || '',
    onFinish: (r) => {
      const status = r.status || 'done'
      const result = String(r.result || '')
      const meta = {
        ...initial, status: status === 'stopped' ? 'stopped' : status === 'error' ? 'error' : 'done',
        result: result.slice(0, 1200), runId: childRunId
      }
      try { S.updateMessage(messageId, { meta: JSON.stringify(meta) }) } catch {}
      post({
        taskId: task.id, sessionId: parent.id, type: 'child', messageId, childSessionId: child.id,
        status: meta.status, title, result: meta.result, agentName: agent.name
      })
      if (p.onFinish) { try { p.onFinish(r) } catch {} }
    }
  })
  childRunId = childRun.runId
  try {
    const runNow = S.getRun(childRunId)
    if (runNow && runNow.status === 'running') {
      S.updateMessage(messageId, { meta: JSON.stringify({ ...initial, status: 'running', runId: childRunId }) })
    }
  } catch {}
  return { sessionId: child.id, messageId, runId: childRunId }
}

function extractJson(text) {
  const s = String(text || '')
  const a = s.indexOf('{'), b = s.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  try { return JSON.parse(s.slice(a, b + 1)) } catch { return null }
}

function normalizePlan(plan, goal, agents, fallbackAgentId) {
  const list = []
  const arr = plan && Array.isArray(plan.subtasks) ? plan.subtasks : []
  for (const it of arr) {
    const idOrName = String(it.agent || it.agentId || '').trim()
    const agent = agents.find((a) => a.id === idOrName) || agents.find((a) => a.name === idOrName)
    const title = String(it.title || it.name || '').trim()
    if (!title && !it.prompt) continue
    list.push({
      title: title || String(it.prompt).slice(0, 30),
      agent: agent ? agent.id : fallbackAgentId,
      modelId: it.modelId || '',
      prompt: String(it.prompt || title || goal)
    })
    if (list.length >= 5) break
  }
  if (!list.length) list.push({ title: '执行目标', agent: fallbackAgentId, modelId: '', prompt: goal })
  return list
}

async function orchestrate(p) {
  const S = getStore()
  const task = S.getTask(p.taskId)
  if (!task) return { error: '任务不存在' }
  const session = resolveSession(S, p.taskId, p.sessionId)
  const { usableAgents, agent } = await pickAgentModel(S, task, session)
  const goal = String(p.goal || '').trim()
  if (!goal) return { error: '请提供编排目标' }
  const model = pickDefaultModel(S)
  const key = keyOf(S, model)
  const runId = nextRunId()
  S.createRun({
    id: runId, taskId: task.id, sessionId: session.id, agentId: 'orchestrator',
    modelId: model ? model.id : '', prompt: goal, meta: { kind: 'orchestrate' }
  })
  const entry = { kill: null, taskId: task.id, sessionId: session.id, childRunIds: new Set(), aborted: false }
  runs.set(runId, entry)
  const post2 = (o) => post({ taskId: task.id, sessionId: session.id, runId, ...o })
  if (!model || !key) {
    post2({ type: 'done', error: '编排需要可用的内置模型与 Key' })
    finishRun(runId, 'error', '')
    return { error: '编排需要可用的内置模型与 Key' }
  }
  const controller = new AbortController()
  entry.kill = () => { entry.aborted = true; controller.abort() }

  const agentList = usableAgents.map((a) => ({ id: a.id, name: a.name, kind: a.kind }))
  const plannerSys = '你是多代理编排器。根据目标把工作拆成 1-4 个子任务，每个子任务指派一个执行体。' +
    '只输出 JSON，格式：{"subtasks":[{"title":"...","agent":"执行体id","prompt":"给子代理的完整指令"}]}。' +
    '可用执行体：' + agentList.map((a) => `${a.id}(${a.name},${a.kind})`).join('、')
  let planText = ''
  try {
    await chatStream(modelLike(S, model), key, [{
      role: 'user',
      content: JSON.stringify({ goal, task: { name: task.name, type: task.type, brief: (task.brief || '').slice(0, 1500) } })
    }], plannerSys, (d) => { planText += d; post2({ type: 'delta', text: d }) }, controller.signal)
  } catch (e) {
    post2({ type: 'done', error: '编排计划失败：' + e.message })
    finishRun(runId, 'error', '')
    return { error: e.message }
  }
  if (entry.aborted) {
    post2({ type: 'done', content: '(已停止)' })
    finishRun(runId, 'stopped', '')
    return { runId, stopped: true }
  }
  const subtasks = normalizePlan(extractJson(planText), goal, usableAgents, agent.id)
  const max = Math.max(1, Math.min(5, Number(p.maxChildren) || 3))
  const chosen = subtasks.slice(0, max)
  const planMsg = S.addMessage(task.id, 'assistant',
    '编排计划：\n' + chosen.map((s, i) => `${i + 1}. ${s.title} → ${s.agent}`).join('\n'),
    { sessionId: session.id, kind: 'plan', runId, meta: { subtasks: chosen } })
  post2({ type: 'orchestrate', stage: 'plan', subtasks: chosen, messageId: planMsg })

  const results = []
  for (let i = 0; i < chosen.length; i++) {
    if (entry.aborted) break
    const st = chosen[i]
    post2({ type: 'orchestrate', stage: 'child', index: i, total: chosen.length, title: st.title, agent: st.agent })
    const result = await new Promise((resolve) => {
      let settled = false
      const done = (r) => { if (!settled) { settled = true; resolve(r) } }
      spawnSubagent({
        taskId: task.id, parentSessionId: session.id, agentId: st.agent, modelId: st.modelId,
        title: st.title, prompt: st.prompt, execute: true, parentRunId: runId,
        onFinish: done
      }).then((child) => {
        if (!child || !child.runId) done({ status: 'error', result: child && child.error || '未启动' })
        else entry.childRunIds.add(child.runId)
      }).catch((e) => done({ status: 'error', result: e.message }))
    })
    results.push({ title: st.title, status: result.status, result: result.result })
  }

  let final = ''
  if (!entry.aborted && results.length) {
    const digest = results.map((r, i) => `## ${i + 1}. ${r.title}（${r.status}）\n${String(r.result || '').slice(0, 3000)}`).join('\n\n')
    try {
      let acc = ''
      await chatStream(modelLike(S, model), key, [{
        role: 'user',
        content: `目标：${goal}\n\n子代理结果：\n${digest}`
      }], '你是编排器。用中文汇总子代理结果，给出最终结论与后续建议，不要重复过程细节。', (d) => {
        acc += d
        post2({ type: 'delta', text: d })
      }, controller.signal)
      final = acc
    } catch (e) { final = '汇总失败：' + e.message }
    const mid = S.addMessage(task.id, 'assistant', final, {
      sessionId: session.id, kind: 'text', runId,
      meta: { agentId: 'orchestrator', agentName: '编排器', modelId: model.id, modelName: model.name, runId }
    })
    appendChatFile(task, 'assistant', final, { agentName: '编排器', modelName: model.name, sessionTitle: session.title })
    post2({ type: 'done', content: final, messageId: mid })
  } else {
    post2({ type: 'done', content: entry.aborted ? '(已停止)' : '' })
  }
  finishRun(runId, entry.aborted ? 'stopped' : 'done', final)
  scheduleAfterTurn(task.id, session.id)
  return { runId, results, final }
}

module.exports = {
  init,
  send,
  inject,
  stop,
  summarizeSession,
  refreshBrief,
  refreshGroupBrief,
  spawnSubagent,
  orchestrate,
  askRemote,
  askSharedTask,
  listAwaiting,
  // 是否有尚未结束的 AI 回合（供退出确认提示「仍有正在运行的任务」）
  hasActiveRuns() {
    for (const e of runs.values()) if (e && !e.aborted) return true
    return false
  },
  // 供 featuremap 等辅助服务复用（避免重复实现模型/事件逻辑）
  post,
  onPost,
  auxStart,
  keyOf,
  modelLike,
  pickDefaultModel,
  extractJson,
  autoNameBoardTask,
  register(ipcMain, winGetter) {
    getWin = winGetter
    clearStaleShells()
    ipcMain.handle('zz:chat:init', (_e, p) => init(p.taskId, p.sessionId))
    ipcMain.handle('zz:chat:send', (_e, p) => send(p))
    ipcMain.handle('zz:chat:inject', (_e, p) => inject(p))
    ipcMain.handle('zz:chat:stop', (_e, p) => stop(p.runId))
    ipcMain.handle('zz:chat:answer', (_e, p) => {
      const entry = runs.get(p.runId)
      if (entry && typeof entry.answer === 'function') {
        if (entry.asks) entry.asks.delete(p.requestId)
        entry.answer(p.requestId, p.answers ?? null)
        return true
      }
      return false
    })
    ipcMain.handle('zz:chat:summarize', (_e, p) => summarizeSession(p.taskId, p.sessionId))
    ipcMain.handle('zz:chat:brief', (_e, p) => refreshBrief(p.taskId, p))
    ipcMain.handle('zz:chat:groupBrief', (_e, p) => refreshGroupBrief(p.groupId))
    ipcMain.handle('zz:chat:spawn', (_e, p) => spawnSubagent(p))
    ipcMain.handle('zz:chat:askTask', (_e, p) => askTask({
      fromTaskId: p.fromTaskId, targetTaskId: p.targetTaskId, targetName: p.targetName, question: p.question, depth: p.depth
    }))
    ipcMain.handle('zz:chat:orchestrate', (_e, p) => orchestrate(p))
    ipcMain.handle('zz:chat:shells', (_e, p) => shellList(p.sessionId))
    ipcMain.handle('zz:chat:shellStop', (_e, p) => stopShell(p))
    ipcMain.handle('zz:chat:awaiting', () => listAwaiting())
  }
}
