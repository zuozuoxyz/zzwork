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
    const userMsgs = msgs.filter((x) => x.role === 'user' && String(x.content || '').trim()).length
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
  if (parseMeta(t.meta).proactiveRole !== 'item') throw new Error('不是待办项')
  return applyDecision(t, decision)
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

const training = { running: false }

function trainPreferences(payload) {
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
    const done = (v) => { if (!settled) { settled = true; training.running = false; resolve(v) } }
    try {
      chat.send({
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
    } catch (e) { done({ ok: false, error: e.message }) }
  })
}

// 检查后按「累计≥10 条」或「距上次≥1 天」自动训练。
function maybeTrain() {
  try {
    const unlearned = readFeedback().length - learnedCount()
    if (unlearned <= 0) return
    if (unlearned >= TRAIN_EVERY || Date.now() - lastTrainAt() >= TRAIN_DAILY_MS) trainPreferences({}).catch(() => {})
  } catch {}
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
    const m = t.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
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
    path.join(home, '.magic_skills', '.feishu_auth_env')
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

// 单个信息源的「安装 / 认证 / 当前用户」探测
async function whoamiFor(src) {
  // 飞书：把 skill 落盘的凭据环境注入子进程，使 whoami 反映真实登录态（否则恒为 not configured）。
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

async function probeSource(src) {
  const base = await whoamiFor(src)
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
      lastCheckedAt: win.last, scanSince: win.since, scanFirst: win.first, scanLabel: scanLabel(win)
    }
  })
}

function items() {
  const S = getStore()
  return S.listTasks()
    .filter((t) => t.scope === 'proactive' && parseMeta(t.meta).proactiveRole === 'item')
    .sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')))
    .map((t) => {
      const m = parseMeta(t.meta)
      return {
        id: t.id, name: t.name, source: m.source || '', summary: m.summary || '',
        steps: Array.isArray(m.steps) ? m.steps : [], verify: m.verify || '',
        status: t.status, externalId: m.externalId || '', createdAt: t.created_at,
        decision: m.proactiveDecision || ''
      }
    })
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
      const nextMeta = { ...m, summary, raw: (it && it.raw) || m.raw || null, origTitle: title, needsConfirm: true, steps, verify }
      delete nextMeta.proactiveDecision
      delete nextMeta.decidedAt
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
          meta: { proactiveRole: 'item', source: sourceId, externalId, summary, raw: (it && it.raw) || null, needsConfirm: true, origTitle: title, steps, verify }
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
  if (src.id === 'feishu') return '飞书需先经 lark-auth-check 并加载 ~/.magic_skills/lark/.feishu_auth_env（旧版在 ~/.magic_skills/.feishu_auth_env）'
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
    onFinish: () => { connecting.delete(src.id) }
  })
  return run.then((r) => ({ sourceId: src.id, taskId, sessionId, runId: r && r.runId }))
}

// 手动关闭弹窗：停止仍在进行的认证回合并释放连接锁（onFinish 未必及时触发兜底）。
function connectCancel(payload) {
  const sourceId = payload && payload.sourceId
  if (sourceId) connecting.delete(sourceId)
  if (payload && payload.runId) { try { chat.stop(payload.runId) } catch {} }
  return { ok: true }
}

