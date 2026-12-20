// 工作区变更感知：Git 仓库取提交/工作区差异；普通目录用文件快照对比
// 检查点按会话保存，只带入"自该会话上次成功回合以来"的改动
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { execFile } = require('child_process')
const { resolveEnv } = require('../../core/agentRunner')

const DEFAULT_BUDGET = 10000
const MAX_FILES = 800
// 超大 diff 文本的解析上限：git 输出可能达数十 MB，splitPatchBlocks/正则处理是同步 CPU，
// 不设上限会长时间占住主线程。超出部分直接截断（只影响超大树改动时的差异展示粒度）。
const MAX_PATCH_PARSE = 4 * 1024 * 1024

// 让出事件循环：大批量同步 CPU 处理（读文件/正则/逐文件 diff）会让主进程消息循环得不到执行，
// 每隔若干项调一次，保证窗口/IPC/定时器能穿插运行，避免“未响应”。
function yieldLoop() { return new Promise((resolve) => setImmediate(resolve)) }
const SKIP_DIRS = new Set(['.git', 'node_modules', 'out', 'release', 'dist', 'build', '.zzwork', '.next',
  'target', '.venv', 'venv', '__pycache__', '.idea', '.vs', '.cache', 'coverage'])
const SKIP_FILES = /(^|[\\/])(\.env(\..*)?|.*\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|7z|exe|dll|so|dylib|class|jar|woff2?|ttf|mp4|mp3|lock))$/i

function parseMeta(s) {
  if (!s) return {}
  if (typeof s === 'object') return s
  try { return JSON.parse(s) } catch { return {} }
}

function runFile(file, args, timeout) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeout || 8000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : String(stdout || '')))
  })
}

// git diff --no-index 有差异时退出码为 1，需要保留 stdout
function runFileAny(file, args, timeout) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeout || 8000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => resolve(String(stdout || '')))
  })
}

function posixGitCmd(unixPath, args) {
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
  return `cd ${q(unixPath)} && git ${args.map((a) => q(a)).join(' ')} 2>/dev/null`
}

function gitFor(env, taskPath) {
  const remotePath = env.unixPath || taskPath
  if (env.kind === 'wsl') return (list) => runFile('wsl.exe', ['-d', env.distro, '--', 'sh', '-lc', posixGitCmd(remotePath, list)], 12000)
  if (env.kind === 'ssh') {
    const c = env.config || {}
    const user = env.user || c.user, host = env.host || c.host, port = env.port || c.port
    const target = user ? `${user}@${host}` : String(host)
    const portArgs = port ? ['-p', String(port)] : []
    return (list) => runFile('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', ...portArgs, target, posixGitCmd(remotePath, list)], 15000)
  }
  return (list) => runFile('git', ['-C', taskPath, ...list])
}

function sigOf(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16)
}

// 异步遍历（fs.promises）避免大目录同步读取阻塞主进程事件循环造成界面卡顿
async function snapshotTree(root) {
  const out = {}
  let n = 0
  const walk = async (dir, rel, depth) => {
    if (n >= MAX_FILES || depth > 6) return
    let entries
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (n >= MAX_FILES) break
      const name = e.name
      const full = path.join(dir, name)
      const rp = rel ? rel + '/' + name : name
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(name) || name.startsWith('.')) continue
        await walk(full, rp, depth + 1)
      } else if (e.isFile()) {
        if (SKIP_FILES.test(rp)) continue
        let st
        try { st = await fs.promises.stat(full) } catch { continue }
        // 只记体积+毫秒级修改时间（不做内容哈希，避免为算指纹而把数百文件全读一遍造成卡顿）
        out[rp] = [st.size, Math.round(st.mtimeMs)]
        n++
        if (n % 32 === 0) await yieldLoop()
      }
    }
  }
  await walk(root, '', 0)
  return out
}

function diffSnapshots(prev, next) {
  const added = [], modified = [], deleted = []
  for (const [p, v] of Object.entries(next)) {
    const old = prev[p]
    if (!old) added.push(p)
    else if (old[0] !== v[0] || old[1] !== v[1]) modified.push(p)
  }
  for (const p of Object.keys(prev)) if (!next[p]) deleted.push(p)
  return { added, modified, deleted }
}

function cap(text, max) {
  const s = String(text || '').trim()
  if (!s) return ''
  return s.length <= max ? s : s.slice(0, max) + `\n…（已截断 ${s.length - max} 字符）`
}

