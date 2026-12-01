// 笔记库 + llmwiki（检索式知识库）：
// - 笔记库 = 一个隐藏的 tasks 行（type/scope 'note'），复用工作台的三面板与对话；
// - 笔记为 vaultDir() 下受支持格式的文件（md/txt/代码/html/图片/pdf/office…）；
// - llmwiki = 对笔记正文的检索索引（落盘缓存），写笔记即更新（实时）；
// - wikiQuery 作为「默认接口」供任务按需检索笔记片段。
const fs = require('fs')
const path = require('path')
const os = require('os')
const { getStore } = require('./store')
const docs = require('./docExtract')

const DEFAULT_NOTE_EXT = '.md'
const INDEX_VERSION = 1
const INDEX_READ_LIMIT = 400 * 1024   // 单条笔记参与索引的最大字符数
const WIKI_TOP_K = 3                  // 单次检索返回的笔记数
const WIKI_EXCERPT = 1500             // 单条命中片段长度
const SUMMARY_MAX_NOTES = 40
const SUMMARY_MAX_CHARS = 2000

function appDataDir() {
  if (process.env.APPDATA) return process.env.APPDATA
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support')
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
}

function vaultDir() {
  // 测试/隔离：DB 路径被覆盖时，笔记目录与 DB 同目录，避免污染真实用户数据
  if (process.env.ZZWORK_DB_PATH) return path.join(path.dirname(process.env.ZZWORK_DB_PATH), 'notes')
  return path.join(appDataDir(), 'zzwork', 'notes')
}

// 检索索引缓存：与笔记目录同级，不污染笔记本身
function indexFile() { return path.join(path.dirname(vaultDir()), 'notes-index.json') }

function parseMeta(m) {
  try { return typeof m === 'string' ? JSON.parse(m || '{}') : (m || {}) } catch { return {} }
}
function isNotesVaultTask(t) {
  if (!t) return false
  if (t.scope === 'note' || t.type === 'note') return true
  return parseMeta(t.meta).notesVault === true
}

// 惰性创建（或取回）笔记库任务；建立目录
function ensureVault() {
  const S = getStore()
  const dir = vaultDir()
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  let vault = S.listTasks().find(isNotesVaultTask)
  if (!vault) {
    vault = S.createTask({
      name: '笔记库', type: 'note', scope: 'note', status: 'active',
      path: dir, agentId: 'builtin', meta: { notesVault: true }
    })
  } else if (vault.path !== dir) {
    try { vault = S.updateTask(vault.id, { path: dir }) } catch {}
  }
  return { taskId: vault.id, path: dir }
}

// ---------- 文件操作 ----------

function noteTitleFromFile(file) {
  return path.basename(file, path.extname(file))
}