// 执行回合提示词：确认后由执行体（可写操作）按方案真正做完，最后输出机器可读结论。
function executionPrompt(t, m) {
  const steps = Array.isArray(m.steps) && m.steps.length
    ? m.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')
    : '（无预设方案；请以本会话中已讨论确认的方案为准，没有则先给出方案再执行。）'
  return `现在执行这个主动待办，使用对应 skill（经其 CLI）真正完成它；本轮允许写操作（发送消息、评论、修改/流转、开通权限等）。\n` +
    `待办：${t.name}\n来源：${m.source || ''}\n` +
    (m.summary ? `背景：${m.summary}\n` : '') +
    (m.verify ? `已核实：${m.verify}\n` : '') +
    `建议方案：\n${steps}\n\n` +
    `要求：\n` +
    `- 按清晰步骤执行；缺少必要信息时先问我，不要臆造；\n` +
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
  if (executing.has(t.id)) return Promise.reject(new Error('该待办正在执行中'))
  applyDecision(t, 'adopt')
  const session = S.ensureSession(t.id)
  executing.add(t.id)
  const run = chat.send({
    taskId: t.id, sessionId: session.id, text: executionPrompt(t, m),
    onFinish: ({ status }) => {
      executing.delete(t.id)
      if (status !== 'done') return
      try {
        const msgs = S.listMessages(t.id, session.id) || []
        const last = [...msgs].reverse().find((x) => x.role === 'assistant' && String(x.content || '').trim() && x.kind !== 'aux')
        const dm = last ? parseDoneMarker(String(last.content)) : null
        if (dm && dm.ok) {
          const cur = S.listTasks().find((x) => x.id === t.id) || t
          const cm = parseMeta(cur.meta)
          S.updateTask(t.id, { status: 'done', meta: JSON.stringify({ ...cm, proactiveDone: true, doneAt: Date.now(), doneResult: dm.detail || '' }) })
        }
      } catch {}
    }
  })
  return run.then((r) => ({ taskId: t.id, sessionId: session.id, runId: r && r.runId }))
}

function pollPrompt(src, sel, win) {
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
  return `你现在只做「只读侦察」，严禁任何写操作（不发送消息、不评论、不修改或流转任何工单）。\n` +
    (prefs ? `【主动任务经验】（据此判断哪些该报、哪些是噪音，与该经验冲突时以经验为准）：\n${prefs}\n\n` : '') +
    `请先按对应 skill 的认证要求确保已登录并加载好凭据${hint ? '（' + hint + '）' : ''}，` +
    `再用 ${src.skill} skill（经其 CLI）拉取下面这些信息：\n${lines}\n` +
    `${range}不要把消息正文或整份列表回传/落盘，只在你本地判断完即可。\n` +
    `然后逐个判断：哪些事项确实需要我（${me}）本人去处理？对每个候选先做只读核实其当前状态` +
    `（例如涉及权限/开通/审批/状态的，先查是否其实已经具备、已解决、或已有他人处理完成），再决定：\n` +
    `- 已经解决的、不需要我参与的、或对方已明确无需处理的 —— 直接丢弃，不要输出；\n` +
    `- 确实需要我处理的 —— 给出可落地的「解决步骤」（基于 ${src.skill} 的能力，2~5 条，每条一句话、尽量可直接执行）。\n` +
    `全程只读，严禁任何写操作。\n` +
    `只输出一个 JSON 数组（放在代码块中，不要任何其它文字）。每项字段：\n` +
    `{"externalId":"稳定且唯一的标识(如消息/工单/MR ID或链接)","title":"不超过40字的标题","summary":"不超过200字，为何需要我处理","verify":"一句话说明你如何核实其当前状态","steps":["步骤1","步骤2"]}\n` +
    `最多 10 项；没有需要我处理的就输出 []。不要编造，只基于真实拉取到的数据。`
}

// 检查进度广播：把每个信息源的开始/跳过/完成/失败经 chat:event 推给渲染层，
// 供「待处理」区顶部的内联进度与点击回放的流式详情使用（type='proactive-check'）。
function emitCheck(o) {
  try { chat.post({ type: 'proactive-check', ...o }) } catch {}
}