function listLines(text, max) {
  const lines = String(text || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
  return { lines: lines.slice(0, max), more: Math.max(0, lines.length - max) }
}

// 工作区每个脏文件的指纹：有 diff 块用其摘要；未跟踪用 'U'；其余用状态码。
// 用来在回合结束时记录基线，下次 collect 时把已基线（AI 自己改的）文件剔除。
function fileSig(blocks, p, code) {
  const block = blocks.get(p)
  if (block) return 'B:' + sigOf(block)
  return String(code).includes('?') ? 'U' : 'C:' + code
}

async function collectGit(task, env, ck, budget) {
  const git = gitFor(env, task.path)
  const inside = (await git(['rev-parse', '--is-inside-work-tree']) || '').trim()
  if (inside !== 'true') return null
  const top = (await git(['rev-parse', '--show-toplevel']) || '').trim()
  if (top && env.kind === 'local') {
    const norm = (p) => path.resolve(p).toLowerCase().replace(/[\\/]+$/, '')
    if (norm(top) !== norm(task.path)) return null
  }

  const head = (await git(['rev-parse', 'HEAD']) || '').trim()
  const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD']) || '').trim()
  const prev = ck && ck.head
  const baseSnap = ck && ck.snap && typeof ck.snap === 'object' ? ck.snap : null
  const sections = []
  let commitCount = 0

  if (prev && head && prev !== head) {
    const log = await git(['log', '--oneline', `${prev}..${head}`])
    const stat = await git(['diff', '--stat', `${prev}..${head}`])
    const ll = listLines(log, 20)
    commitCount = ll.lines.length
    sections.push('自上次请求以来的新提交:\n' + cap(ll.lines.join('\n') + (ll.more ? `\n…另有 ${ll.more} 个提交` : ''), 2400))
    if (stat && stat.trim()) sections.push('提交改动统计:\n' + cap(stat, 2400))
  }

  const statusRaw = (await git(['status', '--porcelain=v1']) || '')
  const statusMap = parseGitStatus(statusRaw)
  let patchRaw = (await git(['diff', '--no-color', '-U3']) || '') + (await git(['diff', '--cached', '--no-color', '-U3']) || '')
  if (patchRaw.length > MAX_PATCH_PARSE) patchRaw = patchRaw.slice(0, MAX_PATCH_PARSE)
  await yieldLoop()
  const blocks = splitPatchBlocks(patchRaw)

  // 只保留"自上次基线以来真正变化"的文件，剔除 AI 自己改过、且其后未再变的文件
  const changed = []
  for (const [p, code] of statusMap.entries()) {
    if (baseSnap && Object.prototype.hasOwnProperty.call(baseSnap, p) && baseSnap[p] === fileSig(blocks, p, code)) continue
    changed.push([p, code])
  }

  if (changed.length) {
    const shown = changed.slice(0, 60)
    sections.push('未提交变更:\n' + cap(shown.map(([p, code]) => `${code} ${p}`).join('\n') + (changed.length > 60 ? `\n…另有 ${changed.length - 60} 个文件` : ''), 2400))
    // 聚合统计只在无基线时给出，避免把已基线的 AI 改动混入
    if (!baseSnap) {
      const diffStat = (await git(['diff', '--stat']) || '') + (await git(['diff', '--cached', '--stat']) || '')
      if (diffStat.trim()) sections.push('工作区统计:\n' + cap(diffStat, 2400))
    }
  }

  let patch = ''
  if (prev && head && prev !== head) patch += (await git(['diff', `${prev}..${head}`]) || '')
  if (baseSnap) {
    const keep = new Set(changed.map(([p]) => p))
    patch += [...blocks.entries()].filter(([p]) => keep.has(p)).map(([, b]) => b).join('')
  } else {
    patch += patchRaw
  }
  if (patch.trim()) {
    const used = sections.join('\n\n').length
    const remaining = Math.max(2000, budget - used)
    sections.push('差异（截断）:\n' + cap(patch, remaining))
  }

  const changedCount = changed.length
  const summaryBits = []
  if (commitCount) summaryBits.push(`${commitCount} 个新提交`)
  if (changedCount) summaryBits.push(`${changedCount} 个未提交文件`)
  const summary = summaryBits.length
    ? `Git（${branch || 'detached'}）：${summaryBits.join('，')}`
    : `Git（${branch || 'detached'}）：工作区无变化`

  const text = sections.length
    ? `<workspace_changes>\n${cap(sections.join('\n\n'), budget)}\n</workspace_changes>`
    : ''
  const snap = {}
  for (const [p, code] of statusMap.entries()) snap[p] = fileSig(blocks, p, code)
  return {
    text,
    summary,
    count: commitCount + changedCount,
    detail: sections.join('\n\n'),
    ck: { kind: 'git', head, branch, snap, at: Date.now() }
  }
}

async function collectSnapshot(task, ck, budget) {
  const prev = ck && ck.snapshot
  const next = await snapshotTree(task.path)
  const p = prev && typeof prev === 'object' ? prev : null
  if (!p) {
    return {
      text: '',
      summary: '已建立文件基线，下次请求起会带入改动',
      count: 0,
      detail: '',
      ck: { kind: 'snapshot', snapshot: next, at: Date.now() }
    }
  }
  const d = diffSnapshots(p, next)
  const total = d.added.length + d.modified.length + d.deleted.length
  if (!total) {
    return { text: '', summary: '工作区无变化', count: 0, detail: '', ck: { kind: 'snapshot', snapshot: next, at: Date.now() } }
  }
  const lines = []
  if (d.added.length) lines.push('新增文件:\n' + d.added.slice(0, 40).join('\n') + (d.added.length > 40 ? `\n…另有 ${d.added.length - 40} 个` : ''))
  if (d.modified.length) lines.push('修改文件:\n' + d.modified.slice(0, 40).join('\n') + (d.modified.length > 40 ? `\n…另有 ${d.modified.length - 40} 个` : ''))
  if (d.deleted.length) lines.push('删除文件:\n' + d.deleted.slice(0, 40).join('\n') + (d.deleted.length > 40 ? `\n…另有 ${d.deleted.length - 40} 个` : ''))
  const detail = lines.join('\n\n')
  return {
    text: `<workspace_changes>\n以下文件自上次请求以来发生变化（非 Git 目录，仅列出路径，请按需读取）：\n${cap(detail, budget)}\n</workspace_changes>`,
    summary: `非 Git 工作区：${d.added.length} 新增 / ${d.modified.length} 修改 / ${d.deleted.length} 删除`,
    count: total,
    detail,
    ck: { kind: 'snapshot', snapshot: next, at: Date.now() }
  }
}

async function collect({ task, agent, env: envIn, ck, budget }) {
  const limit = budget || DEFAULT_BUDGET
  if (!task || !task.path) return { text: '', summary: '', count: 0, detail: '', ck: null }
  const env = envIn || resolveEnv(task.path, agent || {})
  try {
    const g = await collectGit(task, env, ck, limit)
    if (g) return g
  } catch {}
  if (env.kind !== 'local') {
    return { text: '', summary: '远程环境暂不检测文件快照', count: 0, detail: '', ck: null }
  }
  try { return await collectSnapshot(task, ck, limit) } catch (e) {
    return { text: '', summary: '变更检测失败：' + e.message, count: 0, detail: '', ck: null }
  }
}

function saveCheckpoint(S, sessionId, ck) {
  if (!sessionId || !ck) return
  const s = S.getSession(sessionId)
  if (!s) return
  const meta = parseMeta(s.meta)
  meta.ck = ck
  S.updateSession(sessionId, { meta: JSON.stringify(meta) })
}

// 回合结束后的基线：记录"回合结束后"的工作区状态（含 AI 本轮改动），
// 下次 collect 以此为对照，从而不把 AI 自己改动的文件再次带入对话。
async function gitCheckpoint(task, env) {
  const git = gitFor(env, task.path)
  const inside = (await git(['rev-parse', '--is-inside-work-tree']) || '').trim()
  if (inside !== 'true') return null
  const top = (await git(['rev-parse', '--show-toplevel']) || '').trim()
  if (top && env.kind === 'local') {
    const norm = (p) => path.resolve(p).toLowerCase().replace(/[\\/]+$/, '')
    if (norm(top) !== norm(task.path)) return null
  }
  const head = (await git(['rev-parse', 'HEAD']) || '').trim()
  const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD']) || '').trim()
  const statusRaw = (await git(['status', '--porcelain=v1']) || '')
  let patchRaw = (await git(['diff', '--no-color', '-U3']) || '') + (await git(['diff', '--cached', '--no-color', '-U3']) || '')
  // 与 collectGit 一致：解析前截断超大 diff，避免同步解析占住主线程（回合收尾时执行）
  if (patchRaw.length > MAX_PATCH_PARSE) patchRaw = patchRaw.slice(0, MAX_PATCH_PARSE)
  await yieldLoop()
  const blocks = splitPatchBlocks(patchRaw)
  const snap = {}
  for (const [p, code] of parseGitStatus(statusRaw).entries()) snap[p] = fileSig(blocks, p, code)
  return { kind: 'git', head, branch, snap, at: Date.now() }
}

async function checkpoint(task, env) {
  if (!task || !task.path) return null
  const e = env || resolveEnv(task.path, {})
  try {
    const g = await gitCheckpoint(task, e)
    if (g) return g
  } catch {}
  if (e.kind !== 'local') return null
  try { return { kind: 'snapshot', snapshot: await snapshotTree(task.path), at: Date.now() } } catch { return null }
}

// 回合结束：把当下（含 AI 本轮改动）的状态记为"下次注入"的基线。
// 非 Git 本地目录用同步快照，保证回合结束即落库、下次请求立刻读到；
// Git 目录需要异步 git 查询，后台完成后保存（不影响回合结束、按钮态）。
async function saveBaseline(S, sessionId, task, env, modeHint) {
  if (!sessionId || !task || !task.path) return
  if (modeHint === 'git') {
    try { const ck = await gitCheckpoint(task, env); if (ck) saveCheckpoint(S, sessionId, ck) } catch {}
    return
  }
  if (!env || env.kind === 'local') {
    try { saveCheckpoint(S, sessionId, { kind: 'snapshot', snapshot: await snapshotTree(task.path), at: Date.now() }) } catch {}
  }
}

// ---------- 单次对话回合的文件差异（对话后展示） ----------

const TURN_TEXT_LIMIT = 256 * 1024
const TURN_MAX_FILES = 400
// patch 存在消息 meta 里供聊天内联展示 + 在编辑区标签页查看完整内容。
// 存储级上限（远大于内联展示的 2400，内联截断改在渲染层做），避免超大 diff 撑爆 DB。
const STORE_PATCH_LIMIT = 200000
const STORE_PATCH_BUDGET = 1500000

// WSL 任务目录通过 \\wsl$ 共享可本地直读；只有 ssh:// 必须走远程
function readableLocally(taskPath, env) {
  if (!env || env.kind === 'local') return true
  if (env.kind === 'wsl') return /^\\\\wsl/i.test(String(taskPath || ''))
  return false
}


function parseGitStatus(text) {
  const map = new Map()
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim() || line.length < 4) continue
    let p = line.slice(3)
    const arrow = p.indexOf(' -> ')
    if (arrow >= 0) p = p.slice(arrow + 4)
    p = p.replace(/^"|"$/g, '')
    map.set(p, line.slice(0, 2))
  }
  return map
}