function sanitizeName(name) {
  const s = String(name || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').trim().replace(/\s+/g, ' ').slice(0, 80)
  return s || '新笔记'
}

function stripMd(text) {
  return String(text || '')
    .replace(/^#+\s*/gm, '')
    .replace(/[*_`>~-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// 路径必须落在笔记库目录内（笔记本=子目录，笔记=文件）
function assertInsideVault(p) {
  const root = path.resolve(vaultDir())
  const t = path.resolve(String(p || ''))
  if (t !== root && !t.startsWith(root + path.sep)) throw new Error('路径超出笔记库')
  return t
}

function insideVault(p) {
  try { assertInsideVault(p); return true } catch { return false }
}

// 递归收集笔记文件（跳过隐藏目录）
function walkNoteFiles(dir, acc) {
  const out = acc || []
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) walkNoteFiles(full, out)
    else if (docs.isSupportedName(e.name)) out.push(full)
  }
  return out
}

function listNoteFiles() { return walkNoteFiles(vaultDir(), []) }

// 笔记相对笔记库的所在笔记本（根目录为空串）
function noteRelFolder(file) {
  const rel = path.relative(vaultDir(), path.dirname(file))
  return rel.split(path.sep).join('/')
}

function noteMeta(file) {
  let st
  try { st = fs.statSync(file) } catch { return null }
  const ext = path.extname(file).toLowerCase()
  const kind = docs.kindOf(file)
  let snippet = ''
  if (docs.isTextKind(kind)) {
    let body = ''
    try { body = fs.readFileSync(file, 'utf8').slice(0, 8 * 1024) } catch {}
    if (ext === '.html' || ext === '.htm') body = docs.stripHtml(body)
    snippet = stripMd(body).slice(0, 120)
  } else {
    snippet = kind === 'image' ? '图片' : kind === 'pdf' ? 'PDF 文档' : kind === 'office' ? 'Office 文档' : '文档'
  }
  return {
    name: noteTitleFromFile(file),
    path: file,
    folder: noteRelFolder(file),
    kind,
    ext: ext.replace(/^\./, ''),
    mtime: st.mtimeMs || Date.parse(st.mtime) || 0,
    size: st.size || 0,
    snippet
  }
}

function listNotes() {
  const out = []
  for (const file of listNoteFiles()) {
    const n = noteMeta(file)
    if (n) out.push(n)
  }
  out.sort((a, b) => b.mtime - a.mtime)
  return out
}

// ---------- 手动排序（按笔记本分别记录笔记本与笔记的顺序） ----------
let noteOrder = null

function orderFile() { return path.join(path.dirname(vaultDir()), 'notes-order.json') }
function ensureOrder() {
  if (noteOrder) return noteOrder
  try {
    const j = JSON.parse(fs.readFileSync(orderFile(), 'utf8'))
    noteOrder = (j && typeof j === 'object' && j.order && typeof j.order === 'object') ? j.order : {}
  } catch { noteOrder = {} }
  return noteOrder
}
function persistOrder() {
  try {
    const tmp = orderFile() + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, order: ensureOrder() }), 'utf8')
    fs.renameSync(tmp, orderFile())
  } catch {}
}

// 按已记录的顺序重排：命中的按记录顺序在前，未记录的保持默认排序在后
function reorderByTokens(list, tokens, keyOf, defaultCmp) {
  list.sort(defaultCmp)
  if (!Array.isArray(tokens) || !tokens.length) return list
  const rank = new Map()
  tokens.forEach((t, i) => rank.set(String(t), i))
  const known = [], rest = []
  for (const it of list) { if (rank.has(keyOf(it))) known.push(it); else rest.push(it) }
  known.sort((a, b) => rank.get(keyOf(a)) - rank.get(keyOf(b)))
  return known.concat(rest)
}

// 笔记本（目录）树：node = { name, path, rel, dirs: [...], notes: [...] }
function buildTree(dir, rel) {
  const base = { name: rel ? path.basename(dir) : '笔记库', path: dir, rel: rel || '', dirs: [], notes: [] }
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return base }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const full = path.join(dir, e.name)
    const childRel = rel ? rel + '/' + e.name : e.name
    if (e.isDirectory()) {
      base.dirs.push(buildTree(full, childRel))
    } else if (docs.isSupportedName(e.name)) {
      const n = noteMeta(full)
      if (n) base.notes.push(n)
    }
  }
  const byName = (a, b) => String(a.name).localeCompare(String(b.name), 'zh')
  const ord = ensureOrder()[base.rel] || {}
  base.dirs = reorderByTokens(base.dirs, ord.dirs, (d) => d.name, byName)
  base.notes = reorderByTokens(base.notes, ord.notes, (n) => path.basename(n.path), (a, b) => b.mtime - a.mtime)
  return base
}

// 保存某笔记本内（笔记本或笔记）的新顺序
function reorderNotes({ parentRel, kind, tokens } = {}) {
  const rel = String(parentRel == null ? '' : parentRel).replace(/^[/\\]+|[/\\]+$/g, '')
  const dir = rel ? assertInsideVault(path.join(vaultDir(), rel.split('/').join(path.sep))) : vaultDir()
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error('目录不存在')
  if (kind !== 'dir' && kind !== 'note') throw new Error('无效的排序类型')
  const ord = ensureOrder()
  const bucket = ord[rel] || (ord[rel] = {})
  bucket[kind === 'dir' ? 'dirs' : 'notes'] = Array.isArray(tokens) ? tokens.map((t) => String(t)) : []
  persistOrder()
  return { ok: true }
}

function notesTree() { return buildTree(vaultDir(), '') }

function readNote(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

function writeNote(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, String(content == null ? '' : content), 'utf8')
  updateIndexEntry(file)
  return { path: file, name: noteTitleFromFile(file) }
}

// 在指定目录下取一个不冲突的文件路径（dir 缺省为笔记库根）
function uniquePath(base, dir, ext) {
  const root = dir ? assertInsideVault(dir) : vaultDir()
  try { fs.mkdirSync(root, { recursive: true }) } catch {}
  const e = ext || DEFAULT_NOTE_EXT
  let file = path.join(root, base + e)
  let i = 2
  while (fs.existsSync(file)) file = path.join(root, `${base}-${i++}${e}`)
  return file
}

// 取得合法且存在的目标目录（用于新建笔记/笔记本时的父级）
function resolveDir(dir) {
  const root = vaultDir()
  const target = dir ? assertInsideVault(dir) : root
  try { fs.mkdirSync(target, { recursive: true }) } catch {}
  return target
}

function createNote(name, parentDir) {
  const base = sanitizeName(name)
  const file = uniquePath(base, parentDir)
  fs.writeFileSync(file, `# ${base}\n\n`, 'utf8')
  updateIndexEntry(file)
  return { path: file, name: noteTitleFromFile(file), folder: noteRelFolder(file), content: `# ${base}\n\n` }
}

function renameNote(file, newName) {
  const ext = path.extname(file) || DEFAULT_NOTE_EXT
  let base = sanitizeName(newName)
  const typedExt = path.extname(base)
  if (typedExt && typedExt.toLowerCase() === ext.toLowerCase()) base = base.slice(0, -typedExt.length)
  const dir = path.dirname(file)
  const target = path.join(dir, base + ext)
  if (path.resolve(target) === path.resolve(file)) return { path: file, name: noteTitleFromFile(file) }
  if (fs.existsSync(target)) throw new Error('同名笔记已存在')
  fs.renameSync(file, target)
  removeIndexEntry(file)
  removeIndexEntry(target)
  return { path: target, name: noteTitleFromFile(target) }
}

function deleteNote(file) {
  const src = assertInsideVault(file)
  if (!fs.existsSync(src) || !fs.statSync(src).isFile()) return { ok: true }
  const id = trashId()
  const dest = path.join(trashDir(), id, path.basename(src))
  try { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.renameSync(src, dest) }
  catch (e) { throw new Error('移入回收站失败：' + e.message) }
  removeIndexEntry(src)
  const ext = path.extname(src).toLowerCase()
  ensureTrash().push({ id, name: noteTitleFromFile(src), isDir: false, from: src, kind: docs.kindOf(src), ext: ext.replace(/^\./, ''), at: Date.now() })
  persistTrash()
  return { ok: true, id }
}

// 从外部导入文件到笔记库（不传 paths 时弹系统选择框）
async function importFiles(paths, dir) {
  let list = Array.isArray(paths) ? paths.filter(Boolean) : []
  if (!list.length) {
    const { dialog } = require('electron')
    const r = await dialog.showOpenDialog({ title: '导入到笔记库', properties: ['openFile', 'multiSelections'] })
    if (r.canceled || !r.filePaths.length) return { imported: [] }
    list = r.filePaths
  }
  const dest = resolveDir(dir)
  const imported = []
  for (const src of list) {
    try {
      if (!fs.statSync(src).isFile()) continue
      const ext = path.extname(src).toLowerCase()
      const target = uniquePath(path.basename(src, path.extname(src)), dest, ext)
      fs.copyFileSync(src, target)
      imported.push({ path: target, name: noteTitleFromFile(target), kind: docs.kindOf(target) })
    } catch {}
  }
  return { imported }
}

// ---------- 笔记本（子目录）----------

function sanitizeBookName(name) {
  const s = String(name || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').trim().replace(/\s+/g, ' ').slice(0, 80)
  return s || '新笔记本'
}

function uniqueDir(parentDir, base) {
  let dir = path.join(parentDir, base)
  let i = 2
  while (fs.existsSync(dir)) dir = path.join(parentDir, `${base}-${i++}`)
  return dir
}

function createNotebook(name, parentDir) {
  const base = sanitizeBookName(name)
  const parent = resolveDir(parentDir)
  const dir = uniqueDir(parent, base)
  fs.mkdirSync(dir, { recursive: true })
  return { path: dir, name: path.basename(dir), rel: noteRelFolder(path.join(dir, '.x')) }
}

function renameNotebook(dir, newName) {
  const base = sanitizeBookName(newName)
  const parent = path.dirname(dir)
  const target = path.join(parent, base)
  if (path.resolve(target) === path.resolve(dir)) return { path: dir, name: path.basename(dir) }
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error('笔记本不存在')
  if (fs.existsSync(target)) throw new Error('同名笔记本已存在')
  fs.renameSync(dir, target)
  // 重命名目录后，索引内的路径全部失效，按前缀清掉（下次检索按新路径重新抽取）
  invalidatePath(dir)
  return { path: target, name: path.basename(target) }
}

function deleteNotebook(dir) {
  const target = assertInsideVault(dir)
  if (path.resolve(target) === path.resolve(vaultDir())) throw new Error('不能删除笔记库根目录')
  if (!fs.existsSync(target)) return { ok: true }
  const id = trashId()
  const dest = path.join(trashDir(), id, path.basename(target))
  try { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.renameSync(target, dest) }
  catch (e) { throw new Error('移入回收站失败：' + e.message) }
  invalidatePath(target)
  ensureTrash().push({ id, name: path.basename(target), isDir: true, from: target, at: Date.now() })
  persistTrash()
  return { ok: true, id }
}

// ---------- 笔记回收站 ----------
// 删除的笔记/笔记本移入 vault/.trash/<id>/，并记录 manifest，可恢复/彻底删除。
// .trash 为隐藏目录，buildTree 与索引都会跳过。
let trashEntries = null

function trashDir() { return path.join(vaultDir(), '.trash') }
function trashManifest() { return path.join(trashDir(), 'manifest.json') }
function trashId() { return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) }
function trashItemPath(entry) { return path.join(trashDir(), entry.id, path.basename(entry.from)) }

function ensureTrash() {
  if (trashEntries) return trashEntries
  try {
    const j = JSON.parse(fs.readFileSync(trashManifest(), 'utf8'))
    trashEntries = Array.isArray(j && j.items) ? j.items : []
  } catch { trashEntries = [] }
  return trashEntries
}

function persistTrash() {
  try {
    fs.mkdirSync(trashDir(), { recursive: true })
    const tmp = trashManifest() + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, items: ensureTrash() }), 'utf8')
    fs.renameSync(tmp, trashManifest())
  } catch {}
}

function listTrash() { return ensureTrash().slice().sort((a, b) => b.at - a.at) }

function restoreTrash(id) {
  const arr = ensureTrash()
  const idx = arr.findIndex((e) => e.id === id)
  if (idx < 0) throw new Error('回收站项不存在')
  const e = arr[idx]
  const phys = trashItemPath(e)
  if (!fs.existsSync(phys)) { arr.splice(idx, 1); persistTrash(); throw new Error('原文件已丢失，无法恢复') }
  const parent = path.dirname(e.from)
  fs.mkdirSync(parent, { recursive: true })
  let target = e.from
  if (fs.existsSync(target)) {
    if (e.isDir) target = uniqueDir(parent, path.basename(e.from))
    else { const ext = path.extname(e.from); target = uniquePath(path.basename(e.from, ext), parent, ext) }
  }
  try { fs.renameSync(phys, target) } catch (err) { throw new Error('恢复失败：' + err.message) }
  if (e.isDir) { try { for (const f of walkNoteFiles(target, [])) updateIndexEntry(f) } catch {} }
  else updateIndexEntry(target)
  arr.splice(idx, 1)
  persistTrash()
  try { fs.rmdirSync(path.join(trashDir(), e.id)) } catch {}
  return { ok: true, path: target, name: e.name, isDir: !!e.isDir }
}

function purgeTrash(id) {
  const arr = ensureTrash()
  const idx = arr.findIndex((e) => e.id === id)
  if (idx < 0) return { ok: true }
  try { fs.rmSync(path.join(trashDir(), id), { recursive: true, force: true }) } catch {}
  arr.splice(idx, 1)
  persistTrash()
  return { ok: true }
}

function emptyNoteTrash() {
  const arr = ensureTrash()
  const count = arr.length
  for (const e of arr) { try { fs.rmSync(path.join(trashDir(), e.id), { recursive: true, force: true }) } catch {} }
  arr.length = 0
  persistTrash()
  return { ok: true, count }
}

// 将笔记移动到目标笔记本目录（targetDir 必须在笔记库内）
function moveNote(file, targetDir) {
  const src = assertInsideVault(file)
  if (!fs.existsSync(src) || !fs.statSync(src).isFile()) throw new Error('笔记不存在')
  const dest = resolveDir(targetDir)
  const target = path.join(dest, path.basename(src))
  if (path.resolve(target) === path.resolve(src)) return { path: src, name: noteTitleFromFile(src), folder: noteRelFolder(src) }
  if (fs.existsSync(target)) throw new Error('目标笔记本已存在同名笔记')
  fs.renameSync(src, target)
  removeIndexEntry(src)
  removeIndexEntry(target)
  return { path: target, name: noteTitleFromFile(target), folder: noteRelFolder(target) }
}

// ---------- 检索索引（落盘缓存，异步抽取）----------

let index = null        // Map<absPath, { name, kind, size, mtime, text }>
let refreshing = null

function loadPersistedIndex() {
  const map = new Map()
  try {
    const raw = JSON.parse(fs.readFileSync(indexFile(), 'utf8'))
    if (raw && raw.version === INDEX_VERSION && raw.entries) {
      for (const [file, rec] of Object.entries(raw.entries)) {
        if (rec && typeof rec === 'object') map.set(path.resolve(file), rec)
      }
    }
  } catch {}
  return map
}

function persistIndex() {
  if (!index) return
  try {
    const file = indexFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const entries = {}
    for (const [k, v] of index) entries[k] = v
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ version: INDEX_VERSION, entries }), 'utf8')
    fs.renameSync(tmp, file)
  } catch {}
}

