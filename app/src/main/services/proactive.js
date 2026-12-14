// 主动任务：从外部信息源（飞书 / 飞书项目 / Jira / GitLab）用「执行体 + Skill」拉取，
// 判断是否需要用户本人处理；需要则落成隐藏任务（scope='proactive'）+ 红点，
// 用户在会话中确认后，再由执行体经对应 Skill 执行（发消息 / 流转票 / 评论 / 查询）。
//
// 连接规则（用户设定）：跑对应 CLI 取「当前用户」，与 App 内登录的 NIO 用户比对，一致即连接成功。
// 后续数据操作（拉取/执行）都交给执行体经 Skill 跑 CLI；主进程只做 whoami 探针、调度与隐藏任务管道。
const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFile } = require('child_process')
const { getStore } = require('./store')
const auth = require('./auth')
const chat = require('./chat')
const notifyWatch = require('./notifyWatch')

// 每个信息源：id/name/skill/bin、whoami 探针命令，以及可供用户勾选的「获取信息」项（checks）。
// 检查时只按用户勾选的项拼出只读侦察口径；未设置时默认全部（查询式信息源默认不勾选）。
const SOURCES = [
  {
    id: 'feishu',
    name: '飞书',
    skill: 'lark-im',
    bin: 'lark-cli',
    whoami: { bin: 'lark-cli', args: ['contact', '+get-user'] },
    checks: [
      { id: 'dm_unread', label: '未读私聊', hint: '我最近未读的私聊消息' },
      { id: 'group_mention', label: '群消息@我', hint: '群里 @我、我尚未回复的消息' },
      { id: 'await_reply', label: '等我回复的会话', hint: '对方最后发言、明显在等我回复的私聊/群会话' }
    ]
  },
  {
    id: 'meego',
    name: '飞书项目',
    skill: 'meegle',
    bin: 'meegle',
    whoami: { bin: 'meegle', args: ['user', 'me'] },
    checks: [
      { id: 'todo', label: '我的待办', hint: '我的待办（mywork todo）' },
      { id: 'assigned', label: '分配给我的工作项', hint: '负责人/当前节点在我名下、尚未完成的工作项' },
      { id: 'review', label: '待我流转/评审', hint: '处于评审或待我流转状态、需要我处理的工作项' }
    ]
  },
  {
    id: 'jira',
    name: 'Jira',
    skill: 'jira-cli',
    bin: 'jira',
    whoami: { bin: 'jira', args: ['me'] },
    checks: [
      { id: 'assigned', label: '分给我的未完成工单', hint: 'assignee = currentUser() 且 statusCategory != Done 的工单' },
      { id: 'review', label: '待我评审', hint: '评审人是我、尚未完成的评审' },
      { id: 'watching', label: '我关注的有更新', hint: '我 watch 且近期有更新或新评论的工单' }
    ]
  },
  {
    // 查询式信息源：主要作为「查询入口」供对话中检索，不强求从中抓待办。
    // 连接后默认不参与检查（checksDefault:'none'），用户勾选获取项后才纳入主动检查。
    id: 'gitlab',
    name: 'GitLab',
    skill: 'gitlab-cli',
    bin: 'glab',
    kind: 'query',
    checksDefault: 'none',
    whoami: { bin: 'glab', args: ['--version'] },
    checks: [
      { id: 'assigned_mr', label: '分配给我的 MR', hint: 'assignee = 当前用户且未合并/关闭的 MR' },
      { id: 'review_requested', label: '待我评审的 MR', hint: 'reviewers 含当前用户、尚未合并的 MR' },
      { id: 'todo', label: '我的待办(TODO)', hint: 'GitLab TODOs 中待当前用户处理的条目' },
      { id: 'mentions', label: '@我 的讨论/评论', hint: '评论/讨论 @ 当前用户且尚未回复的' }
    ]
  }
]

// 同一信息源并发检查去重
const inflight = new Set()
// 正在连接（执行体认证回合进行中）的信息源，避免连点重复开会话
const connecting = new Set()
// 正在执行（确认后由执行体跑方案）的待办，避免重复触发
const executing = new Set()
const execRuns = new Map()   // taskId -> runId，用于执行中「忽略」时中止回合

// 总开关：暂停后停止自动检查、实时监听、偏好训练和后台核实；用户可在主动任务页恢复。
const PAUSED_KEY = 'proactive:paused'
function isPaused() {
  try { return getStore().getSetting(PAUSED_KEY, '0') === '1' } catch { return false }
}
// 正在跑的自动/手动检查与核实回合，暂停时统一中止
const checkRuns = new Map()   // sourceId -> runId
const verifyRuns = new Map()  // taskId -> runId

// 两阶段检查：先粗筛候选，再为每个候选起独立隐藏任务/会话做深度核实。
const MAX_CANDIDATES = 20
const VERIFY_CONCURRENCY = 2
const VERIFY_TIMEOUT_MS = Number(process.env.ZZWORK_PROACTIVE_VERIFY_MS) || 3 * 60 * 1000
const verifyQueue = []
const verifyingIds = new Set()
const verifyAgain = new Set()
let verifyActive = 0

function parseMeta(s) {
  if (!s) return {}
  if (typeof s === 'object') return s
  try { return JSON.parse(s) } catch { return {} }
}

// 每个信息源用户勾选的「获取信息」项：存 source -> [checkId]。未设置时默认全部。
const CHECKS_KEY = 'proactive:checks'

function checksMap() {
  try { return JSON.parse(getStore().getSetting(CHECKS_KEY, '{}') || '{}') || {} } catch { return {} }
}

function selectedChecks(src) {
  const all = (src.checks || []).map((c) => c.id)
  const m = checksMap()[src.id]
  if (!Array.isArray(m)) return src.checksDefault === 'none' ? [] : all
  const set = new Set(m)
  return all.filter((id) => set.has(id))
}

// ids == null 视为「恢复默认（全部）」；数组则按合法 id 过滤后保存。
function setSelectedChecks(sourceId, ids) {
  const src = SOURCES.find((s) => s.id === sourceId)
  if (!src) throw new Error('未知信息源：' + sourceId)
  const S = getStore()
  const m = checksMap()
  if (ids == null) { delete m[sourceId] } else {
    const valid = new Set((src.checks || []).map((c) => c.id))
    m[sourceId] = Array.isArray(ids) ? ids.filter((id) => valid.has(id)) : []
  }
  S.setSetting(CHECKS_KEY, JSON.stringify(m))
  return { sourceId: src.id, checks: checksOf(src, selectedChecks(src)) }
}

function checksOf(src, selIds) {
  const sel = new Set(selIds || [])
  return (src.checks || []).map((c) => ({ id: c.id, label: c.label, hint: c.hint || '', selected: sel.has(c.id) }))
}

// 增量游标：记每个源「上次检查成功」的时刻。首轮无游标 → 只看最近 30 天；之后只看上次检查后的新增/更新。
const LASTCHECK_KEY = 'proactive:lastCheck'
const FIRST_WINDOW_DAYS = 30
const FIRST_WINDOW_MS = FIRST_WINDOW_DAYS * 24 * 3600 * 1000

function lastCheckMap() {
  try { return JSON.parse(getStore().getSetting(LASTCHECK_KEY, '{}') || '{}') || {} } catch { return {} }
}

function lastCheckedAt(sourceId) {
  const v = lastCheckMap()[sourceId]
  return Number(v) || 0
}

function setLastChecked(sourceId, ts) {
  try {
    const S = getStore()
    const m = lastCheckMap()
    m[sourceId] = Number(ts) || Date.now()
    S.setSetting(LASTCHECK_KEY, JSON.stringify(m))
  } catch {}
}

// 本次要扫描的时间下界：有游标用游标（增量），否则首轮用最近 30 天。
function scanWindow(sourceId) {
  const last = lastCheckedAt(sourceId)
  return { since: last || (Date.now() - FIRST_WINDOW_MS), last, first: !last }
}

function scanLabel(win) {
  return win && !win.first ? '上次检查后' : ('最近 ' + FIRST_WINDOW_DAYS + ' 天')
}