function splitPatchBlocks(patchText) {
  const map = new Map()
  for (const block of String(patchText || '').split(/^diff --git /m).slice(1)) {
    const first = block.split(/\r?\n/, 1)[0]
    const m = first.match(/^a\/(.*?) b\/(.*)$/) || first.match(/^a\/(.*)$/)
    if (!m) continue
    map.set(m[2] || m[1], 'diff --git ' + block)
  }
  return map
}

function addDelOf(block) {
  let a = 0, d = 0
  for (const line of String(block || '').split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) a++
    else if (line.startsWith('-')) d++
  }
  return { adds: a, dels: d }
}

function hunksOnly(diffText) {
  const lines = String(diffText || '').split(/\r?\n/)
  const i = lines.findIndex((l) => l.startsWith('@@'))
  return i >= 0 ? lines.slice(i).join('\n') : ''
}

async function unifiedDiff(oldText, newText) {
  const dir = path.join(os.tmpdir(), 'zzwdiff-' + crypto.randomBytes(4).toString('hex'))
  const oldFile = path.join(dir, 'old.txt')
  const newFile = path.join(dir, 'new.txt')
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(oldFile, oldText)
    fs.writeFileSync(newFile, newText)
    const out = await runFileAny('git', ['diff', '--no-index', '--no-color', '--ignore-cr-at-eol', '--unified=3', '--', oldFile, newFile], 12000)
    return hunksOnly(out)
  } catch {
    return ''
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

function coarsePatch(text, sign, limit) {
  const lines = String(text || '').replace(/\n$/, '').split(/\r?\n/)
  const shown = lines.slice(0, limit || 20000)
  const more = lines.length - shown.length
  return shown.map((l) => sign + l).join('\n') + (more > 0 ? `\n…（另有 ${more} 行）` : '')
}

function capStoredPatch(text) {
  const s = String(text || '')
  return s.length > STORE_PATCH_LIMIT ? s.slice(0, STORE_PATCH_LIMIT) + '\n…（已截断）' : s
}

// 读取整树文本内容快照（非 git 目录算 diff 用）：rel -> { text, bin }。
// 异步遍历+读取，且只在回合开始时并行执行（不与回复抢主线程），回合结束再取。
async function readTextSnapshot(root) {
  const out = new Map()
  let n = 0
  const walk = async (dir, rel, depth) => {
    if (n >= TURN_MAX_FILES || depth > 6) return
    let entries
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (n >= TURN_MAX_FILES) break
      const name = e.name
      const full = path.join(dir, name)
      const rp = rel ? rel + '/' + name : name
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(name) || name.startsWith('.')) continue
        await walk(full, rp, depth + 1)
      } else if (e.isFile()) {
        if (SKIP_FILES.test(rp)) continue
        let st
        try { st = await fs.promises.stat(full) } catch { continue }
        if (st.size > TURN_TEXT_LIMIT) { out.set(rp, { bin: true, text: '' }); n++; continue }
        let buf
        try { buf = await fs.promises.readFile(full) } catch { continue }
        if (buf.includes(0)) out.set(rp, { bin: true, text: '' })
        else out.set(rp, { text: buf.toString('utf8') })
        n++
        if (n % 32 === 0) await yieldLoop()
      }
    }
  }
  await walk(root, '', 0)
  return out
}