function ensureIndex() { if (!index) index = loadPersistedIndex() }

async function extractFor(file) {
  const abs = path.resolve(file)
  let st = null
  try { st = fs.statSync(abs) } catch {}
  let kind = docs.kindOf(abs)
  let text = ''
  try {
    const r = await docs.extractText(abs)
    if (r.kind) kind = r.kind
    text = String(r.text || '')
  } catch {}
  return {
    name: noteTitleFromFile(abs),
    kind,
    size: st ? st.size : 0,
    mtime: st ? (st.mtimeMs || 0) : 0,
    text: text.slice(0, INDEX_READ_LIMIT)
  }
}

// 与磁盘对齐：读取/新增/修改/删除的条目全部刷新（按 size+mtime 差量）
async function refreshIndex() {
  if (refreshing) return refreshing
  refreshing = (async () => {
    ensureIndex()
    const seen = new Set()
    let changed = false
    for (const file of listNoteFiles()) {
      const abs = path.resolve(file)
      let st = null
      try { st = fs.statSync(abs) } catch { continue }
      seen.add(abs)
      const cur = index.get(abs)
      if (cur && cur.size === st.size && cur.mtime === (st.mtimeMs || 0)) continue
      index.set(abs, await extractFor(abs))
      changed = true
    }
    for (const abs of [...index.keys()]) {
      if (!seen.has(abs)) { index.delete(abs); changed = true }
    }
    if (changed) persistIndex()
  })().catch(() => {}).finally(() => { refreshing = null })
  return refreshing
}