function fmtSince(ts) {
  const d = new Date(ts)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

// ---- 进化：采纳/忽略反馈 → CLAUDE.md 偏好（人工可编辑 + 自动学习），并注入每次检查 ----
const PREFS_FILE = 'CLAUDE.md'
const FEEDBACK_FILE = 'feedback.jsonl'
const MANUAL_BEGIN = '<!-- MANUAL:BEGIN -->'
const MANUAL_END = '<!-- MANUAL:END -->'
const LEARNED_BEGIN = '<!-- LEARNED:BEGIN -->'
const LEARNED_END = '<!-- LEARNED:END -->'
const PREFS_LIMIT = 2500
const TRAIN_EVERY = 10            // 累计 N 条新反馈即训练
const TRAIN_DAILY_MS = 24 * 3600 * 1000
const settingGet = (k, d) => { try { return getStore().getSetting(k, d) } catch { return d } }
const settingSet = (k, v) => { try { getStore().setSetting(k, v) } catch {} }

function prefsPath() { return path.join(proactiveDir(), PREFS_FILE) }
function feedbackPath() { return path.join(proactiveDir(), FEEDBACK_FILE) }

function prefsTemplate() {
  return `# 主动任务偏好（CLAUDE.md）

本文件用于让「主动任务」越跑越懂你：检查时会把这里的内容注入执行体。
- 上半段是你手写的规则（不会被自动覆盖）；
- 下半段由系统根据你的采纳/忽略定期重写，勿手改。

${MANUAL_BEGIN}
（在这里手写希望遵守的规则，例如：全员公告/机器人推送的群直接忽略；某项目或某人的消息优先报给我。）
${MANUAL_END}

${LEARNED_BEGIN}
（暂无自动学习结果。）
${LEARNED_END}
`
}

function ensurePrefsFile() {
  try {
    const f = prefsPath()
    if (!fs.existsSync(f)) {
      fs.mkdirSync(proactiveDir(), { recursive: true })
      fs.writeFileSync(f, prefsTemplate(), 'utf8')
    }
  } catch {}
  try { return fs.readFileSync(prefsPath(), 'utf8') } catch { return '' }
}

function readManualSection() {
  const s = ensurePrefsFile()
  const a = s.indexOf(MANUAL_BEGIN), b = s.indexOf(MANUAL_END)
  if (a < 0 || b < a) return ''
  return s.slice(a + MANUAL_BEGIN.length, b).trim()
}

// 把自动学习结果替换到 LEARNED 段之间，保留人工段。
function writeLearnedSection(text) {
  const body = String(text || '').trim() || '（暂无自动学习结果。）'
  let s = ensurePrefsFile() || prefsTemplate()
  const a = s.indexOf(LEARNED_BEGIN), b = s.indexOf(LEARNED_END)
  if (a < 0 || b < a) {
    s = s.replace(/\s*$/, '\n\n' + LEARNED_BEGIN + '\n' + body + '\n' + LEARNED_END + '\n')
  } else {
    s = s.slice(0, a + LEARNED_BEGIN.length) + '\n' + body + '\n' + s.slice(b)
  }
  try { fs.mkdirSync(proactiveDir(), { recursive: true }); fs.writeFileSync(prefsPath(), s, 'utf8') } catch {}
  return s
}

// 注入每次检查的经验：去掉 HTML 注释标记，控制长度。
function preferencesBlock() {
  const s = ensurePrefsFile()
  if (!s) return ''
  const clean = s.replace(/<!--[\s\S]*?-->/g, '').trim()
  return clean.slice(0, PREFS_LIMIT)
}

// ---- 反馈日志 ----
function readFeedback() {
  try {
    const raw = fs.readFileSync(feedbackPath(), 'utf8')
    return raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

function appendFeedback(rec) {
  try {
    fs.mkdirSync(proactiveDir(), { recursive: true })
    fs.appendFileSync(feedbackPath(), JSON.stringify(rec) + '\n', 'utf8')
  } catch {}
}

function learnedCount() { return Number(settingGet('proactive:learnedCount', '0')) || 0 }
function setLearnedCount(n) { settingSet('proactive:learnedCount', String(Number(n) || 0)) }
function lastTrainAt() { return Number(settingGet('proactive:lastTrainAt', '0')) || 0 }

function clearTaskUnread(taskId) {
  try {
    const S = getStore()
    let m = {}
    try { m = JSON.parse(S.getSetting('ui:taskRead', '{}') || '{}') } catch {}
    m[taskId] = Date.now()
    S.setSetting('ui:taskRead', JSON.stringify(m))
  } catch {}
}

// 记录一次决定：'adopt' | 'ignore'。采纳时若用户曾在该任务里额外对话或改过标题 → adopt_edited。
// 纯粹记录（不触发执行），便于单测与「仅标记」场景复用。
function applyDecision(t, decision) {
  const S = getStore()
  const m = parseMeta(t.meta)
  let edited = false
  try {
    const sess = S.ensureSession(t.id)
    const msgs = S.listMessages(t.id, sess.id) || []
    // 排除系统代发的提示词（逐点核实/执行），只有用户自己输入的追问才算「改后采纳」
    const isProgPrompt = (s) => /^(你是主动任务的「逐点核实器」|现在执行这个主动待办|请帮我在本机完成「|【任务】)/.test(String(s || '').trim())
    const userMsgs = msgs.filter((x) => x.role === 'user' && String(x.content || '').trim() && !isProgPrompt(String(x.content || ''))).length
    edited = userMsgs > 0 || (m.origTitle && t.name && t.name !== m.origTitle)
  } catch {}
  const dec = decision === 'adopt' ? (edited ? 'adopt_edited' : 'adopt') : 'ignore'
  const nextMeta = { ...m, proactiveDecision: dec, decidedAt: Date.now() }
  delete nextMeta.needsConfirm
  try { S.updateTask(t.id, { meta: JSON.stringify(nextMeta) }) } catch {}
  appendFeedback({ ts: Date.now(), source: m.source || '', externalId: m.externalId || '', title: t.name, summary: m.summary || '', decision: dec, edited })
  clearTaskUnread(t.id)
  return { taskId: t.id, decision: dec }
}

function decide(payload) {
  const S = getStore()
  const taskId = payload && payload.taskId
  const decision = payload && payload.decision
  if (!taskId) throw new Error('缺少待办 ID')
  if (decision !== 'adopt' && decision !== 'ignore') throw new Error('未知决定：' + decision)
  const t = S.listTasks().find((x) => x.id === taskId)
  if (!t || t.scope !== 'proactive') throw new Error('待办不存在')
  const m = parseMeta(t.meta)
  if (m.proactiveRole !== 'item') throw new Error('不是待办项')
  if (m.proactiveStage === 'dropped') throw new Error('该事项已核实为无需处理')
  if (m.proactiveStage === 'verifying' || m.proactiveStage === 'candidate') throw new Error('该事项正在核实，请稍候')
  // 执行中点忽略：先中止执行回合，再记录忽略，避免“已忽略但机器还在发消息”
  if (decision === 'ignore' && executing.has(t.id)) {
    const rid = execRuns.get(t.id)
    if (rid) { try { chat.stop(rid) } catch {} }
  }
  return applyDecision(t, decision)
}

// 用户在弹框里继续对话后，模型可能仍按核实格式回 JSON；解析出动作后回写方案，
// 让顶部「执行动作」和列表卡片同步更新（不改变采纳/忽略决定）。
function updatePlan(payload) {
  const S = getStore()
  const taskId = payload && payload.taskId
  const t = S.listTasks().find((x) => x.id === taskId)
  if (!t || t.scope !== 'proactive') throw new Error('待办不存在')
  const m = parseMeta(t.meta)
  if (m.proactiveRole !== 'item') throw new Error('不是待办项')
  if (m.proactiveDecision === 'ignore' || m.proactiveStage === 'dropped' || t.status === 'done') throw new Error('该待办已结束')
  const actions = normalizeSteps(payload && payload.actions)
  if (!actions.length) throw new Error('动作列表为空')
  const next = {
    ...m,
    actions,
    steps: actions,
    summary: String((payload && payload.summary) || m.summary || '').slice(0, 2000),
    verify: String((payload && payload.verify) || m.verify || '').slice(0, 500),
    evidence: String((payload && payload.evidence) || m.evidence || '').slice(0, 2000),
    verifiedAt: Date.now(),
    proactiveStage: 'ready'
  }
  delete next.verifyPending
  try { S.updateTask(t.id, { meta: JSON.stringify(next) }) } catch {}
  return { ok: true, actions }
}

// ---- 定期蒸馏 ----
function ensureLearner(S) {
  const existing = S.listTasks().find((t) => {
    if (t.scope !== 'proactive') return false
    return parseMeta(t.meta).proactiveRole === 'learner'
  })
  if (existing) return existing
  const dir = proactiveDir()
  const task = S.createTask({
    name: '主动任务·学习', type: 'proactive', scope: 'proactive', status: 'active', path: dir,
    meta: { proactiveRole: 'learner' }
  })
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  return task
}

function feedbackDigest(limit) {
  const list = readFeedback().slice(-(limit || 80))
  return list.map((f, i) => {
    const tag = f.decision === 'ignore' ? '忽略' : (f.decision === 'adopt_edited' ? '改后采纳' : '采纳')
    const sum = String(f.summary || '').replace(/\s+/g, ' ').slice(0, 120)
    return `${i + 1}. [${tag}] ${f.source || ''}｜${f.title || ''}${sum ? '｜' + sum : ''}`
  }).join('\n')
}

function trainPrompt(digest, manual) {
  return `你在为「主动任务」归纳用户偏好，只做归纳，不要调用任何工具、不要访问网络或读写文件。\n` +
    `下面是用户最近对主动待办的采纳/忽略记录（采纳=认可；改后采纳=额外对话/修改后才认可，说明原判断方向不够准；忽略=不需要/噪音）：\n${digest}\n\n` +
    (manual ? `用户手写的固定规则（必须保留，不要与之冲突）：\n${manual}\n\n` : '') +
    `请据此归纳简洁、可操作的偏好规则，用于之后判断「哪些事项该报给我、哪些是噪音」。要求：\n` +
    `- 5~12 条，按信息源（飞书 / 飞书项目 / Jira）分组，可另加「通用」；\n` +
    `- 明确哪些来源/群/主题多为忽略(噪音)、哪些多为采纳；改后采纳多的方向提示需要更聚焦的抓取口径；\n` +
    `- 只输出下面标记之间的 Markdown 内容，标记外不要有任何文字：\n` +
    `@@LEARNED_BEGIN\n...\n@@LEARNED_END`
}

function parseLearnedBlock(text) {
  const m = String(text || '').match(/@@LEARNED_BEGIN\s*([\s\S]*?)\s*@@LEARNED_END/)
  return m ? m[1].trim() : null
}

const training = { running: false, runId: '' }

function trainPreferences(payload) {
  if (isPaused()) return Promise.resolve({ ok: false, error: '主动任务已暂停' })
  if (training.running) return Promise.resolve({ ok: false, busy: true })
  const fb = readFeedback()
  const unlearned = fb.length - learnedCount()
  if (!(payload && payload.force) && unlearned <= 0) return Promise.resolve({ ok: true, skipped: '无新反馈' })
  training.running = true
  const S = getStore()
  const learner = ensureLearner(S)
  const session = S.ensureSession(learner.id)
  const digest = feedbackDigest(80)
  const manual = readManualSection()
  return new Promise((resolve) => {
    let settled = false
    const done = (v) => { if (!settled) { settled = true; training.running = false; training.runId = ''; resolve(v) } }
    try {
      const p = chat.send({
        taskId: learner.id, sessionId: session.id, text: trainPrompt(digest, manual),
        onFinish: ({ status }) => {
          if (status !== 'done') return done({ ok: false, error: '学习回合未完成' })
          try {
            const msgs = S.listMessages(learner.id, session.id) || []
            const last = [...msgs].reverse().find((m) => m.role === 'assistant' && String(m.content || '').trim() && m.kind !== 'aux')
            const blk = last ? parseLearnedBlock(String(last.content)) : null
            if (blk != null) writeLearnedSection(blk)
            setLearnedCount(fb.length)
            settingSet('proactive:lastTrainAt', String(Date.now()))
            done({ ok: true, updated: blk != null, count: fb.length })
          } catch (e) { done({ ok: false, error: e.message }) }
        }
      })
      if (p && typeof p.then === 'function') {
        p.then((r) => { training.runId = (r && r.runId) || '' }).catch(() => {})
      } else if (p && p.runId) training.runId = p.runId
    } catch (e) { done({ ok: false, error: e.message }) }
  })
}

// 检查后按「累计≥10 条」或「距上次≥1 天」自动训练。
function maybeTrain() {
  if (isPaused()) return
  try {
    const unlearned = readFeedback().length - learnedCount()
    if (unlearned <= 0) return
    if (unlearned >= TRAIN_EVERY || Date.now() - lastTrainAt() >= TRAIN_DAILY_MS) trainPreferences({}).catch(() => {})
  } catch {}
}

// 每天定时蒸馏一次偏好，不再依赖用户点「更新偏好」；时间戳持久化，重启后过期则补跑。
const TRAIN_NEXT_KEY = 'proactive:trainNext'
let trainTimer = null

function scheduleDailyTraining(delay) {
  if (process.env.ZZWORK_PROACTIVE_TRAIN_DISABLE === '1') return
  if (isPaused()) return
  if (trainTimer) return
  let wait = delay
  if (wait == null) {
    const next = Number(settingGet(TRAIN_NEXT_KEY, '0')) || 0
    wait = next ? Math.max(60 * 1000, next - Date.now()) : TRAIN_DAILY_MS
  }
  try { settingSet(TRAIN_NEXT_KEY, String(Date.now() + wait)) } catch {}
  trainTimer = setTimeout(runDailyTraining, wait)
  try { trainTimer.unref && trainTimer.unref() } catch {}
}

async function runDailyTraining() {
  trainTimer = null
  if (isPaused()) return
  if (training.running) { scheduleDailyTraining(60 * 60 * 1000); return }
  try { await trainPreferences({}) } catch {}
  // 从本轮完成起再排 24 小时；不能读回刚触发的旧时间，否则 60 秒后又会跑一轮
  const next = Date.now() + TRAIN_DAILY_MS
  try { settingSet(TRAIN_NEXT_KEY, String(next)) } catch {}
  scheduleDailyTraining(TRAIN_DAILY_MS)
}

function workRoot() {
  const S = getStore()
  return S.workdir || path.join(os.homedir(), 'zzwork-tasks')
}

function proactiveDir() {
  return path.join(workRoot(), '.zzwork', 'proactive')
}

function slug(s) {
  return String(s || 'item').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'item'
}

function localPart(email) {
  const e = String(email || '').trim().toLowerCase()
  const i = e.indexOf('@')
  return i >= 0 ? e.slice(0, i) : e
}

// App 内当前登录的 NIO 用户邮箱（登录后才有）
function appUserEmail() {
  try {
    const s = auth.status('nio')
    return s && s.loggedIn && s.user ? String(s.user.email || '') : ''
  } catch { return '' }
}

// CLI 当前用户与本 App 登录用户是否同一人：CLI 给邮箱就比邮箱；只给账号名（如 Jira）就比邮箱前缀。
function sameUser(appEmail, ident) {
  const a = String(appEmail || '').trim().toLowerCase()
  const b = String(ident || '').trim().toLowerCase()
  if (!a || !b) return false
  if (b.includes('@')) return a === b || localPart(a) === localPart(b)
  return localPart(a) === b
}

function extractJson(text) {
  const s = String(text || '')
  const a = s.indexOf('{'), b = s.lastIndexOf('}')
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)) } catch {} }
  return null
}

function parseItemsJson(text) {
  const s = String(text || '')
  const a = s.indexOf('['), b = s.lastIndexOf(']')
  if (a >= 0 && b > a) { try { const arr = JSON.parse(s.slice(a, b + 1)); if (Array.isArray(arr)) return arr } catch {} }
  return []
}