// 读取单个文件为文本快照：{text} / {bin} / null（不存在或读失败）
async function readFileSnapshot(full) {
  let st
  try { st = await fs.promises.stat(full) } catch { return null }
  if (!st.isFile()) return null
  if (st.size > TURN_TEXT_LIMIT) return { bin: true, text: '' }
  let buf
  try { buf = await fs.promises.readFile(full) } catch { return null }
  if (buf.includes(0)) return { bin: true, text: '' }
  return { text: buf.toString('utf8') }
}

// 问答前：记录当前所有脏文件（含未跟踪）的内容；已删除的记 missing，便于回合结束判定
async function captureDirtyContents(root, statusRaw) {
  const files = new Map()
  let i = 0
  for (const p of parseGitStatus(statusRaw).keys()) {
    if (files.size >= 400) break
    if (SKIP_FILES.test(p)) continue
    if (++i % 32 === 0) await yieldLoop()
    const snap = await readFileSnapshot(path.join(root, p))
    files.set(p, snap || { missing: true })
  }
  return files
}

async function captureTurn(task, env) {
  if (!task || !task.path) return null
  const e = env || resolveEnv(task.path, {})
  let inside = 'false', head = '', status = '', isRoot = false
  try {
    const git = gitFor(e, task.path)
    inside = (await git(['rev-parse', '--is-inside-work-tree']) || '').trim()
    if (inside === 'true') {
      head = (await git(['rev-parse', 'HEAD']) || '').trim()
      status = await git(['status', '--porcelain=v1']) || ''
      // --show-prefix 返回「当前目录相对仓库根」，为空即任务目录正是仓库根。
      // 比 path.resolve(--show-toplevel) 对比更稳妥（Windows 下 toplevel 可能是 /c/... 形式）。
      isRoot = !(await git(['rev-parse', '--show-prefix']) || '').trim()
    }
  } catch {}
  // 仅当任务目录就是仓库根、且可本地直读时，才用 git 内容差：记录问答前脏文件内容，
  // 回合结束按内容差算本轮改动（干净文件以 HEAD blob 为基线）。
  // 任务目录只是仓库的子目录时不能用 git 路径——status 路径相对仓库根会错位，且被 .gitignore 的
  // 工作文件根本不会出现在 status 里（例如测试目录），应退回整树文本快照。
  if (inside === 'true' && isRoot && readableLocally(task.path, e)) {
    try {
      const files = await captureDirtyContents(task.path, status)
      return { kind: 'git', head, status, files }
    } catch {}
  }
  // 可本地直读（非 git / 仓库子目录 / \\wsl$）：记录「整树文本内容」基线，回合结束逐行 diff。
  if (readableLocally(task.path, e)) {
    try { return { kind: 'local', files: await readTextSnapshot(task.path) } } catch { return null }
  }
  // 远程不可直读：退回 git 状态对比（仅尽力而为，路径相对仓库根可能与任务目录不一致）
  if (inside === 'true') return { kind: 'git', head, status }
  return null
}