// 单个文件变化（写/删/改名后调用）：能同步处理的类型立即更新，其余留给下次 refresh 抽取
function updateIndexEntry(file) {
  ensureIndex()
  const abs = path.resolve(file)
  const kind = docs.kindOf(abs)
  if (!docs.isTextKind(kind)) { if (index.delete(abs)) persistIndex(); return }
  try {
    const st = fs.statSync(abs)
    const raw = fs.readFileSync(abs, 'utf8').slice(0, INDEX_READ_LIMIT)
    const text = /\.html?$/i.test(abs) ? docs.stripHtml(raw) : raw
    index.set(abs, { name: noteTitleFromFile(abs), kind, size: st.size, mtime: st.mtimeMs || 0, text })
    persistIndex()
  } catch { if (index.delete(abs)) persistIndex() }
}

function removeIndexEntry(file) {
  ensureIndex()
  if (index.delete(path.resolve(file))) persistIndex()
}

// 供 fs 服务在文件被外部编辑保存后调用（异步抽取，失败静默）
async function noteChanged(file) {
  try {
    const abs = path.resolve(String(file || ''))
    if (!insideVault(abs)) return
    ensureIndex()
    if (!fs.existsSync(abs)) { if (index.delete(abs)) persistIndex(); return }
    index.set(abs, await extractFor(abs))
    persistIndex()
  } catch {}
}