// 归一化执行体给出的「解决步骤」：数组或换行文本皆可，去空、限量。
function normalizeSteps(v) {
  let arr = []
  if (Array.isArray(v)) arr = v
  else if (typeof v === 'string') arr = v.split(/\r?\n/)
  return arr.map((x) => String(x == null ? '' : x).replace(/^\s*[-*]?\s*\d*[.、)]?\s*/, '').trim()).filter(Boolean).slice(0, 8).map((x) => x.slice(0, 300))
}

// 跑 CLI 探针；Windows 下 npm 全局命令是 .cmd，需要经 shell 解析。
// extraEnv 会并入子进程环境，用于把 skill 落盘的凭据（如飞书 token）传给 CLI。
function runCli(bin, args, extraEnv) {
  return new Promise((resolve) => {
    const opt = { timeout: 15000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, shell: process.platform === 'win32' }
    if (extraEnv && Object.keys(extraEnv).length) opt.env = { ...process.env, ...extraEnv }
    execFile(bin, args || [], opt, (err, stdout, stderr) => {
      const out = String(stdout || '')
      const errOut = String(stderr || '')
      const missing = !!err && (/ENOENT/.test(err.message || '') || /not found|not recognized|不是内部或外部命令/i.test(errOut))
      resolve({ ok: !err, missing, stdout: out, stderr: errOut, code: err ? (err.code || 1) : 0 })
    })
  })
}

// 解析 POSIX 风格的环境文件（`export KEY=VALUE` / `KEY=VALUE`，忽略注释与空行）。
function readEnvFile(file) {
  const out = {}
  let s = ''
  try { s = fs.readFileSync(file, 'utf8') } catch { return out }
  for (const line of s.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const m = t.match(/^(?:export\s+|\$env:)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!m) continue
    let v = m[2].trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    out[m[1]] = v
  }
  return out
}

// 飞书 lark-cli 的凭据环境：认证 skill 现把凭据写到 ~/.magic_skills/lark/.feishu_auth_env，
// 旧版写在 ~/.magic_skills/.feishu_auth_env。lark-cli 本身不读文件、只认环境变量，
// 所以探针必须注入；两处键名相同，取「最近更新」的那个（即当前有效凭据），避免过期 token 盖住新 token。
function feishuEnv() {
  const home = os.homedir()
  const files = [
    path.join(home, '.magic_skills', 'lark', '.feishu_auth_env'),
    path.join(home, '.magic_skills', 'lark', '.feishu_auth_env.ps1'),
    path.join(home, '.magic_skills', '.feishu_auth_env'),
    path.join(home, '.magic_skills', '.feishu_auth_env.ps1')
  ].filter((f) => { try { return fs.statSync(f).isFile() } catch { return false } })
  files.sort((a, b) => { try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs } catch { return 0 } })
  for (const f of files) {
    const env = readEnvFile(f)
    if (env && Object.keys(env).length) return env
  }
  return {}
}