function statusOf(code) {
  const c = String(code || '')
  if (c.includes('?') || c.startsWith('A') || c[1] === 'A') return 'added'
  if (c.startsWith('D') || c[1] === 'D') return 'deleted'
  return 'modified'
}

async function localTurnDiff(task, start) {
  const now = await readTextSnapshot(task.path)
  const files = []
  let budget = STORE_PATCH_BUDGET
  let i = 0
  const paths = [...new Set([...start.files.keys(), ...now.keys()])].sort()
  for (const rel of paths) {
    if (++i % 16 === 0) await yieldLoop()
    const a = start.files.get(rel)
    const b = now.get(rel)
    if (a && b && a.bin && b.bin) continue
    // 仅行尾符（CRLF↔LF）不同不算修改，避免整文件被误报为 -N/+N
    const same = a && b && !a.bin && !b.bin &&
      a.text.replace(/\r\n/g, '\n') === b.text.replace(/\r\n/g, '\n')
    if (same) continue
    const status = !a ? 'added' : !b ? 'deleted' : 'modified'
    const file = { path: rel, status, adds: 0, dels: 0, patch: '' }
    if (a && b && (a.bin || b.bin)) {
      file.binary = true
    } else if (!a) {
      const lines = String(b.text || '').replace(/\n$/, '').split(/\r?\n/).length
      file.adds = lines
      file.patch = budget > 0 ? coarsePatch(b.text, '+') : ''
    } else if (!b) {
      const lines = String(a.text || '').replace(/\n$/, '').split(/\r?\n/).length
      file.dels = lines
      file.patch = budget > 0 ? coarsePatch(a.text, '-') : ''
    } else {
      const hunk = await unifiedDiff(a.text, b.text)
      const counts = addDelOf(hunk)
      file.adds = counts.adds
      file.dels = counts.dels
      file.patch = budget > 0 ? hunksOnly(hunk) : ''
    }
    if (file.patch) file.patch = capStoredPatch(file.patch)
    if (file.patch) budget -= file.patch.length
    files.push(file)
  }
  return { files, note: '' }
}