// 按目录前缀清空索引条目（笔记本重命名/删除后调用）
function invalidatePath(prefix) {
  ensureIndex()
  const root = path.resolve(String(prefix || vaultDir()))
  let changed = false
  for (const abs of [...index.keys()]) {
    if (abs === root || abs.startsWith(root + path.sep)) { index.delete(abs); changed = true }
  }
  if (changed) persistIndex()
}

// 中文友好切词：空白/标点分词，CJK 词取整体 + 字符 bigram，拉丁词小写
function tokenize(q) {
  const s = String(q || '').toLowerCase()
  const terms = new Set()
  const chunks = s.split(/[\s,，。；;、:：!！?？/\\()（）\[\]【】"'“”‘’<>《》|]+/).filter(Boolean)
  for (const c of chunks) {
    if (/[一-鿿]/.test(c)) {
      if (c.length >= 2) {
        terms.add(c)
        for (let i = 0; i + 1 < c.length; i++) terms.add(c.slice(i, i + 2))
      } else terms.add(c)
    } else if (c.length >= 2) {
      terms.add(c)
    }
  }
  return [...terms]
}

function countOcc(hay, needle) {
  if (!needle) return 0
  let n = 0, i = 0
  while ((i = hay.indexOf(needle, i)) >= 0) { n++; i += needle.length }
  return n
}

// 取命中附近的一段作为摘录
function excerptOf(text, terms) {
  const lower = String(text || '').toLowerCase()
  let best = -1
  for (const t of terms) {
    const i = lower.indexOf(t)
    if (i >= 0 && (best < 0 || i < best)) best = i
  }
  if (best < 0) return String(text || '').slice(0, WIKI_EXCERPT)
  const start = Math.max(0, best - 200)
  return String(text || '').slice(start, start + WIKI_EXCERPT)
}

// llmwiki 检索：返回最相关的若干笔记片段（纯检索，不调模型）
async function wikiQuery(q, opts) {
  const query = String(q || '').trim()
  if (!query) return { q: query, results: [] }
  const terms = tokenize(query)
  if (!terms.length) return { q: query, results: [] }
  await refreshIndex()
  const limit = Math.max(1, Math.min(200, Number(opts && opts.limit) || WIKI_TOP_K))
  const scored = []
  for (const [file, rec] of index) {
    const title = String(rec.name || '').toLowerCase()
    const body = String(rec.text || '').toLowerCase()
    let score = 0
    for (const t of terms) {
      score += countOcc(title, t) * 3
      score += countOcc(body, t)
    }
    if (score > 0) scored.push({ file, rec, score })
  }
  scored.sort((a, b) => b.score - a.score)
  const results = scored.slice(0, limit).map(({ file, rec, score }) => ({
    name: rec.name, path: file, folder: noteRelFolder(file), kind: rec.kind,
    ext: path.extname(file).slice(1).toLowerCase(),
    excerpt: excerptOf(rec.text, terms), score
  }))
  return { q: query, results }
}

// 列表页搜索：按标题/内容子串过滤（面向交互，宽松匹配）
function searchNotes(q) {
  const f = String(q || '').trim().toLowerCase()
  const all = listNotes()
  if (!f) return all
  return all.filter((n) => String(n.name).toLowerCase().includes(f) || String(n.snippet).toLowerCase().includes(f))
}

// 紧凑概要（注入系统提示词）：标题 + 首行，总量受限
function notesSummary() {
  const notes = listNotes()
  if (!notes.length) return ''
  const lines = []
  let total = 0
  for (const n of notes.slice(0, SUMMARY_MAX_NOTES)) {
    const line = `- ${n.name}${n.snippet ? '：' + n.snippet.slice(0, 60) : ''}`
    if (total + line.length > SUMMARY_MAX_CHARS) break
    lines.push(line)
    total += line.length + 1
  }
  return lines.join('\n')
}

// ---------- 跨任务写笔记（@@NOTE）----------
// 任务不能直接改笔记目录（沙箱之外），统一由本服务落盘，并记录到笔记库的隐藏会话。

const OP_LABEL = { create: '新建', append: '追加', overwrite: '覆盖' }

// 仅在与可编辑文本笔记同名时复用（避免覆盖图片/PDF/Office）
function findNoteByTitle(title) {
  const t = String(title || '').trim().toLowerCase()
  if (!t) return null
  return listNotes().find((n) => docs.isTextKind(n.kind) && String(n.name).toLowerCase() === t) || null
}

// 笔记库的隐藏「笔记操作」会话（kind='ask' 以便被视为隐藏、不被当成主会话）
function noteOpsSession(S, vaultTaskId) {
  S.ensureSession(vaultTaskId)
  const list = S.listSessions(vaultTaskId).filter((s) => s.kind === 'ask' && parseMeta(s.meta).notesOps === true)
  if (list.length) return list[0]
  return S.createSession({ taskId: vaultTaskId, kind: 'ask', title: '笔记操作', agentId: 'builtin', modelId: '', meta: { notesOps: true } })
}

// ---------- 隐藏会话对笔记的改动（待用户确认/撤销） ----------
const CHANGES_MAX = 500
let pendingChanges = null

function changesFile() { return path.join(path.dirname(vaultDir()), 'notes-changes.json') }

function ensureChanges() {
  if (pendingChanges) return pendingChanges
  try {
    const j = JSON.parse(fs.readFileSync(changesFile(), 'utf8'))
    pendingChanges = Array.isArray(j && j.changes) ? j.changes : []
  } catch { pendingChanges = [] }
  return pendingChanges
}

function persistChanges() {
  try {
    const tmp = changesFile() + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, changes: ensureChanges() }), 'utf8')
    fs.renameSync(tmp, changesFile())
  } catch {}
}