// 读取 gitlab-cli skill 落盘的认证缓存（~/.magic_skills/gitlab/.gitlab_auth_env[.ps1]）：
// 只要里面有非空 GITLAB_TOKEN 即视为已认证，身份取 GITLAB_LOGIN。比每次联网跑 check_auth 轻。
function readGitlabAuth() {
  const dir = path.join(os.homedir(), '.magic_skills', 'gitlab')
  const grab = (s, key) => {
    const m = s.match(new RegExp(key + '\\s*=\\s*(.+)'))
    return m ? m[1].trim().replace(/^["']|["']$/g, '').trim() : ''
  }
  for (const name of ['.gitlab_auth_env', '.gitlab_auth_env.ps1']) {
    let s = ''
    try { s = fs.readFileSync(path.join(dir, name), 'utf8') } catch { continue }
    return { authed: !!grab(s, 'GITLAB_TOKEN'), identity: grab(s, 'GITLAB_LOGIN') }
  }
  return { authed: false, identity: '' }
}

// ---- 飞书：先跑 lark-auth-check 的 check_auth.py 刷新 token/env，再读 env 做 whoami ----
// 认证 skill 的 token 可能已过期，但本地 env 文件仍有旧值；直接 whoami 会误判为未认证。
// check_auth.py 会向认证服务校验 device_id，成功时重写 .feishu_auth_env（新 token/app_id）。
function larkAuthCheckScript() {
  const home = os.homedir()
  const roots = [
    path.join(home, '.agents', 'skills'),
    path.join(home, '.claude', 'skills'),
    path.join(home, '.zzwork', 'skills')
  ]
  for (const root of roots) {
    const dir = path.join(root, 'lark-auth-check')
    const file = path.join(dir, 'scripts', 'check_auth.py')
    try { if (fs.statSync(file).isFile()) return { file, dir } } catch {}
  }
  return null
}

// PATH 上的 python3 未必带 requests（例如 uv 安装的 3.10 可能没有，而系统 python3 有）。
// 逐个尝试候选解释器；遇到 ModuleNotFoundError 就换下一个，并记住可用的那个。
let pythonOkBin = ''
function pythonBins() {
  const home = os.homedir()
  const list = process.platform === 'win32'
    ? ['python', 'python3', 'py']
    : ['python3', 'python', '/usr/bin/python3', '/usr/local/bin/python3', path.join(home, '.local/bin/python3')]
  if (pythonOkBin) list.unshift(pythonOkBin)
  return [...new Set(list)]
}

function runPython(script, args, cwd, extraEnv) {
  const opt = {
    cwd: cwd || path.dirname(script),
    timeout: 25000, windowsHide: true, maxBuffer: 1024 * 1024,
    env: { ...process.env, ...(extraEnv || {}) }
  }
  const bins = pythonBins()
  const tryBin = (i) => new Promise((resolve) => {
    if (i >= bins.length) return resolve({ ok: false, missing: true, stdout: '', stderr: 'python not found' })
    execFile(bins[i], [script, ...args], opt, (err, stdout, stderr) => {
      const out = String(stdout || '')
      const errOut = String(stderr || '')
      const moduleMissing = /ModuleNotFoundError|No module named/i.test(errOut + out)
      if ((err && /ENOENT/.test(err.message || '')) || moduleMissing) return resolve(tryBin(i + 1))
      if (/^\s*\{/.test(out.trim())) pythonOkBin = bins[i]
      resolve({ ok: !err, stdout: out, stderr: errOut, bin: bins[i] })
    })
  })
  return tryBin(0)
}

function feishuAuthProxyEnv() {
  let p = ''
  try { p = String(getStore().getSetting('net:proxy', '') || '').trim() } catch {}
  if (!p) return null
  const u = /^[a-z]+:\/\//i.test(p) ? p : 'http://' + p
  return { HTTP_PROXY: u, HTTPS_PROXY: u, http_proxy: u, https_proxy: u }
}

// SUCCESS 缓存 60s：避免每次 UI 刷新都请求认证服务；NEED_AUTH 不缓存，连接后立即能重新判定。
let feishuAuthCache = { at: 0, ok: false }
async function ensureFeishuAuth(force) {
  if (!force && feishuAuthCache.ok && Date.now() - feishuAuthCache.at < 60000) return { ok: true }
  const skill = larkAuthCheckScript()
  if (!skill) return { ok: true, skipped: '未安装 lark-auth-check' }
  const r = await runPython(skill.file, ['--json-output'], skill.dir, feishuAuthProxyEnv())
  if (r.missing) return { ok: true, skipped: '未找到 python' }
  const j = extractJson(r.stdout)
  if (!j || !j.status) return { ok: true, skipped: 'check_auth 无有效输出' }
  if (j.status === 'SUCCESS') {
    feishuAuthCache = { at: Date.now(), ok: true }
    return { ok: true, envFile: j.env_file || '' }
  }
  if (j.status === 'NEED_AUTH') {
    feishuAuthCache = { at: 0, ok: false }
    return { ok: false, reason: '飞书认证已失效，请点「连接」重新认证', link: j.auth_link || '' }
  }
  // ERROR（网络/依赖等）：不阻断，回退到本地 env + whoami 判定
  return { ok: true, skipped: j.error_message || 'check_auth 失败' }
}
function clearFeishuAuthCache() { feishuAuthCache = { at: 0, ok: false } }

// 单个信息源的「安装 / 认证 / 当前用户」探测
async function whoamiFor(src, opts = {}) {
  // 飞书：先刷新认证（check_auth.py），再注入 skill 落盘的凭据环境做 whoami。
  if (src.id === 'feishu') {
    const gate = await ensureFeishuAuth(!!opts.refreshAuth)
    if (!gate.ok) return { installed: true, authed: false, identity: '', reason: gate.reason }
  }
  const extraEnv = src.id === 'feishu' ? feishuEnv() : null
  const r = await runCli(src.whoami.bin, src.whoami.args, extraEnv)
  if (r.missing) return { installed: false, authed: false, identity: '', reason: '未安装 ' + src.bin }
  if (!r.ok && /not configured|no config|please configure|config init/i.test(r.stderr)) {
    return { installed: true, authed: false, identity: '', reason: src.bin + ' 未配置/未认证' }
  }
  if (src.id === 'feishu') {
    const j = extractJson(r.stdout)
    if (j && j.ok === false) {
      const e = j.error || {}
      const msg = String(e.subtype || e.message || '')
      // 已加载凭据但 token 过期/无效 → 登录失效；未配置 → 未认证。两种都提示去「连接」重新认证。
      const expired = /invalid|expire|token/i.test(msg) || e.code === 20005 || j.identity === 'user'
      return { installed: true, authed: false, identity: '', reason: expired ? '飞书登录已失效，请点「连接」重新认证' : '飞书未认证，请点「连接」完成认证' }
    }
    const root = (j && (j.data || j)) || {}
    // 真实 lark-cli 把用户信息放在 data.user 下（{data:{user:{email,name}}}），旧/假实现是 data 直接带 email。
    const d = root.user || root
    const email = d.email || d.enterprise_email || ''
    const name = d.name || d.en_name || ''
    return { installed: true, authed: !!(email || name), identity: email || name, reason: (email || name) ? '' : '飞书未认证' }
  }
  if (src.id === 'jira') {
    const out = r.stdout.trim()
    const ident = out.split(/\s+/).filter(Boolean)[0] || ''
    if (!r.ok && !ident) return { installed: true, authed: false, identity: '', reason: (r.stderr || 'jira 认证失败').split('\n')[0] }
    return { installed: true, authed: !!ident, identity: ident, reason: ident ? '' : 'jira 认证失败' }
  }
  if (src.id === 'gitlab') {
    // glab --version 只能确认已安装；认证状态读 skill 落盘的 token 文件（真实反映是否已连上）。
    const a = readGitlabAuth()
    if (a.authed) return { installed: true, authed: true, identity: a.identity, reason: '' }
    return { installed: true, authed: false, identity: '', reason: '未认证（点「连接」经 gitlab-cli 完成认证）' }
  }
  // meego
  const j = extractJson(r.stdout)
  if (!j) return { installed: true, authed: false, identity: '', reason: (r.stderr || 'meegle 未认证').split('\n')[0] }
  const email = j.email || j.email_address || ''
  const name = j.name_cn || j.name_en || ''
  return { installed: true, authed: !!(email || name), identity: email || name, reason: (email || name) ? '' : 'meegle 未认证' }
}

async function probeSource(src, opts = {}) {
  const base = await whoamiFor(src, opts)
  const appUser = appUserEmail()
  let connected = false
  let reason = base.reason
  let identity = base.identity
  if (base.installed && base.authed) {
    // 查询式信息源（如 GitLab）：认证成功即视为已连接，身份未必与账号邮箱同名，不做同一人校验。
    if (src.kind === 'query') { connected = true; reason = '' }
    else if (!appUser) { reason = '请先在「账号」登录 NIO 账号以核对身份' }
    else if (sameUser(appUser, base.identity)) { connected = true; reason = '' }
    else { reason = 'CLI 当前用户（' + base.identity + '）与登录用户（' + appUser + '）不一致' }
  } else if (!base.reason) {
    reason = '未连接'
  }
  return {
    id: src.id, name: src.name, skill: src.skill, bin: src.bin, kind: src.kind || 'task',
    installed: base.installed, authed: base.authed || connected, identity,
    appUser, connected, reason
  }
}

async function sources() {
  const list = await Promise.all(SOURCES.map((s) => probeSource(s)))
  return list.map((it) => {
    const src = SOURCES.find((s) => s.id === it.id)
    const win = scanWindow(src.id)
    return {
      ...it,
      checks: checksOf(src, selectedChecks(src)),
      lastCheckedAt: win.last, scanSince: win.since, scanFirst: win.first, scanLabel: scanLabel(win),
      realtime: it.id === 'feishu' ? feishuRealtimeStatus() : null,
      auto: autoCheckStatus()
    }
  })
}

function items() {
  const S = getStore()
  return S.listTasks()
    .filter((t) => {
      if (t.scope !== 'proactive') return false
      return parseMeta(t.meta).proactiveRole === 'item'
    })
    .map((t) => {
      const m = parseMeta(t.meta)
      const steps = Array.isArray(m.actions) && m.actions.length ? m.actions : (Array.isArray(m.steps) ? m.steps : [])
      const stage = m.proactiveStage || 'ready'
      const decision = m.proactiveDecision || ''
      const done = t.status === 'done' || !!m.proactiveDone
      // 三个页签：忽略（用户忽略/自动判定无需处理）、已完成、进行中（含核实中、已采纳待执行）
      const bucket = (decision === 'ignore' || stage === 'dropped') ? 'ignored' : done ? 'done' : 'active'
      return {
        id: t.id, name: t.name, source: m.source || '', summary: m.summary || '',
        steps,
        verify: m.verify || m.evidence || '',
        status: t.status, externalId: m.externalId || '', createdAt: t.created_at,
        decision, stage, bucket, verifyPending: !!m.verifyPending,
        judged: !!m.verifiedAt,
        dropReason: m.dropReason || '', doneAt: m.doneAt || 0, doneResult: m.doneResult || '',
        executeError: m.executeError || '', executing: !!m.executing || executing.has(t.id),
        topicKey: m.topicKey || '', attachCount: Number(m.attachCount) || 0,
        updatedAt: t.updated_at || t.created_at || ''
      }
    })
    // 核实失败且没有任何可展示动作的旧候选继续隐藏，避免把错误堆进「进行中」
    .filter((x) => x.bucket !== 'active' || x.stage === 'ready' || x.stage === 'verifying' || x.stage === 'candidate' || x.decision || (x.steps && x.steps.length))
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
}

// 让某任务显示「红点（未读）」：复用 ui:taskReplyAt / ui:taskRead 机制
function markUnread(taskId) {
  try {
    const S = getStore()
    let m = {}
    try { m = JSON.parse(S.getSetting('ui:taskReplyAt', '{}') || '{}') } catch {}
    m[taskId] = Date.now()
    S.setSetting('ui:taskReplyAt', JSON.stringify(m))
  } catch {}
}

function findItemTask(S, sourceId, externalId) {
  return S.listTasks().find((t) => {
    if (t.scope !== 'proactive') return false
    const m = parseMeta(t.meta)
    return m.proactiveRole === 'item' && m.source === sourceId && m.externalId === externalId
  })
}

// 确定性核心：把结构化待办落成隐藏任务（新建/更新），并点亮红点。可被 check() 复用，也便于直接测试。
function ingest(payload) {
  const S = getStore()
  const sourceId = String((payload && payload.sourceId) || '')
  const src = SOURCES.find((s) => s.id === sourceId)
  if (!src) throw new Error('未知信息源：' + sourceId)
  const list = Array.isArray(payload && payload.items) ? payload.items : []
  const created = []
  const updated = []
  for (const it of list) {
    const externalId = String((it && (it.externalId || it.id)) || '').trim()
    if (!externalId) continue
    const title = String((it && (it.title || it.summary)) || externalId).trim().slice(0, 80) || externalId
    const summary = String((it && it.summary) || '').slice(0, 2000)
    const steps = normalizeSteps(it && it.steps)
    const verify = String((it && it.verify) || '').slice(0, 300)
    const existing = findItemTask(S, sourceId, externalId)
    if (existing) {
      const m = parseMeta(existing.meta)
      // 重新出现（有更新）：清掉上次的采纳/忽略结论，恢复「待确认」并点亮红点；
      // origTitle 记原始标题，供采纳时判断用户是否改过；steps/verify 随数据刷新。
      const nextMeta = { ...m, summary, raw: (it && it.raw) || m.raw || null, origTitle: title, needsConfirm: true, steps, actions: steps, verify, proactiveStage: 'ready' }
      delete nextMeta.proactiveDecision
      delete nextMeta.decidedAt
      delete nextMeta.proactiveDropped
      try {
        S.updateTask(existing.id, { name: title, meta: JSON.stringify(nextMeta) })
      } catch {}
      markUnread(existing.id)
      updated.push(existing.id)
    } else {
      const target = path.join(proactiveDir(), sourceId, slug(externalId))
      let task
      try {
        task = S.createTask({
          name: title, type: 'proactive', scope: 'proactive', status: 'todo', path: target,
          meta: {
            proactiveRole: 'item', source: sourceId, externalId, summary, raw: (it && it.raw) || null,
            needsConfirm: true, origTitle: title, steps, actions: steps, verify, proactiveStage: 'ready'
          }
        })
      } catch (e) {
        continue
      }
      try { fs.mkdirSync(target, { recursive: true }) } catch {}
      markUnread(task.id)
      created.push(task.id)
    }
  }
  return { sourceId, created, updated }
}

function ensureCollector(S, src) {
  const existing = S.listTasks().find((t) => {
    if (t.scope !== 'proactive') return false
    const m = parseMeta(t.meta)
    return m.proactiveRole === 'collector' && m.source === src.id
  })
  if (existing) return existing
  const dir = path.join(proactiveDir(), src.id, '_collector')
  const task = S.createTask({
    name: '主动任务·' + src.name, type: 'proactive', scope: 'proactive', status: 'active', path: dir,
    meta: { proactiveRole: 'collector', source: src.id }
  })
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  return task
}

// 连接（认证）会话任务：每个信息源一个隐藏任务，点「连接」由默认执行体经技能完成安装/认证。
function ensureConnector(S, src) {
  const existing = S.listTasks().find((t) => {
    if (t.scope !== 'proactive') return false
    const m = parseMeta(t.meta)
    return m.proactiveRole === 'connector' && m.source === src.id
  })
  if (existing) return existing
  const dir = path.join(proactiveDir(), src.id, '_connect')
  const task = S.createTask({
    name: '连接·' + src.name, type: 'proactive', scope: 'proactive', status: 'active', path: dir,
    meta: { proactiveRole: 'connector', source: src.id }
  })
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  return task
}

// 各信息源的认证前置与取当前用户的命令（供检查/连接提示词复用）。
function authHintOf(src) {
  if (src.id === 'feishu') return '飞书需先运行 lark-auth-check 的 scripts/check_auth.py（会校验并刷新 token，重写 ~/.magic_skills/lark/.feishu_auth_env；旧版在 ~/.magic_skills/.feishu_auth_env），再加载该 env 文件'
  if (src.id === 'gitlab') return 'GitLab 需先运行 gitlab-cli 的 scripts/check_auth.py 并 source ~/.magic_skills/gitlab/.gitlab_auth_env'
  return ''
}
function whoOf(src) {
  if (src.id === 'jira') return 'jira me'
  if (src.id === 'meego') return 'meegle user me'
  if (src.id === 'gitlab') return 'glab api user'
  return 'lark-cli contact +get-user'
}

// 连接认证提示词：让默认执行体按对应 skill 安装/认证，再取当前用户与 App 登录用户比对，
// 最后单独一行输出机器可读结论（便于主进程判定是否连接成功）。
function connectPrompt(src, appUser) {
  const cmp = appUser
    ? `App 当前登录用户邮箱为 ${appUser}，请判断 CLI 当前用户是否与之为同一人（飞书/飞书项目比邮箱，Jira 比邮箱前缀/账号名）。`
    : 'App 当前未登录 NIO 账号，无法核对身份；仍请完成认证并给出 CLI 当前用户身份。'
  const who = whoOf(src)
  const hint = authHintOf(src)
  return `请帮我在本机完成「${src.name}」的连接认证，只做安装/认证与身份核对，严禁执行任何业务写操作。\n` +
    `1) 使用 ${src.skill} skill 检查依赖 CLI（${src.bin}）是否已安装、是否已认证；未安装则按 skill 指引安装，未认证则按 skill 指引完成认证` +
    `（${hint ? hint + '；' : ''}会引导我打开授权链接/浏览器，或在需要时提示我提供凭据）。\n` +
    `2) 认证通过后，运行 \`${who}\` 获取 CLI 当前用户身份。\n` +
    `3) ${cmp}\n` +
    `4) 完成后，把结论单独作为最后一行输出（这一行必须是独立的机器可读行）：\n` +
    `   同一人 → @@PROACTIVE_CONNECT: ok <CLI 当前用户身份，如邮箱>\n` +
    `   否则   → @@PROACTIVE_CONNECT: fail <不超过 80 字的简短原因>\n`
}

// 点「连接」：只做准备——校验、确保隐藏的连接任务与会话，返回给前端弹窗订阅。
// 真正的认证回合在弹窗订阅好事件后再由 connectStart 启动，避免错过早期流。
function connect(payload) {
  const sourceId = payload && payload.sourceId
  const src = SOURCES.find((s) => s.id === sourceId)
  if (!src) return Promise.reject(new Error('未知信息源：' + sourceId))
  if (connecting.has(src.id)) return Promise.reject(new Error('该信息源正在连接中，请稍候'))
  const S = getStore()
  const task = ensureConnector(S, src)
  const session = S.ensureSession(task.id)
  return Promise.resolve({ sourceId: src.id, taskId: task.id, sessionId: session.id })
}

// 启动认证回合：前端弹窗已订阅 chat 事件后调用；回合结束后由前端重新探测 sources() 判定是否已连接。
function connectStart(payload) {
  const sourceId = payload && payload.sourceId
  const src = SOURCES.find((s) => s.id === sourceId)
  if (!src) return Promise.reject(new Error('未知信息源：' + sourceId))
  if (connecting.has(src.id)) return Promise.reject(new Error('该信息源正在连接中，请稍候'))
  const appUser = appUserEmail()
  const taskId = payload.taskId
  const sessionId = payload.sessionId
  if (!taskId || !sessionId) return Promise.reject(new Error('连接会话缺失'))
  connecting.add(src.id)
  const run = chat.send({
    taskId, sessionId, text: connectPrompt(src, appUser),
    onFinish: () => {
      connecting.delete(src.id)
      // 认证完成/失败后清掉飞书探针缓存，下次 sources()/检查立刻重新跑 check_auth.py
      if (src.id === 'feishu') {
        clearFeishuAuthCache()
        rtSelfId = ''
        ensureFeishuRealtime()
      }
    }
  })
  return run.then((r) => ({ sourceId: src.id, taskId, sessionId, runId: r && r.runId }))
}

// 手动关闭弹窗：停止仍在进行的认证回合并释放连接锁（onFinish 未必及时触发兜底）。
function connectCancel(payload) {
  const sourceId = payload && payload.sourceId
  if (sourceId) connecting.delete(sourceId)
  if (sourceId === 'feishu') clearFeishuAuthCache()
  if (payload && payload.runId) { try { chat.stop(payload.runId) } catch {} }
  return { ok: true }
}

// 执行回合提示词：确认后由执行体（可写操作）按方案真正做完，最后输出机器可读结论。
function executionPrompt(t, m) {
  const actions = (Array.isArray(m.actions) && m.actions.length ? m.actions : (Array.isArray(m.steps) ? m.steps : []))
  const steps = actions.length
    ? actions.map((s, i) => `${i + 1}. ${s}`).join('\n')
    : '（无预设动作；请以本会话中已核实并确认的方案为准。）'
  return `现在执行这个主动待办，使用对应 skill（经其 CLI）真正完成它；本轮允许写操作（发送消息、评论、修改/流转、开通权限等）。\n` +
    `待办：${t.name}\n来源：${m.source || ''}\n` +
    (m.summary ? `背景：${m.summary}\n` : '') +
    (m.verify ? `核实依据：${m.verify}\n` : '') +
    `执行动作（逐条执行）：\n${steps}\n\n` +
    `要求：\n` +
    `- 严格按上面的动作执行；缺少必要信息时先问我，不要臆造；\n` +
    `- 全部完成后，把最终结果单独作为最后一行输出机器可读标记：@@PROACTIVE_DONE: ok <不超过 80 字的简要结果>\n` +
    `- 确实无法完成时，最后一行输出：@@PROACTIVE_DONE: fail <不超过 80 字的原因>`
}

// 从执行体最后一条回复里解析执行结论（要求标记位于独立行）。
function parseDoneMarker(text) {
  const lines = String(text || '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const mm = lines[i].trim().match(/^@@PROACTIVE_DONE:\s*(ok|fail)\s*(.*)$/i)
    if (mm) return { ok: mm[1].toLowerCase() === 'ok', detail: (mm[2] || '').trim() }
  }
  return null
}

// 确认即执行：记录采纳（执行即认可）+ 在该待办会话里跑执行回合；成功则把待办标记完成。
function execute(payload) {
  const S = getStore()
  const taskId = payload && payload.taskId
  if (!taskId) return Promise.reject(new Error('缺少待办 ID'))
  const t = S.listTasks().find((x) => x.id === taskId)
  if (!t || t.scope !== 'proactive') return Promise.reject(new Error('待办不存在'))
  const m = parseMeta(t.meta)
  if (m.proactiveRole !== 'item') return Promise.reject(new Error('不是待办项'))
  if (m.proactiveStage === 'dropped') return Promise.reject(new Error('该事项已核实为无需处理'))
  if (m.proactiveStage === 'verifying' || m.proactiveStage === 'candidate') return Promise.reject(new Error('该事项正在核实，请稍候'))
  if (executing.has(t.id)) return Promise.reject(new Error('该待办正在执行中'))
  applyDecision(t, 'adopt')
  const session = S.ensureSession(t.id)
  executing.add(t.id)
  try {
    const fresh = S.getTask(t.id) || t
    const fm = parseMeta(fresh.meta)
    S.updateTask(t.id, { meta: JSON.stringify({ ...fm, executing: true, executeStartedAt: Date.now() }) })
  } catch {}
  const run = chat.send({
    taskId: t.id, sessionId: session.id, text: executionPrompt(t, m),
    onFinish: ({ status }) => {
      executing.delete(t.id)
      execRuns.delete(t.id)
      try {
        const msgs = S.listMessages(t.id, session.id) || []
        const last = [...msgs].reverse().find((x) => x.role === 'assistant' && String(x.content || '').trim() && x.kind !== 'aux')
        const dm = last ? parseDoneMarker(String(last.content)) : null
        const cur = S.listTasks().find((x) => x.id === t.id) || t
        const cm = parseMeta(cur.meta)
        delete cm.executing
        delete cm.executeStartedAt
        // 明确 fail 或回合本身失败：留在「进行中」，记录原因；其余成功收尾即算完成
        if (status !== 'done' || (dm && !dm.ok)) {
          const reason = dm && !dm.ok ? dm.detail : (status !== 'done' ? '执行回合未完成' : '')
          S.updateTask(t.id, { meta: JSON.stringify({ ...cm, executeError: reason || '执行失败', lastExecAt: Date.now() }) })
          return
        }
        const nextDone = { ...cm, proactiveDone: true, doneAt: Date.now(), doneResult: (dm && dm.detail) || '' }
        delete nextDone.executeError
        S.updateTask(t.id, { status: 'done', meta: JSON.stringify(nextDone) })
      } catch (e) {
        // 收尾异常也要清掉 executing，避免界面永远停在「执行中」
        try {
          const cur = S.listTasks().find((x) => x.id === t.id) || t
          const cm = parseMeta(cur.meta)
          delete cm.executing
          delete cm.executeStartedAt
          S.updateTask(t.id, { meta: JSON.stringify({ ...cm, executeError: '执行收尾失败：' + ((e && e.message) || e) }) })
        } catch {}
      }
      // 执行完成/失败后刷新主动任务列表上的「执行中」状态
      try { emitCheck({ phase: 'exec-done', taskId: t.id }) } catch {}
    }
  })
  if (run && typeof run.then === 'function') {
    run.then((r) => { if (r && r.runId) execRuns.set(t.id, r.runId) }).catch(() => {})
  }
  return run.then((r) => ({ taskId: t.id, sessionId: session.id, runId: r && r.runId }))
}

// ---- 两阶段检查：候选落库 + 逐点后台核实 ----
function normalizeCandidate(it) {
  const o = it && typeof it === 'object' ? it : {}
  const externalId = String(o.externalId || o.id || '').trim()
  if (!externalId) return null
  return {
    externalId,
    title: String(o.title || o.summary || externalId).trim().slice(0, 80) || externalId,
    summary: String(o.summary || o.hint || '').slice(0, 2000),
    hint: String(o.hint || '').slice(0, 500),
    refs: o.refs != null ? o.refs : (o.raw != null ? o.raw : null),
    // 同一会话/工单/话题的稳定标识：新消息不再新建待办，而是接回原任务继续核实
    topicKey: String(o.topicKey || o.topic_key || '').trim()
  }
}

// 粗筛结果落成隐藏候选任务；user 已决定的旧项不自动翻回。
// 飞书统一用 chat + thread（无 thread 用首条消息）做话题键，保证实时监听和 30 分钟粗筛
// 对同一条会话算出同一个值，不依赖模型自由发挥的 topicKey。
function canonicalTopicKey(src, c) {
  if (src.id === 'feishu' && c.refs && typeof c.refs === 'object') {
    const chat = String(c.refs.chatId || c.refs.chat_id || '')
    if (chat) {
      const isP2p = String(c.refs.chatType || c.refs.chat_type || '') === 'p2p'
      const thread = String(c.refs.threadId || c.refs.thread_id || c.refs.rootId || c.refs.root_id || '')
      const mid = String(c.refs.messageId || c.refs.message_id || '')
      return 'feishu:' + chat + (isP2p ? '' : thread ? ':thread:' + thread : mid ? ':msg:' + mid : '')
    }
  }
  return c.topicKey || ''
}

function upsertCandidate(S, src, it, agentId) {
  const c = normalizeCandidate(it)
  if (!c) return null
  c.topicKey = canonicalTopicKey(src, c)
  // 飞书：实时监听和 30 分钟粗筛可能用不同的 externalId 描述同一条消息，
  // 用 refs.messageId 再兜一层去重，避免同一个 @ 反复出现。
  if (src.id === 'feishu' && c.refs) {
    const mid = String(c.refs.messageId || c.refs.message_id || '')
    if (mid) {
      const dup = S.listTasks().find((t) => {
        if (t.scope !== 'proactive') return false
        const m = parseMeta(t.meta)
        if (m.proactiveRole !== 'item' || m.source !== 'feishu' || !m.refs) return false
        return String(m.refs.messageId || m.refs.message_id || '') === mid
      })
      if (dup) return { taskId: dup.id, skipped: true }
    }
  }
  const existing = findItemTask(S, src.id, c.externalId)
  if (existing) {
    const m = parseMeta(existing.meta)
    if (m.proactiveDecision || existing.status === 'done') return { taskId: existing.id, skipped: true }
    const nextMeta = {
      ...m, summary: c.summary || c.hint || m.summary || '', hint: c.hint, refs: c.refs,
      candidateAt: Date.now(), needsConfirm: false, origTitle: c.title,
      topicKey: c.topicKey || m.topicKey || ''
    }
    if (!m.proactiveStage || m.proactiveStage === 'ready') {
      // 已展示的动作先保留，后台核实完成后再覆盖/隐藏
      nextMeta.proactiveStage = 'ready'
      nextMeta.verifyPending = true
    } else {
      nextMeta.proactiveStage = 'verifying'
      delete nextMeta.verifyPending
    }
    try { S.updateTask(existing.id, { name: c.title || existing.name, meta: JSON.stringify(nextMeta) }) } catch {}
    return { taskId: existing.id, updated: true }
  }
  // 同一话题的新内容不新建待办：接回原来的活动任务，沿用同一会话继续核实。
  if (c.topicKey) {
    const topicTask = S.listTasks().find((t) => {
      if (t.scope !== 'proactive') return false
      const m = parseMeta(t.meta)
      if (m.proactiveRole !== 'item' || m.source !== src.id) return false
      if ((m.topicKey || '') !== c.topicKey) return false
      return true
    })
    if (topicTask) {
      const tm = parseMeta(topicTask.meta)
      if (tm.proactiveDecision || topicTask.status === 'done' || tm.proactiveStage === 'dropped') {
        return { taskId: topicTask.id, skipped: true }
      }
      const next = {
        ...tm,
        // 会话里保留完整上下文；这里用最新一条线索，核实器会在同一会话里继续往下判断
        summary: c.summary || c.hint || tm.summary || '',
        hint: c.hint || tm.hint || '',
        refs: c.refs || tm.refs,
        candidateAt: Date.now(),
        topicKey: c.topicKey,
        attachCount: (Number(tm.attachCount) || 0) + 1,
        lastAttachAt: Date.now(),
        needsConfirm: false
      }
      if (!tm.proactiveStage || tm.proactiveStage === 'ready') {
        next.proactiveStage = 'ready'
        next.verifyPending = true
      } else {
        next.proactiveStage = 'verifying'
        delete next.verifyPending
      }
      try { S.updateTask(topicTask.id, { meta: JSON.stringify(next) }) } catch {}
      return { taskId: topicTask.id, updated: true, attached: true }
    }
  }
  const target = path.join(proactiveDir(), src.id, slug(c.externalId))
  let task
  try {
    task = S.createTask({
      name: c.title, type: 'proactive', scope: 'proactive', status: 'todo', path: target,
      agentId: agentId || undefined,
      meta: {
        proactiveRole: 'item', source: src.id, externalId: c.externalId,
        summary: c.summary || c.hint || '', hint: c.hint, refs: c.refs, origTitle: c.title,
        topicKey: c.topicKey || '', needsConfirm: false, proactiveStage: 'verifying', candidateAt: Date.now()
      }
    })
  } catch { return null }
  try { fs.mkdirSync(target, { recursive: true }) } catch {}
  return { taskId: task && task.id, created: true }
}

function verifyPrompt(src, task, m) {
  const me = appUserEmail() || '当前用户'
  const hint = authHintOf(src)
  const refs = m.refs != null ? String(JSON.stringify(m.refs)).slice(0, 2000) : ''
  return `你是主动任务的「逐点核实器」。判断这个候选事项是否真的需要我（${me}）本人处理；只做只读核实，严禁任何写操作（不发送消息、不评论、不修改/流转）。\n` +
    (hint ? `认证：${hint}\n` : '') +
    `来源：${src.name}（skill: ${src.skill}）\n` +
    `候选：${task.name}\n` +
    (m.summary ? `初始线索：${m.summary}\n` : '') +
    (m.hint ? `分类提示：${m.hint}\n` : '') +
    (refs ? `候选引用：${refs}\n` : '') +
    `请用 ${src.skill} skill（经其 CLI）拉取该事项的完整上下文（消息线程/群成员/工单详情/评论/当前状态等），核实：\n` +
    `1) 是否已经解决、已由他人处理、或只是通知/噪音？\n` +
    `2) 是否确实需要我本人操作（回复/评审/流转/开通权限等）？\n` +
    `3) 若需要，收集执行所需的全部信息（回给谁、在哪个会话/工单、具体内容、必要参数）。\n` +
    `只输出一个 JSON 对象（放在代码块中，不要其它文字）：\n` +
    `{"decision":"drop"|"action","reason":"不超过120字，为什么","evidence":"一句话说明你核实了哪些信息","actions":["动作1","动作2"]}\n` +
    `要求：\n` +
    `- decision=drop 时 actions 为空数组；\n` +
    `- decision=action 时 actions 为 2~6 条**可直接执行的动作**（每条以动词开头：回复/评论/流转/开通/创建…，写清对象和内容），不要写分析、原因或“先确认”；\n` +
    `- 动作要基于你实际拉取到的数据；缺信息时不要编造，把需要补充的信息写进 evidence/reason。`
}

function parseVerifyJson(text) {
  const s = String(text || '')
  const a = s.indexOf('{'), b = s.lastIndexOf('}')
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)) } catch {} }
  return null
}