// 本次问答的改动：把「问答前」脏文件内容快照与「回答后」当前内容逐文件 diff；
// 开始时干净的文件以 HEAD 版本为基线，从而只显示这一轮问答产生的改动（而非整个 git diff vs HEAD）。
async function gitTurnDiffContent(task, env, start) {
  const git = gitFor(env, task.path)
  const statusNow = parseGitStatus(await git(['status', '--porcelain=v1']) || '')
  const headNow = (await git(['rev-parse', 'HEAD']) || '').trim()
  const startFiles = start.files
  // AI 可能在本轮里 git add/commit：提交后工作区是干净的，必须把 start.head..HEAD 的提交差异也纳入
  const committed = new Set()
  if (start.head && headNow && start.head !== headNow) {
    const raw = await git(['diff', '--name-status', '--find-renames', `${start.head}..${headNow}`]) || ''
    for (const line of String(raw).split(/\r?\n/)) {
      const parts = line.split('\t')
      if (parts.length >= 2) committed.add(parts[1])
      if (parts.length >= 3) committed.add(parts[2])
    }
  }
  const cand = new Set([...startFiles.keys(), ...statusNow.keys(), ...committed])
  const paths = [...cand].sort()
  const files = []
  let budget = STORE_PATCH_BUDGET
  let i = 0
  for (const p of paths) {
    if (SKIP_FILES.test(p)) continue
    if (++i % 16 === 0) await yieldLoop()
    let a
    if (startFiles.has(p)) {
      const s = startFiles.get(p)
      a = (s && s.missing) ? null : s
    } else if (start.head) {
      // 开始时文件是干净的：基线必须是「本轮开始时的 HEAD」，不能用当前 HEAD（可能已被 AI 提交覆盖）
      const blob = await git(['show', `${start.head}:${p}`])
      if (blob == null) a = null
      else if (blob.length > TURN_TEXT_LIMIT || blob.includes('\u0000')) a = { bin: true, text: '' }
      else a = { text: blob }
    } else {
      a = null
    }
    const b = await readFileSnapshot(path.join(task.path, p))
    if (!a && !b) continue
    if (a && b && a.bin && b.bin) continue
    const same = a && b && !a.bin && !b.bin &&
      a.text.replace(/\r\n/g, '\n') === b.text.replace(/\r\n/g, '\n')
    if (same) continue
    const status = !a ? 'added' : !b ? 'deleted' : 'modified'
    const file = { path: p, status, adds: 0, dels: 0, patch: '' }
    if (a && b && (a.bin || b.bin)) {
      file.binary = true
    } else if (!a) {
      const lines = String(b.text || '').replace(/\n$/, '').split(/\r?\n/).length
      file.adds = lines
      file.patch = budget > 0 ? coarsePatch(b.text, '+') : ''
    } else if (!b) {
      const lines = String(a.text || '').replace(/\n$/, '').split(/\r?\n/).length
      file.dels = lines
      file.patch = budget > 0 ? coarsePatch(a.text, '-') : ''
    } else {
      const hunk = await unifiedDiff(a.text, b.text)
      const counts = addDelOf(hunk)
      file.adds = counts.adds
      file.dels = counts.dels
      file.patch = budget > 0 ? hunksOnly(hunk) : ''
    }
    if (file.patch) file.patch = capStoredPatch(file.patch)
    if (file.patch) budget -= file.patch.length
    files.push(file)
  }
  const note = headNow && start.head && headNow !== start.head ? '存在新提交，已包含提交差异' : ''
  return { files, note }
}

async function gitTurnDiff(task, env, start) {
  if (start && start.files instanceof Map) return await gitTurnDiffContent(task, env, start)
  const git = gitFor(env, task.path)
  const statusNow = await git(['status', '--porcelain=v1']) || ''
  const headNow = (await git(['rev-parse', 'HEAD']) || '').trim()
  // 有 start.head 时直接和「本轮开始时的提交」比，AI 中途 commit 的差异也会包含进来
  const patchNow0 = start.head
    ? (await git(['diff', '--no-color', '-U3', start.head]) || '')
    : ((await git(['diff', '--no-color', '-U3']) || '') + (await git(['diff', '--cached', '--no-color', '-U3']) || ''))
  const patchNow = patchNow0.length > MAX_PATCH_PARSE ? patchNow0.slice(0, MAX_PATCH_PARSE) : patchNow0
  const prev = parseGitStatus(start.status)
  const now = parseGitStatus(statusNow)
  await yieldLoop()
  const blocks = splitPatchBlocks(patchNow)
  const files = []
  let budget = STORE_PATCH_BUDGET
  const paths = [...new Set([...now.keys(), ...blocks.keys()])].sort((x, y) => x.localeCompare(y))
  for (const p of paths) {
    const code = now.get(p) || ''
    if (prev.get(p) === code && !blocks.has(p)) continue
    const block = blocks.get(p) || ''
    const counts = addDelOf(block)
    const file = { path: p, status: statusOf(code || 'M'), adds: counts.adds, dels: counts.dels, patch: '' }
    if (block && budget > 0) {
      const text = capStoredPatch(block)
      file.patch = text
      budget -= text.length
    }
    files.push(file)
  }
  const note = headNow && start.head && headNow !== start.head ? '存在新提交，已包含提交差异' : ''
  return { files, note }
}