async function check(payload) {
  const sourceId = payload && payload.sourceId
  const targets = sourceId ? SOURCES.filter((s) => s.id === sourceId) : SOURCES
  const results = []
  // 单源侦察回合超时（默认 5 分钟，可用 ZZWORK_PROACTIVE_CHECK_MS 覆盖）：
  // 执行体卡死/死循环/等一个没人回答的提问时中止该回合，避免 check() 永远挂住。
  const roundTimeoutMs = Number(process.env.ZZWORK_PROACTIVE_CHECK_MS) || 5 * 60 * 1000
  for (const src of targets) {
    if (inflight.has(src.id)) {
      results.push({ sourceId: src.id, ok: false, busy: true })
      emitCheck({ phase: 'skip', sourceId: src.id, name: src.name, reason: '忙碌中' })
      continue
    }
    const sel = selectedChecks(src)
    if (!sel.length) {
      // 查询式信息源默认不参与检查：批量检查时静默跳过；显式单源检查才提示未选择。
      if (src.kind === 'query' && !sourceId) continue
      results.push({ sourceId: src.id, ok: false, error: '未选择获取项' })
      emitCheck({ phase: 'skip', sourceId: src.id, name: src.name, reason: '未选择获取项' })
      continue
    }
    const st = await probeSource(src)
    if (!st.connected) {
      // 未连接：直接跳过该源并明确提示去重新连接（不再继续往下跑侦察回合）。
      const base = st.reason || '未连接'
      const reason = /连接/.test(base) ? base : base + '，请点「连接」重新认证'
      results.push({ sourceId: src.id, ok: false, error: reason })
      emitCheck({ phase: 'skip', sourceId: src.id, name: src.name, reason })
      continue
    }
    inflight.add(src.id)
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
        let timer = null
        const finish = (v) => { if (!settled) { settled = true; if (timer) { clearTimeout(timer); timer = null } resolve(v) } }
        timer = setTimeout(() => {
          timedOut = true
          finish({ timeout: true })
          try { if (runId) chat.stop(runId) } catch {}
        }, roundTimeoutMs)
        try {
          const p = chat.send({
            taskId: collector.id, sessionId: session.id, text: pollPrompt(src, sel, win),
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
            p.then((r) => { runId = r && r.runId; if (timedOut && runId) { try { chat.stop(runId) } catch {} } }).catch(() => {})
          } else if (p && p.runId) {
            runId = p.runId
          }
        } catch { finish({ ok: false }) }
      })
      if (round.timeout) {
        const res = { sourceId: src.id, ok: false, error: '侦察超时已中止（该信息源可能卡住），请重试；若仍失败请重新「连接」' }
        results.push(res); emitCheck({ phase: 'error', ...res, name: src.name }); continue
      }
      if (!round.ok) {
        const res = { sourceId: src.id, ok: false, error: '侦察回合失败' }
        results.push(res); emitCheck({ phase: 'error', ...res, name: src.name }); continue
      }
      const text = round.text || ''
      const parsed = parseItemsJson(text)
      const ing = ingest({ sourceId: src.id, items: parsed })
      setLastChecked(src.id, startedAt)
      const res = { sourceId: src.id, ok: true, found: parsed.length, created: ing.created.length, updated: ing.updated.length }
      results.push(res)
      emitCheck({
        phase: 'done', ...res, name: src.name,
        items: parsed.slice(0, 20).map((it) => ({ title: String((it && it.title) || ''), summary: String((it && it.summary) || '') }))
      })
    } catch (e) {
      results.push({ sourceId: src.id, ok: false, error: e.message })
      emitCheck({ phase: 'error', sourceId: src.id, name: src.name, error: e.message })
    } finally {
      inflight.delete(src.id)
    }
  }
  emitCheck({ phase: 'all-done', results })
  maybeTrain()
  return { results }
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
  setSelectedChecks,
  decide,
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
    ipcMain.handle('zz:proactive:decide', (_e, p) => decide(p || {}))
    ipcMain.handle('zz:proactive:prefs', () => ensurePrefsFile())
    ipcMain.handle('zz:proactive:feedback', () => readFeedback())
    ipcMain.handle('zz:proactive:train', (_e, p) => trainPreferences(p || {}))
  }
}