function updateVerifyResult(taskId, decision, data, err) {
  const S = getStore()
  const t = S.getTask(taskId)
  if (!t) return
  const m = parseMeta(t.meta)
  // 核实期间用户已处理/忽略/完成：不再覆盖
  if (t.status === 'done' || m.proactiveDecision) return
  if (decision === 'drop') {
    const next = {
      ...m, proactiveStage: 'dropped', proactiveDropped: true, needsConfirm: false,
      dropReason: String((data && (data.reason || data.evidence)) || '').slice(0, 500), verifiedAt: Date.now()
    }
    delete next.verifyPending
    try { S.updateTask(t.id, { meta: JSON.stringify(next) }) } catch {}
    clearTaskUnread(t.id)
    emitCheck({ phase: 'verify-done', sourceId: m.source || '', taskId: t.id, name: t.name, decision: 'drop' })
    return
  }
  if (decision === 'action') {
    const actions = normalizeSteps(data && data.actions)
    const prev = normalizeSteps(Array.isArray(m.actions) && m.actions.length ? m.actions : m.steps)
    // 定时复查时动作没变就不重新点亮红点；有新数据导致动作变化才提醒用户
    const changed = JSON.stringify(prev) !== JSON.stringify(actions)
    const next = {
      ...m, proactiveStage: 'ready', needsConfirm: true, origTitle: t.name,
      summary: String((data && data.reason) || m.summary || '').slice(0, 2000),
      verify: String((data && data.evidence) || '').slice(0, 500),
      evidence: String((data && data.evidence) || '').slice(0, 2000),
      steps: actions, actions, verifiedAt: Date.now()
    }
    if (changed) next.changedAt = Date.now()
    delete next.verifyPending
    delete next.proactiveDecision
    delete next.decidedAt
    delete next.proactiveDropped
    try { S.updateTask(t.id, { meta: JSON.stringify(next) }) } catch {}
    if (changed) markUnread(t.id)
    emitCheck({ phase: 'verify-done', sourceId: m.source || '', taskId: t.id, name: t.name, decision: 'action', changed })
    return
  }
  // 解析失败/超时/出错：新候选保持隐藏；已在展示的旧动作保留
  const keepReady = m.proactiveStage === 'ready' || (Array.isArray(m.actions) && m.actions.length)
  const next = {
    ...m, proactiveStage: keepReady ? 'ready' : 'error',
    verifyError: String(err || '核实失败').slice(0, 500), verifiedAt: Date.now()
  }
  delete next.verifyPending
  try { S.updateTask(t.id, { meta: JSON.stringify(next) }) } catch {}
  emitCheck({ phase: 'verify-done', sourceId: m.source || '', taskId: t.id, name: t.name, decision: 'error', error: next.verifyError })
}