async function turnDiff(task, env, start) {
  if (!task || !task.path || !start) return null
  const e = env || resolveEnv(task.path, {})
  try {
    if (start.kind === 'local' && readableLocally(task.path, e)) return await localTurnDiff(task, start)
    if (start.kind === 'git') return await gitTurnDiff(task, e, start)
  } catch {}
  return null
}

// 文件树装饰用：返回任务目录（root）相对工作区的 git 状态条目。
// 路径统一转成「root 相对」的正斜杠形式，供渲染层按绝对路径匹配（M/A/U/D/R…）。
async function repoStatus(task, env, root) {
  const dir = root || (task && task.path)
  if (!dir) return { isGit: false, entries: [] }
  const e = env || resolveEnv(dir, {})
  try {
    const git = gitFor(e, dir)
    // 一次 rev-parse 同时拿两个值，远端少一次 SSH 连接/握手
    const probe = (await git(['rev-parse', '--is-inside-work-tree', '--show-prefix']) || '').trim().split(/\r?\n/)
    if ((probe[0] || '').trim() !== 'true') return { isGit: false, entries: [] }
    // 第二行是 --show-prefix：当前目录相对仓库根（含尾斜杠；目录即仓库根时为空）
    const prefix = (probe[1] || '').trim()
    const raw = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    const entries = []
    const tokens = String(raw || '').split('\0')
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]
      if (!t || t.length < 4) continue
      const code = t.slice(0, 2).replace(/\s+$/, '')
      let rel = t.slice(3).replace(/\\/g, '/')
      if (/[RC]/.test(code)) i++ // 重命名/复制条目：下一个 token 是原路径，跳过
      if (prefix) {
        if (!rel.startsWith(prefix)) continue // 不在本任务目录内
        rel = rel.slice(prefix.length)
      }
      if (!rel) continue
      entries.push({ rel, code })
      if (entries.length >= 5000) break
    }
    return { isGit: true, entries }
  } catch {
    return { isGit: false, entries: [] }
  }
}

// ---------- 编辑器行内改动装饰：按文件就近找所属仓库，取 HEAD 版本作为基线 ----------

// 在指定目录跑 git（本地/UNC 直读）；远程 ssh:// 暂不支持行内装饰，返回 isGit=false 交上层忽略
function runGitIn(dir, args, timeout) {
  return runFile('git', ['-C', dir, ...args], timeout)
}

// 取文件在其所属仓库 HEAD 中的内容。就近用文件所在目录执行 git，
// 因此仓库是任务根、祖先目录，或某个子文件夹都能正确命中。
const origCache = new Map()   // filePath -> { at, isGit, tracked, text }
const ORIG_TTL = 5000

async function fileOriginal(task, env, filePath) {
  if (/^ssh:\/\//i.test(String(filePath))) return { isGit: false, tracked: false, text: '' }
  const hit = origCache.get(filePath)
  if (hit && Date.now() - hit.at < ORIG_TTL) return hit
  let res = { isGit: false, tracked: false, text: '' }
  try {
    const dir = path.dirname(filePath)
    const inside = (await runGitIn(dir, ['rev-parse', '--is-inside-work-tree']) || '').trim()
    if (inside === 'true') {
      const name = path.basename(filePath)
      const blob = await runGitIn(dir, ['show', 'HEAD:./' + name])
      res = { isGit: true, tracked: blob !== null, text: blob == null ? '' : String(blob) }
    }
  } catch {}
  origCache.set(filePath, { at: Date.now(), ...res })
  return { at: Date.now(), ...res }
}

const DIFF_TEXT_LIMIT = 400 * 1024

// 把 unified diff 的 hunk 文本解析成「新文件坐标」的改动区间：
// added 绿、modified 蓝、deleted 红（锚定到删除位置所在的新文件行，渲染层再按模型行数收敛）。
// 连续的非上下文行视为一个变更块：块内既有 - 又有 + 视为「修改」，只有 + 为「新增」，只有 - 为「删除」。
function parseHunkChanges(hunkText) {
  const added = [], modified = [], deleted = []
  const lines = String(hunkText || '').split(/\r?\n/)
  let newLine = 0
  let block = null
  const flush = () => {
    if (!block) return
    if (block.neg === 0 && block.pos.length) {
      added.push([block.pos[0], block.pos[block.pos.length - 1]])
    } else if (block.pos.length) {
      modified.push([block.pos[0], block.pos[block.pos.length - 1]])
      deleted.push(block.startNew)
    } else if (block.neg > 0) {
      deleted.push(block.startNew)
    }
    block = null
  }
  for (const line of lines) {
    if (line.startsWith('@@')) {
      flush()
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (m) newLine = parseInt(m[3], 10) || 0
      continue
    }
    if (line.startsWith('+')) {
      if (!block) block = { neg: 0, pos: [], startNew: newLine }
      block.pos.push(newLine); newLine++
    } else if (line.startsWith('-')) {
      if (!block) block = { neg: 0, pos: [], startNew: newLine }
      block.neg++
    } else if (line.startsWith(' ')) {
      flush(); newLine++
    }
    // “\ No newline at end of file” 等非内容行忽略
  }
  flush()
  const merge = (rs) => {
    rs.sort((a, b) => a[0] - b[0])
    const out = []
    for (const [s, e] of rs) {
      const last = out[out.length - 1]
      if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e)
      else out.push([s, e])
    }
    return out
  }
  return { added: merge(added), modified: merge(modified), deleted: [...new Set(deleted)] }
}