function recordChange(entry) {
  const arr = ensureChanges()
  const id = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const cap = (s) => String(s == null ? '' : s).slice(0, 200000)
  arr.push({ id, at: Date.now(), ...entry, before: cap(entry.before), after: cap(entry.after) })
  if (arr.length > CHANGES_MAX) arr.splice(0, arr.length - CHANGES_MAX)
  persistChanges()
  return id
}

function listChanges() {
  return ensureChanges().slice().sort((a, b) => b.at - a.at)
}

function confirmChange(id) {
  const arr = ensureChanges()
  const i = arr.findIndex((c) => c.id === id)
  if (i < 0) return { ok: false, error: '未找到该改动' }
  arr.splice(i, 1)
  persistChanges()
  return { ok: true }
}

function confirmAllChanges() {
  const arr = ensureChanges()
  const count = arr.length
  arr.length = 0
  persistChanges()
  return { ok: true, count }
}

// 撤销：改前存在的恢复到改前正文；改前不存在的（新建）删除该文件
async function undoChange(id) {
  const arr = ensureChanges()
  const i = arr.findIndex((c) => c.id === id)
  if (i < 0) return { ok: false, error: '未找到该改动' }
  const rec = arr[i]
  try {
    const abs = assertInsideVault(rec.path)
    if (rec.existed) {
      writeNote(abs, rec.before == null ? '' : rec.before)
    } else if (fs.existsSync(abs)) {
      fs.rmSync(abs, { force: true })
      try { await noteChanged(abs) } catch {}
    }
  } catch (e) {
    return { ok: false, error: e.message }
  }
  arr.splice(i, 1)
  persistChanges()
  return { ok: true, path: rec.path }
}