async function verifyCandidate(taskId) {
  if (isPaused()) return
  const S = getStore()
  const t = S.getTask(taskId)
  if (!t) return
  const m = parseMeta(t.meta)
  if (m.proactiveRole !== 'item' || m.proactiveDecision || t.status === 'done') return
  const src = SOURCES.find((s) => s.id === m.source)
  if (!src) return
  const session = S.ensureSession(t.id)
  emitCheck({ phase: 'verify-start', sourceId: src.id, taskId: t.id, name: t.name })
  let runId = ''
  const round = await new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let sendErr = ''
    let timer = null
    const finish = (v) => { if (!settled) { settled = true; if (timer) { clearTimeout(timer); timer = null } resolve(v) } }
    timer = setTimeout(() => {
      timedOut = true
      finish({ timeout: true })
      try { if (runId) chat.stop(runId) } catch {}
    }, VERIFY_TIMEOUT_MS)
    try {
      const p = chat.send({
        taskId: t.id, sessionId: session.id, text: verifyPrompt(src, t, m),
        onFinish: ({ status }) => {
          if (status !== 'done') return finish({ ok: false })
          try {
            const msgs = S.listMessages(t.id, session.id) || []
            const last = [...msgs].reverse().find((x) => x.role === 'assistant' && String(x.content || '').trim() && x.kind !== 'aux')
            finish({ ok: true, text: last ? String(last.content) : '' })
          } catch { finish({ ok: true, text: '' }) }
        }
      })
      if (p && typeof p.then === 'function') {
        p.then((r) => {
          runId = r && r.runId
          if (runId) verifyRuns.set(t.id, runId)
          if (isPaused() && runId) { try { chat.stop(runId) } catch {} }
          if (timedOut && runId) { try { chat.stop(runId) } catch {} }
        }).catch(() => {})
      } else if (p && p.runId) {
        runId = p.runId
        verifyRuns.set(t.id, runId)
      }
    } catch (e) { sendErr = (e && e.message) || String(e); finish({ ok: false, error: sendErr }) }
  })
  verifyRuns.delete(t.id)
  // 暂停导致的中止：保留「待核实」，恢复后继续，不记为错误
  if (isPaused()) {
    try {
      const cur = S.getTask(t.id)
      const mm = parseMeta(cur && cur.meta)
      if (cur && mm.proactiveRole === 'item' && !mm.proactiveDecision) {
        const next = { ...mm, proactiveStage: 'candidate', verifyPending: true }
        delete next.verifyError
        S.updateTask(t.id, { meta: JSON.stringify(next) })
      }
    } catch {}
    return
  }
  if (round.timeout) { updateVerifyResult(t.id, 'error', null, '核实超时已中止'); return }
  if (!round.ok) {
    let detail = round.error || ''
    try {
      const rs = S.listRuns(t.id) || []
      const last = rs.length ? rs[rs.length - 1] : null
      if (last && last.error) detail = String(last.error)
    } catch {}
    updateVerifyResult(t.id, 'error', null, '核实回合失败' + (detail ? '：' + detail : ''))
    return
  }
  const j = parseVerifyJson(round.text)
  if (!j) { updateVerifyResult(t.id, 'error', null, '核实结果不是有效 JSON'); return }
  const decision = String(j.decision || '').toLowerCase()
  if (decision === 'drop' || decision === 'no_action' || decision === 'noaction') return updateVerifyResult(t.id, 'drop', j)
  if (decision === 'action' || decision === 'need_action' || decision === 'needaction') return updateVerifyResult(t.id, 'action', j)
  updateVerifyResult(t.id, 'error', null, '未知核实结论：' + decision)
}

function enqueueVerify(taskId) {
  if (!taskId) return false
  if (isPaused()) return false
  // 同一待办正在核实：记一笔，等本轮结束再补一轮，避免新 attach 的内容被吞掉
  if (verifyingIds.has(taskId)) { verifyAgain.add(taskId); return false }
  verifyingIds.add(taskId)
  verifyQueue.push(taskId)
  pumpVerify()
  return true
}
function pumpVerify() {
  while (verifyActive < VERIFY_CONCURRENCY && verifyQueue.length) {
    const id = verifyQueue.shift()
    verifyActive++
    verifyCandidate(id)
      .catch(() => {})
      .finally(() => {
        verifyActive--
        verifyingIds.delete(id)
        if (verifyAgain.delete(id)) enqueueVerify(id)
        pumpVerify()
      })
  }
}
function resumeVerifications() {
  if (isPaused()) return
  const S = getStore()
  for (const t of S.listTasks()) {
    if (t.scope !== 'proactive') continue
    const m = parseMeta(t.meta)
    if (m.proactiveRole !== 'item' || m.proactiveDecision || t.status === 'done') continue
    if (m.proactiveStage === 'verifying' || m.proactiveStage === 'candidate' || m.verifyPending) {
      try { enqueueVerify(t.id) } catch {}
    }
  }
}

// 上次进程在执行中退出：清掉持久化的 executing 标记，前端改为「执行失败/可重试」
function recoverStaleExecuting() {
  const S = getStore()
  for (const t of S.listTasks()) {
    if (t.scope !== 'proactive') continue
    const m = parseMeta(t.meta)
    if (m.proactiveRole !== 'item' || !m.executing) continue
    const next = { ...m, executeError: '上次执行被中断，可点「重试执行」', lastExecAt: Date.now() }
    delete next.executing
    delete next.executeStartedAt
    delete next.proactiveDone
    try { S.updateTask(t.id, { meta: JSON.stringify(next) }) } catch {}
  }
}

// 每次粗筛拉完数据后，对仍然「进行中」的旧待办做一次复核：
// 新数据可能让原方案已失效/已被别人处理/动作需要调整。动作没变不会重新点亮红点。
const REVERIFY_MIN_MS = 10 * 60 * 1000
const MAX_REVERIFY = 10
function reverifyActiveItems(srcId) {
  const S = getStore()
  const now = Date.now()
  let n = 0
  const candidates = S.listTasks()
    .filter((t) => {
      if (t.scope !== 'proactive') return false
      const m = parseMeta(t.meta)
      if (m.proactiveRole !== 'item' || m.source !== srcId) return false
      if (m.proactiveDecision || t.status === 'done' || m.proactiveStage === 'dropped') return false
      // 正在核实/已排队的不重复入队
      if (m.verifyPending || m.proactiveStage === 'verifying' || m.proactiveStage === 'candidate') return false
      // 只复核真正经过核实流程的旧项；刚核实过的不重复打模型
      if (!m.verifiedAt) return false
      if (now - Number(m.verifiedAt) < REVERIFY_MIN_MS) return false
      return true
    })
    .sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')))
  for (const t of candidates) {
    if (n >= MAX_REVERIFY) break
    if (enqueueVerify(t.id)) n++
  }
  return n
}

// ---- 飞书实时 @：event consume 只支持 bot/租户 token，当前 SSO 只有 user token；
// 因此用 +messages-search --is-at-me 每 30s 轮询新消息。命中后不直接展示，
// 仍走两阶段（候选 → 逐点核实 → 只有需要动作的才出现）。
let rtTimer = null
let rtInFlight = false
let rtSelfId = ''
let rtStatus = { ok: null, message: '未启动', at: 0 }
let rtBackoffMs = 0
let rtTriggerTimer = null
let rtLastTriggerAt = 0
// 搜索消息接口限流 100 次/分钟（应用+租户维度）；默认每分钟拉一次，另加随机抖动避免多客户端同一秒扎堆。
const RT_INTERVAL = Math.max(10000, Number(process.env.ZZWORK_PROACTIVE_RT_MS) || 60000)
const RT_JITTER_MS = 8000
// 通知触发也要限速：飞书普通消息也会弹通知，不能每条都打一次搜索接口。
const RT_TRIGGER_COOLDOWN_MS = 15000
// 搜索按消息创建时间过滤，索引可能延迟：每次向前多扫 60 秒，靠 message_id 去重。
const RT_OVERLAP_MS = 60000

// 全量自动检查：每 30 分钟把已连接、已勾选的信息源粗筛一遍，发现候选后仍走逐点核实。
// 时间戳持久化：应用重启后若已过期，1 分钟内补跑；从未跑过则等一个完整周期，避免一启动就做 30 天首扫。
const AUTO_CHECK_MS = Math.max(5 * 60 * 1000, Number(process.env.ZZWORK_PROACTIVE_AUTO_MS) || 30 * 60 * 1000)
const AUTO_LAST_KEY = 'proactive:lastAutoCheck'
const AUTO_NEXT_KEY = 'proactive:autoNext'
let autoTimer = null
let autoRunning = false
let autoNextAt = 0
let autoLastAt = 0

function autoCheckStatus() {
  const paused = isPaused()
  return {
    enabled: process.env.ZZWORK_PROACTIVE_AUTO_DISABLE !== '1' && !paused,
    paused,
    intervalMs: AUTO_CHECK_MS,
    lastAt: autoLastAt,
    nextAt: autoNextAt,
    running: autoRunning
  }
}