// 计算某文件相对其仓库 HEAD 的行内改动，供编辑器最左侧竖条渲染。
async function fileDiff(task, env, filePath, text) {
  const cur = String(text == null ? '' : text)
  if (cur.length > DIFF_TEXT_LIMIT) return { isGit: false, skipped: true }
  const orig = await fileOriginal(task, env, filePath)
  if (!orig.isGit) return { isGit: false }
  if (!orig.tracked) return { isGit: true, tracked: false, wholeFile: true }
  const a = orig.text.replace(/\r\n/g, '\n')
  const b = cur.replace(/\r\n/g, '\n')
  if (a === b) return { isGit: true, tracked: true, added: [], modified: [], deleted: [] }
  let hunk = ''
  try { hunk = await unifiedDiff(orig.text, cur) } catch {}
  return { isGit: true, tracked: true, ...parseHunkChanges(hunk) }
}

// 文件树用：在 root（任务目录）范围内聚合「根/祖先仓」与各子目录仓库的状态条目。
// 子仓发现仅对本地目录做（远程逐个探测代价过高，退回根仓状态）。
// 文件树 Git 装饰：远端每次都要开 SSH 跑 git status，来回切任务时缓存一小段时间；
// 本地深扫子仓库也可能较慢，同样缓存。显式刷新（force）时绕过。
const repoStatusCache = new Map()
const STATUS_TTL_REMOTE = 15000
const STATUS_TTL_LOCAL = 5000

async function repoStatusDeep(task, env, root, opts) {
  const dir = root || (task && task.path)
  if (!dir) return { isGit: false, entries: [] }
  const e = env || resolveEnv(dir, {})
  const remote = e.kind === 'ssh' || /^ssh:\/\//i.test(String(dir))
  const ttl = remote ? STATUS_TTL_REMOTE : STATUS_TTL_LOCAL
  const key = String((task && task.id) || '') + '|' + dir
  const hit = repoStatusCache.get(key)
  if (!(opts && opts.force) && hit && Date.now() - hit.at < ttl) return hit.res
  const out = []
  const seen = new Set()
  const addRepo = async (repoDir, prefixRel) => {
    let r
    try { r = await repoStatus(task, e, repoDir) } catch { return }
    if (!r || !r.isGit) return
    for (const en of r.entries) {
      const rel = prefixRel ? (prefixRel + '/' + en.rel) : en.rel
      if (seen.has(rel)) continue
      seen.add(rel)
      out.push({ rel, code: en.code })
    }
  }
  await addRepo(dir, '')
  if (e.kind === 'local' && !/^ssh:\/\//i.test(dir)) {
    let dirs = 0
    const walk = async (abs, rel, depth) => {
      if (depth > 6 || dirs >= 4000 || out.length >= 6000) return
      let entries
      try { entries = await fs.promises.readdir(abs, { withFileTypes: true }) } catch { return }
      dirs++
      if (rel && entries.some((x) => x.name === '.git')) await addRepo(abs, rel)
      for (const ent of entries) {
        if (!ent.isDirectory()) continue
        const nm = ent.name
        if (nm === '.git' || SKIP_DIRS.has(nm) || nm.startsWith('.')) continue
        await walk(path.join(abs, nm), rel ? rel + '/' + nm : nm, depth + 1)
        if (out.length >= 6000) return
      }
    }
    await walk(dir, '', 0)
  }
  const res = { isGit: out.length > 0, entries: out }
  repoStatusCache.set(key, { at: Date.now(), res })
  return res
}

module.exports = { collect, saveCheckpoint, saveBaseline, checkpoint, parseMeta, snapshotTree, diffSnapshots, captureTurn, turnDiff, repoStatus, repoStatusDeep, fileOriginal, fileDiff }