// op: create（新建，同名自动加后缀）/ append（追加到同名，无则新建）/ overwrite（整篇覆盖同名，无则新建）
function applyNoteOp({ op, title, content, fromName, fromTaskId } = {}) {
  const S = getStore()
  const action = OP_LABEL[op] ? op : 'create'
  const name = sanitizeName(title)
  const body = String(content == null ? '' : content)
  const existing = findNoteByTitle(name)
  const existed = !!existing
  const before = existed ? readNote(existing.path) : ''
  let file, finalName
  if (action === 'append' && existing) {
    file = existing.path
    finalName = existing.name
    writeNote(file, (before.replace(/\s+$/, '') + '\n\n' + body).replace(/^\s+/, ''))
  } else if (action === 'overwrite' && existing) {
    file = existing.path
    finalName = existing.name
    writeNote(file, body || `# ${finalName}\n`)
  } else {
    // 新建（create，或 append/overwrite 但目标不存在）
    const created = createNote(name)
    file = created.path
    finalName = created.name
    writeNote(file, body || `# ${name}\n`)
  }
  const after = readNote(file)
  // 记录到笔记库隐藏会话（任务自身 AI 写入时跳过，避免自指噪音）
  let sessionId = null
  try {
    const vault = ensureVault()
    if (vault && vault.taskId && vault.taskId !== fromTaskId) {
      const sess = noteOpsSession(S, vault.taskId)
      sessionId = sess.id
      const who = fromName || '其他任务'
      const preview = stripMd(body).slice(0, 400)
      S.addMessage(vault.taskId, 'user', `来自任务「${who}」\n问题：${OP_LABEL[action]}笔记《${finalName}》`, { sessionId: sess.id, kind: 'text' })
      S.addMessage(vault.taskId, 'assistant', `已${OP_LABEL[action]}笔记《${finalName}》。${preview ? '\n\n' + preview : ''}`, { sessionId: sess.id, kind: 'text' })
    }
  } catch {}
  // 隐藏会话（跨任务）对笔记的改动 → 记录为待确认项，供用户在任务信息里查看/确认/撤销
  if (sessionId) {
    try {
      recordChange({
        op: action, name: finalName, path: file, existed,
        before, after, fromName: fromName || '其他任务', fromTaskId: fromTaskId || '', sessionId
      })
    } catch {}
  }
  return { ok: true, action, name: finalName, path: file }
}