function scheduleAutoCheck(delay) {
  if (process.env.ZZWORK_PROACTIVE_AUTO_DISABLE === '1') return
  if (isPaused()) { autoNextAt = 0; return }
  if (autoTimer) return
  let wait = delay
  if (wait == null) {
    const now = Date.now()
    const S = getStore()
    const last = Number(S.getSetting(AUTO_LAST_KEY, '') || 0) || 0
    autoLastAt = last
    if (last) {
      wait = Math.min(AUTO_CHECK_MS, Math.max(60 * 1000, AUTO_CHECK_MS - (now - last)))
    } else {
      // 还没跑过：把“下一次”持久化，频繁重启也不会把 30 分钟周期一直往后推
      const storedNext = Number(S.getSetting(AUTO_NEXT_KEY, '') || 0) || 0
      wait = storedNext ? Math.max(60 * 1000, storedNext - now) : AUTO_CHECK_MS
    }
  }
  autoNextAt = Date.now() + wait
  try { getStore().setSetting(AUTO_NEXT_KEY, String(autoNextAt)) } catch {}
  autoTimer = setTimeout(runAutoCheck, wait)
  try { autoTimer.unref && autoTimer.unref() } catch {}
}

async function runAutoCheck() {
  autoTimer = null
  autoNextAt = 0
  if (process.env.ZZWORK_PROACTIVE_AUTO_DISABLE === '1') return
  if (isPaused()) return
  if (autoRunning) { scheduleAutoCheck(5 * 60 * 1000); return }
  // 用户手动检查还没跑完：5 分钟后再试，避免同一时间堆两轮模型侦察
  if (inflight.size) { scheduleAutoCheck(5 * 60 * 1000); return }
  try { getStore().setSetting(AUTO_NEXT_KEY, '') } catch {}
  autoRunning = true
  try {
    await check({ auto: true })
  } catch {}
  finally {
    autoRunning = false
    autoLastAt = Date.now()
    try { getStore().setSetting(AUTO_LAST_KEY, String(autoLastAt)) } catch {}
    scheduleAutoCheck()
  }
}

function feishuRealtimeStatus() {
  return { ...rtStatus, intervalMs: RT_INTERVAL, trigger: notifyWatch.status() }
}

// 飞书桌面通知只是一根“该去查一下”的引线：不读通知内容，立刻跑一遍官方搜索接口。
function triggerFeishuRealtime() {
  if (isPaused()) return
  if (process.env.ZZWORK_PROACTIVE_NOTIFY_TRIGGER === '0') return
  if (rtBackoffMs > 0) return
  if (rtTriggerTimer) return
  const wait = Math.max(0, RT_TRIGGER_COOLDOWN_MS - (Date.now() - rtLastTriggerAt))
  rtTriggerTimer = setTimeout(async () => {
    rtTriggerTimer = null
    rtLastTriggerAt = Date.now()
    try { await feishuRealtimeTick() } catch {}
  }, wait)
}

function notifyFeishuAt(cand, count) {
  if (process.env.ZZWORK_PROACTIVE_NOTIFY === '0') return
  try {
    const { Notification } = require('electron')
    if (!Notification || !Notification.isSupported()) return
    const refs = (cand && cand.refs) || {}
    const where = [refs.chatName, refs.sender].filter(Boolean).join(' · ')
    const n = new Notification({
      title: count > 1 ? `飞书有 ${count} 条 @你` : '飞书有人 @你',
      body: (where ? where + '：' : '') + '有新消息，正在后台核实是否需要你处理'
    })
    n.show()
  } catch {}
}

function larkBins() {
  const home = os.homedir()
  const list = process.platform === 'win32'
    ? ['lark-cli.cmd', 'lark-cli']
    : ['lark-cli', path.join(home, '.local/bin/lark-cli'), path.join(home, '.local/node/bin/lark-cli'), path.join(home, '.npm-global/bin/lark-cli')]
  return [...new Set(list)]
}
function runLark(args, extraEnv, timeout = 30000) {
  const opt = {
    timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024, shell: process.platform === 'win32',
    env: { ...process.env, ...(extraEnv || {}) }
  }
  const tryBin = (i) => new Promise((resolve) => {
    if (i >= larkBins().length) return resolve({ ok: false, missing: true, stdout: '', stderr: 'lark-cli not found' })
    execFile(larkBins()[i], args, opt, (err, stdout, stderr) => {
      if (err && /ENOENT/.test(err.message || '')) return resolve(tryBin(i + 1))
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
  return tryBin(0)
}
function plainText(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ').trim()
}
async function feishuSelfOpenId(env) {
  if (rtSelfId) return rtSelfId
  try {
    const r = await runLark(['contact', '+get-user', '--format', 'json', '--as', 'user'], env, 15000)
    const j = extractJson(r.stdout)
    const u = (j && (j.data && (j.data.user || j.data) || j.user || j)) || {}
    rtSelfId = String(u.open_id || u.openid || '')
  } catch {}
  return rtSelfId
}

function isoLark(ms) {
  // CLI/开放平台只接受秒级 ISO 8601；toISOString() 的毫秒 + Z 会触发 field validation failed
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, '+00:00')
}

async function feishuRealtimeTick() {
  if (isPaused()) { rtStatus = { ok: null, message: '已暂停', at: Date.now() }; return }
  if (rtInFlight) return
  rtInFlight = true
  const S = getStore()
  const src = SOURCES.find((s) => s.id === 'feishu')
  try {
    const env = feishuEnv()
    if (!Object.keys(env).length) {
      rtStatus = { ok: false, message: '实时监听暂停：飞书未认证', at: Date.now() }
      return
    }
    const now = Date.now()
    const stored = Number(S.getSetting('proactive:rt:feishu:cursor', '') || 0)
    // 从上次游标再往前多扫 60 秒：消息搜索按创建时间过滤，客户端通知/索引可能晚于消息本身，
    // 留出重叠窗口避免“通知先到、搜索还查不到”时把游标推过头；重复项按 message_id 去重。
    const base = Math.max(stored || 0, now - 2 * 60 * 1000)
    let startMs = Math.max(0, base - RT_OVERLAP_MS)
    if (startMs >= now) startMs = now - RT_OVERLAP_MS
    const r = await runLark([
      'im', '+messages-search', '--is-at-me',
      '--start', isoLark(startMs), '--end', isoLark(now),
      '--page-size', '50', '--no-reactions', '--format', 'json', '--as', 'user'
    ], env, 30000)
    const j = extractJson(r.stdout)
    if (!j || j.ok === false) {
      const msg = (j && j.error && (j.error.message || j.error.subtype)) || (r.stderr || '').slice(0, 200) || '消息搜索失败'
      const limited = /99991400|rate.?limit|frequency|too many|频率/i.test(msg)
      if (limited) rtBackoffMs = Math.min(Math.max(rtBackoffMs * 2, 60000), 10 * 60 * 1000)
      const waitSec = Math.round((RT_INTERVAL + rtBackoffMs) / 1000)
      rtStatus = {
        ok: false,
        message: '实时监听失败：' + msg + (limited ? `（${waitSec} 秒后重试）` : ''),
        at: Date.now()
      }
      // token 可能过期：下一次探测/检查会刷新；这里不主动打断轮询
      return
    }
    rtBackoffMs = 0
    const self = await feishuSelfOpenId(env)
    if (!self) {
      rtStatus = { ok: false, message: '实时监听失败：无法确认当前用户身份', at: Date.now() }
      return
    }
    // 等待 API 期间用户可能已暂停：不要再用刚拿到的数据落新待办
    if (isPaused()) return
    const msgs = (j.data && Array.isArray(j.data.messages)) ? j.data.messages : []
    const collector = ensureCollector(S, src)
    let created = 0, found = 0, lastCand = null
    for (const m of msgs) {
      const mid = String((m && m.message_id) || '')
      if (!mid) continue
      const senderId = String((m.sender && (m.sender.open_id || m.sender.id)) || '')
      if (senderId === self) continue
      const mentions = Array.isArray(m.mentions) ? m.mentions : []
      // messages-search 的 --is-at-me 是粗筛：@所有人、只 @ 别人的消息、卡片通知都会命中。
      // 唯一可靠标志是 mentions 里出现自己的 open_id；@所有人 按现有产品选择继续忽略。
      if (!mentions.some((x) => x && x.id === self)) continue
      const content = plainText(m.content)
      const ext = 'feishu:msg:' + mid
      if (findItemTask(S, 'feishu', ext)) continue
      found++
      const title = content.slice(0, 60) || ('飞书@我 · ' + String(m.chat_name || ''))
      const chatId = String(m.chat_id || '')
      const threadId = String(m.thread_id || m.root_id || '')
      const topicKey = chatId
        ? ('feishu:' + chatId + (m.chat_type === 'p2p' ? '' : threadId ? ':thread:' + threadId : ':msg:' + mid))
        : ''
      const cand = {
        externalId: ext,
        title,
        summary: content.slice(0, 1000),
        hint: '实时监听：' + (m.chat_type === 'p2p' ? '私聊' : '群消息@我'),
        topicKey,
        refs: {
          messageId: mid, chatId: m.chat_id || '', chatName: m.chat_name || '', chatType: m.chat_type || '',
          threadId, sender: m.sender && (m.sender.name || senderId) || '', createTime: m.create_time || '',
          appLink: m.message_app_link || '', msgType: m.msg_type || ''
        }
      }
      const up = upsertCandidate(S, src, cand, collector.agent_id)
      if (up && !up.skipped) {
        enqueueVerify(up.taskId)
        created++
        if (up.created) lastCand = cand
      }
    }
    if (lastCand) notifyFeishuAt(lastCand, created)
    try { S.setSetting('proactive:rt:feishu:cursor', String(now)) } catch {}
    rtStatus = { ok: true, message: '实时监听中' + (found ? '（新 @ ' + found + '）' : ''), at: now }
    emitCheck({ phase: 'realtime', sourceId: 'feishu', name: '飞书', found, created })
  } catch (e) {
    rtStatus = { ok: false, message: '实时监听失败：' + (e.message || String(e)), at: Date.now() }
  } finally {
    rtInFlight = false
  }
}

function ensureFeishuRealtime() {
  if (process.env.ZZWORK_PROACTIVE_RT_DISABLE === '1') return
  if (isPaused()) return
  if (rtTimer) return
  // 飞书桌面通知是低延迟引线；拿不到通知权限时只是不启用，分钟级轮询照常。
  try { notifyWatch.start(triggerFeishuRealtime) } catch {}
  const loop = async () => {
    try { await feishuRealtimeTick() } catch {}
    // 抖动 + 失败退避：多客户端共用一个应用时，避免整点/同一秒一起打满 100 次/分钟。
    const delay = RT_INTERVAL + Math.floor(Math.random() * RT_JITTER_MS) + rtBackoffMs
    try { rtTimer = setTimeout(loop, delay) } catch { rtTimer = null }
  }
  rtTimer = setTimeout(loop, 1500)
}
function stopFeishuRealtime() {
  if (rtTimer) { try { clearTimeout(rtTimer) } catch {} }
  rtTimer = null
}

function stopRealtimeAll() {
  stopFeishuRealtime()
  if (rtTriggerTimer) { try { clearTimeout(rtTriggerTimer) } catch {} }
  rtTriggerTimer = null
  try { notifyWatch.stop() } catch {}
}

// 第一阶段：只读粗筛候选；不做深度核实，逐点核实交给 verifyPrompt。
function collectPrompt(src, sel, win) {
  const me = appUserEmail() || '当前用户'
  const ids = Array.isArray(sel) && sel.length ? sel : (src.checks || []).map((c) => c.id)
  const set = new Set(ids)
  const items = (src.checks || []).filter((c) => set.has(c.id))
  const lines = items.map((c, i) => `  ${i + 1}) ${c.label}：${c.hint}`).join('\n')
  const since = win ? fmtSince(win.since) : ''
  const range = win && !win.first
    ? `只看 ${since} 之后（上次检查以来）有新增或更新的条目。`
    : `只看最近 ${FIRST_WINDOW_DAYS} 天（${since} 之后）有新增或更新的条目；更早的历史请忽略。`
  const prefs = preferencesBlock()
  const hint = authHintOf(src)
  return `你现在做「第一阶段：只读粗筛」，严禁任何写操作（不发送消息、不评论、不修改或流转任何工单）。\n` +
    (prefs ? `【主动任务经验】（据此判断哪些该报、哪些是噪音，与该经验冲突时以经验为准）：\n${prefs}\n\n` : '') +
    `请先按对应 skill 的认证要求确保已登录并加载好凭据${hint ? '（' + hint + '）' : ''}，` +
    `再用 ${src.skill} skill（经其 CLI）拉取下面这些信息：\n${lines}\n` +
    `${range}不要把消息正文或整份列表回传/落盘，只在你本地判断完即可。\n` +
    `这一阶段只收集「可能」需要我（${me}）本人处理的候选，不做深度核实；不确定的也保留，后续会逐点核实。\n` +
    `只输出一个 JSON 数组（放在代码块中，不要任何其它文字）。每项字段：\n` +
    `{"externalId":"稳定且唯一的标识(如消息/工单/MR ID或链接)","title":"不超过40字的标题","summary":"不超过200字的线索","hint":"可选，为什么可能要我处理","topicKey":"可选，同一话题/会话/工单的稳定标识：飞书用 chat_id + thread_id（无 thread 可省），工单用 issue/MR 键；同一 topicKey 的新内容会接回原待办继续处理","refs":{...可选，执行时需要的关键引用：会话/群/工单/消息 id/链接}}\n` +
    `最多 ${MAX_CANDIDATES} 项；没有候选就输出 []。不要编造，只基于真实拉取到的数据。`
}

// 检查进度广播：把每个信息源的开始/跳过/完成/失败经 chat:event 推给渲染层，
// 供「待处理」区顶部的内联进度与点击回放的流式详情使用（type='proactive-check'）。
function emitCheck(o) {
  try { chat.post({ type: 'proactive-check', ...o }) } catch {}
}

async function check(payload) {
  if (isPaused()) return { results: [], attempted: 0, paused: true }
  const sourceId = payload && payload.sourceId
  const auto = !!(payload && payload.auto)
  const targets = sourceId ? SOURCES.filter((s) => s.id === sourceId) : SOURCES
  const results = []
  let attempted = 0
  // 单源侦察回合超时（默认 5 分钟，可用 ZZWORK_PROACTIVE_CHECK_MS 覆盖）：
  // 执行体卡死/死循环/等一个没人回答的提问时中止该回合，避免 check() 永远挂住。
  const roundTimeoutMs = Number(process.env.ZZWORK_PROACTIVE_CHECK_MS) || 5 * 60 * 1000
  for (const src of targets) {
    if (isPaused()) break
    if (inflight.has(src.id)) {
      results.push({ sourceId: src.id, ok: false, busy: true, skipped: true })
      if (!auto) emitCheck({ phase: 'skip', sourceId: src.id, name: src.name, reason: '忙碌中' })
      continue
    }
    const sel = selectedChecks(src)
    if (!sel.length) {
      // 查询式信息源默认不参与检查：批量检查时静默跳过；显式单源检查才提示未选择。
      if (auto) continue
      if (src.kind === 'query' && !sourceId) continue
      results.push({ sourceId: src.id, ok: false, error: '未选择获取项' })
      emitCheck({ phase: 'skip', sourceId: src.id, name: src.name, reason: '未选择获取项' })
      continue
    }
    // 每轮检查前强制刷新一次飞书认证（check_auth.py 会重写 env），避免用过期 token 侦察
    const st = await probeSource(src, { refreshAuth: true })
    if (isPaused()) break
    if (!st.connected) {
      // 未连接：直接跳过该源并明确提示去重新连接（不再继续往下跑侦察回合）。
      const base = st.reason || '未连接'
      const reason = /连接/.test(base) ? base : base + '，请点「连接」重新认证'
      results.push({ sourceId: src.id, ok: false, error: reason, skipped: true })
      if (!auto) emitCheck({ phase: 'skip', sourceId: src.id, name: src.name, reason })
      continue
    }
    inflight.add(src.id)
    attempted++
    try {
      const S = getStore()
      const collector = ensureCollector(S, src)
      const session = S.ensureSession(collector.id)
      emitCheck({ phase: 'start', sourceId: src.id, name: src.name, taskId: collector.id, sessionId: session.id })
      const win = scanWindow(src.id)
      const startedAt = Date.now()
      const round = await new Promise((resolve) => {
        let settled = false
        let timedOut = false
        let runId = ''
        let sendErr = ''
        let timer = null
        const finish = (v) => { if (!settled) { settled = true; if (timer) { clearTimeout(timer); timer = null } resolve(v) } }
        timer = setTimeout(() => {
          timedOut = true
          finish({ timeout: true })
          try { if (runId) chat.stop(runId) } catch {}
        }, roundTimeoutMs)
        try {
          const p = chat.send({
            taskId: collector.id, sessionId: session.id, text: collectPrompt(src, sel, win),
            onFinish: ({ status }) => {
              if (status !== 'done') return finish({ ok: false })
              try {
                const msgs = S.listMessages(collector.id, session.id) || []
                const last = [...msgs].reverse().find((m) => m.role === 'assistant' && String(m.content || '').trim() && m.kind !== 'aux')
                finish({ ok: true, text: last ? String(last.content) : '' })
              } catch { finish({ ok: true, text: '' }) }
            }
          })
          // 捕获 runId：若超时先于 send 解析发生，则拿到后补一次中止，确保真的停掉回合。
          if (p && typeof p.then === 'function') {
            p.then((r) => {
              runId = r && r.runId
              if (runId) checkRuns.set(src.id, runId)
              if (isPaused() && runId) { try { chat.stop(runId) } catch {} }
              if (timedOut && runId) { try { chat.stop(runId) } catch {} }
            }).catch(() => {})
          } else if (p && p.runId) {
            runId = p.runId
            checkRuns.set(src.id, runId)
          }
        } catch (e) { sendErr = (e && e.message) || String(e); finish({ ok: false, error: sendErr }) }
      })
      if (isPaused()) {
        results.push({ sourceId: src.id, ok: false, paused: true, skipped: true })
        break
      }
      if (round.timeout) {
        const res = { sourceId: src.id, ok: false, error: '侦察超时已中止（该信息源可能卡住），请重试；若仍失败请重新「连接」' }
        results.push(res); emitCheck({ phase: 'error', ...res, name: src.name }); continue
      }
      if (!round.ok) {
        let detail = round.error || ''
        try {
          const rs = S.listRuns(collector.id) || []
          const last = rs.length ? rs[rs.length - 1] : null
          if (last && last.error) detail = String(last.error)
        } catch {}
        const res = { sourceId: src.id, ok: false, error: '侦察回合失败' + (detail ? '：' + detail : '') }
        results.push(res); emitCheck({ phase: 'error', ...res, name: src.name }); continue
      }
      const text = round.text || ''
      const parsed = parseItemsJson(text)
      // 第一阶段只收集候选；逐点深判在后台的独立 item 任务/会话里进行
      const candidates = parsed.map(normalizeCandidate).filter(Boolean).slice(0, MAX_CANDIDATES)
      let created = 0, updated = 0, verifying = 0
      for (const c of candidates) {
        const r = upsertCandidate(S, src, c, collector.agent_id)
        if (!r) continue
        if (r.created) created++
        if (r.updated) updated++
        if (!r.skipped && enqueueVerify(r.taskId)) verifying++
      }
      // 粗筛完成后，用新拉到的数据顺带复核仍待处理的旧项（动作没变不亮红点）
      const reverified = reverifyActiveItems(src.id)
      setLastChecked(src.id, startedAt)
      const res = { sourceId: src.id, ok: true, found: candidates.length, created, updated, verifying, reverified }
      results.push(res)
      emitCheck({ phase: 'collected', ...res, name: src.name })
    } catch (e) {
      results.push({ sourceId: src.id, ok: false, error: e.message })
      emitCheck({ phase: 'error', sourceId: src.id, name: src.name, error: e.message })
    } finally {
      inflight.delete(src.id)
      checkRuns.delete(src.id)
    }
  }
  if (!auto || attempted > 0) {
    emitCheck({ phase: 'all-done', results })
    maybeTrain()
  }
  return { results, attempted }
}

// 主动任务总开关：暂停/恢复后台自动化。手动执行已有待办不受影响。
function setPaused(paused) {
  const p = !!paused
  try { getStore().setSetting(PAUSED_KEY, p ? '1' : '0') } catch {}
  if (p) {
    if (autoTimer) { try { clearTimeout(autoTimer) } catch {}; autoTimer = null }
    autoNextAt = 0
    if (trainTimer) { try { clearTimeout(trainTimer) } catch {}; trainTimer = null }
    stopRealtimeAll()
    rtStatus = { ok: null, message: '已暂停', at: Date.now() }
    verifyQueue.length = 0
    verifyAgain.clear()
    for (const rid of checkRuns.values()) { try { chat.stop(rid) } catch {} }
    for (const rid of verifyRuns.values()) { try { chat.stop(rid) } catch {} }
    if (training.runId) { try { chat.stop(training.runId) } catch {} }
    emitCheck({ phase: 'paused', paused: true })
  } else {
    scheduleAutoCheck(60 * 1000)
    ensureFeishuRealtime()
    scheduleDailyTraining()
    resumeVerifications()
    emitCheck({ phase: 'resumed', paused: false })
  }
  return { ok: true, paused: p, auto: autoCheckStatus() }
}

module.exports = {
  SOURCES,
  sources,
  items,
  ingest,
  connect,
  connectStart,
  connectCancel,
  execute,
  check,
  autoCheckStatus,
  setPaused,
  setSelectedChecks,
  decide,
  updatePlan,
  trainPreferences,
  prefs: () => ensurePrefsFile(),
  feedback: () => readFeedback(),
  register(ipcMain) {
    ipcMain.handle('zz:proactive:sources', () => sources())
    ipcMain.handle('zz:proactive:items', () => items())
    ipcMain.handle('zz:proactive:ingest', (_e, p) => ingest(p || {}))
    ipcMain.handle('zz:proactive:connect', (_e, p) => connect(p || {}))
    ipcMain.handle('zz:proactive:connectStart', (_e, p) => connectStart(p || {}))
    ipcMain.handle('zz:proactive:connectCancel', (_e, p) => connectCancel(p || {}))
    ipcMain.handle('zz:proactive:execute', (_e, p) => execute(p || {}))
    ipcMain.handle('zz:proactive:setChecks', (_e, p) => setSelectedChecks(p && p.sourceId, p && p.ids))
    ipcMain.handle('zz:proactive:check', (_e, p) => check(p || {}))
    ipcMain.handle('zz:proactive:setPaused', (_e, p) => setPaused(!!(p && p.paused)))
    ipcMain.handle('zz:proactive:auto', () => autoCheckStatus())
    ipcMain.handle('zz:proactive:decide', (_e, p) => decide(p || {}))
    ipcMain.handle('zz:proactive:updatePlan', (_e, p) => updatePlan(p || {}))
    ipcMain.handle('zz:proactive:prefs', () => ensurePrefsFile())
    ipcMain.handle('zz:proactive:feedback', () => readFeedback())
    ipcMain.handle('zz:proactive:train', (_e, p) => trainPreferences(p || {}))
    // 上次进程若在执行中退出，先清掉执行标记，避免界面一直卡在「执行中」
    try { recoverStaleExecuting() } catch {}
    // 用户暂停了主动任务：不要在启动时恢复任何后台自动化；待办仍可查看和手动执行。
    if (!isPaused()) {
      // 应用重启后续跑上次未完成的逐点核实（run 已被标记中断）
      try { setTimeout(() => { try { resumeVerifications() } catch {} }, 1500) } catch {}
      // 飞书实时 @ 轮询（user token 不支持 event consume；命中后仍走两阶段核实）
      try { setTimeout(() => { try { ensureFeishuRealtime() } catch {} }, 3000) } catch {}
      // 每 30 分钟全量粗筛一次；过期则启动后 1 分钟内补跑
      try { setTimeout(() => { try { scheduleAutoCheck() } catch {} }, 5000) } catch {}
      // 每天自动蒸馏一次偏好
      try { setTimeout(() => { try { scheduleDailyTraining() } catch {} }, 6000) } catch {}
    }
  }
}