function register(ipcMain) {
  ipcMain.handle('zz:notes:ensureVault', () => ensureVault())
  ipcMain.handle('zz:notes:list', (e, p) => searchNotes((p && p.q) || ''))
  ipcMain.handle('zz:notes:tree', () => notesTree())
  ipcMain.handle('zz:notes:read', (e, p) => readNote(p.path))
  ipcMain.handle('zz:notes:write', (e, p) => writeNote(p.path, p.content))
  ipcMain.handle('zz:notes:create', (e, p) => createNote(p.name, p.dir))
  ipcMain.handle('zz:notes:rename', (e, p) => renameNote(p.path, p.name))
  ipcMain.handle('zz:notes:delete', (e, p) => deleteNote(p.path))
  ipcMain.handle('zz:notes:move', (e, p) => moveNote(p.path, p.dir))
  ipcMain.handle('zz:notes:reorder', (e, p) => reorderNotes(p || {}))
  ipcMain.handle('zz:notes:import', (e, p) => importFiles(p && p.paths, p && p.dir))
  ipcMain.handle('zz:notes:createNotebook', (e, p) => createNotebook(p.name, p.dir))
  ipcMain.handle('zz:notes:renameNotebook', (e, p) => renameNotebook(p.path, p.name))
  ipcMain.handle('zz:notes:deleteNotebook', (e, p) => deleteNotebook(p.path))
  ipcMain.handle('zz:notes:trash', () => listTrash())
  ipcMain.handle('zz:notes:restoreTrash', (e, p) => restoreTrash(p && p.id))
  ipcMain.handle('zz:notes:purgeTrash', (e, p) => purgeTrash(p && p.id))
  ipcMain.handle('zz:notes:emptyTrash', () => emptyNoteTrash())
  ipcMain.handle('zz:notes:wikiQuery', (e, p) => wikiQuery((p && p.q) || '', { limit: p && p.limit }))
  ipcMain.handle('zz:notes:summary', () => notesSummary())
  ipcMain.handle('zz:notes:applyOp', (e, p) => applyNoteOp(p || {}))
  ipcMain.handle('zz:notes:changes', () => listChanges())
  ipcMain.handle('zz:notes:confirmChange', (e, p) => confirmChange(p && p.id))
  ipcMain.handle('zz:notes:undoChange', (e, p) => undoChange(p && p.id))
  ipcMain.handle('zz:notes:confirmAllChanges', () => confirmAllChanges())
}

module.exports = {
  register, ensureVault, isNotesVaultTask, wikiQuery, notesSummary,
  listNotes, readNote, writeNote, createNote, renameNote, deleteNote, importFiles,
  notesTree, createNotebook, renameNotebook, deleteNotebook, moveNote, reorderNotes,
  listTrash, restoreTrash, purgeTrash, emptyNoteTrash,
  applyNoteOp, noteOpsSession, noteChanged, invalidatePath,
  listChanges, confirmChange, undoChange, confirmAllChanges
}
