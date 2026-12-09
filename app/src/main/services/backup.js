// 数据迁移：把数据库 + 任务目录 + 笔记打包成 zip 归档，导入时回写并修正绝对路径。
// - 导出：SQLite 在线快照保证一致性；任务目录跳过可再生的重型目录（node_modules 等）。
// - 导入：先解压到暂存、改写 tasks.path / workdir，再把当前库备份后替换并重启应用。
// 登录凭证（secrets.json，DPAPI 绑定本机）不随归档迁移，需在新机器重新登录。
const fs = require('fs')
const path = require('path')
const os = require('os')
const { app, dialog } = require('electron')
const { zipSync, unzipSync } = require('fflate')
const { getStore } = require('./store')

const FORMAT_VERSION = 1
// 任务目录内可再生的重型目录：不随归档迁移（可由包管理器/git 重新生成）
const SKIP_DIRS = new Set([
  'node_modules', '.venv', 'venv', 'env', 'dist', 'build', 'out', 'target',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.parcel-cache',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.gradle', '.mvn', 'coverage'
])
const NOTES_JSON = ['notes-index.json', 'notes-order.json', 'notes-changes.json']

function appDataDir() {
  if (process.env.APPDATA) return process.env.APPDATA
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support')
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
}

// 笔记目录与 DB 同级：测试覆盖 ZZWORK_DB_PATH 时随 DB 隔离，生产在 %APPDATA%\zzwork 下
function stateRoot() {
  if (process.env.ZZWORK_DB_PATH) return path.dirname(process.env.ZZWORK_DB_PATH)
  return path.join(appDataDir(), 'zzwork')
}
const notesDir = () => path.join(stateRoot(), 'notes')

const isLocal = (p) => !!p && !/^ssh:\/\//i.test(p) && !/^\\\\wsl/i.test(p)
// 笔记库是隐藏任务，目录单独按笔记迁移，不作为普通任务目录重复打包
const isNotesVault = (t) => !!t && (t.type === 'note' || t.scope === 'note')
const stampNow = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
const sanitizeName = (s) => String(s || 'task').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim() || 'task'
// 归档可能来自另一平台（如 Windows 的 D:\... 在 macOS 上导入）：按 / 和 \ 两种分隔符取末段。
// 只用 path.basename 会把整条异平台路径当成文件名，导入后生成 D__zzwork_xxx 这类目录。
const baseNameAny = (p) => {
  const parts = String(p || '').replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.length ? parts[parts.length - 1] : ''
}

function docsDir() {
  try { return app.getPath('documents') } catch { return os.homedir() }
}
function safeVersion() {
  try { return app.getVersion() } catch { return '' }
}

// 递归收集目录到 { 'rel/posix/path': Uint8Array }（跳过符号链接与重型目录）
function collectDir(files, absDir, prefix, opts) {
  let entries
  try { entries = fs.readdirSync(absDir, { withFileTypes: true }) } catch { return }
  for (const d of entries) {
    if (d.isSymbolicLink()) continue
    const abs = path.join(absDir, d.name)
    const rel = prefix ? prefix + '/' + d.name : d.name
    if (d.isDirectory()) {
      if (opts && opts.skipDirs && opts.skipDirs.has(d.name)) continue
      collectDir(files, abs, rel, opts)
    } else if (d.isFile()) {
      try { files[rel] = new Uint8Array(fs.readFileSync(abs)) } catch {}
    }
  }
}

// 把归档字典中以 prefix 开头的条目写到 destDir
function writeFromFiles(files, prefix, destDir) {
  const pre = prefix ? prefix + '/' : ''
  fs.mkdirSync(destDir, { recursive: true })
  for (const name of Object.keys(files)) {
    if (!name.startsWith(pre)) continue
    const rel = name.slice(pre.length)
    if (!rel) continue
    const out = path.join(destDir, ...rel.split('/'))
    try {
      fs.mkdirSync(path.dirname(out), { recursive: true })
      fs.writeFileSync(out, Buffer.from(files[name]))
    } catch {}
  }
}

// ---- 导出 ----
async function exportArchive(win, opts) {
  const S = getStore()
  let filePath = (opts && opts.filePath) || ''
  if (!filePath) {
    const def = path.join(docsDir(), `zzwork-backup-${stampNow()}.zip`)
    const r = await dialog.showSaveDialog(win || undefined, {
      title: '导出数据归档', defaultPath: def, filters: [{ name: 'Zip 归档', extensions: ['zip'] }]
    })
    if (r.canceled || !r.filePath) return { canceled: true }
    filePath = r.filePath
  }

  const files = {}
  // 1) 数据库快照（一致性）
  const tmpDb = path.join(os.tmpdir(), `zzwork-snap-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
  await S.snapshotTo(tmpDb)
  const dbName = path.basename(S.dbPath)
  files['data/' + dbName] = new Uint8Array(fs.readFileSync(tmpDb))
  try { fs.rmSync(tmpDb, { force: true }) } catch {}

  // 2) 笔记库（含索引/排序/变更等元文件）
  const nd = notesDir()
  const notesIncluded = fs.existsSync(nd)
  if (notesIncluded) collectDir(files, nd, 'notes', {})
  for (const f of NOTES_JSON) {
    const p = path.join(stateRoot(), f)
    if (fs.existsSync(p)) { try { files[f] = new Uint8Array(fs.readFileSync(p)) } catch {} }
  }

  // 3) 任务目录
  const tasks = []
  let idx = 0
  for (const t of S.listTasks()) {
    if (isNotesVault(t)) continue
    const entry = { id: t.id, name: t.name, type: t.type, oldPath: t.path || '', included: false }
    if (t.path && isLocal(t.path) && fs.existsSync(t.path)) {
      const arc = 'tasks/' + idx++
      collectDir(files, t.path, arc, { skipDirs: SKIP_DIRS })
      entry.archivedAs = arc
      entry.included = true
    } else {
      entry.reason = !t.path ? '无目录' : (isLocal(t.path) ? '目录不存在' : '远端目录（不随归档迁移）')
    }
    tasks.push(entry)
  }

  // 4) 清单
  const manifest = {
    formatVersion: FORMAT_VERSION,
    appVersion: safeVersion(),
    exportedAt: new Date().toISOString(),
    platform: process.platform,
    dbKind: S.kind,
    dbFile: dbName,
    workdir: S.workdir || '',
    notesIncluded,
    tasks
  }
  files['manifest.json'] = new Uint8Array(Buffer.from(JSON.stringify(manifest, null, 2)))

  const out = zipSync(files, { level: 6 })
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, out)
  return {
    canceled: false, file: filePath, bytes: out.length, dbKind: S.kind,
    tasks: tasks.filter((x) => x.included).length, total: tasks.length, notes: notesIncluded
  }
}

// ---- 导入：计划（解压 + 改写路径 + 落地任务目录，暂存笔记）----
const plans = new Map()

async function planImport(zipPath, targetRoot) {
  const S = getStore()
  if (!zipPath || !fs.existsSync(zipPath)) throw new Error('归档文件不存在：' + zipPath)
  if (!targetRoot) throw new Error('未选择任务目录迁移到的位置')
  targetRoot = path.resolve(targetRoot)
  fs.mkdirSync(targetRoot, { recursive: true })

  let files
  try { files = unzipSync(new Uint8Array(fs.readFileSync(zipPath))) } catch (e) { throw new Error('无法解压归档：' + e.message) }
  if (!files['manifest.json']) throw new Error('归档缺少 manifest.json，可能不是 zzwork 归档')
  let manifest
  try { manifest = JSON.parse(Buffer.from(files['manifest.json']).toString('utf8')) } catch { throw new Error('manifest.json 解析失败') }
  if (manifest.formatVersion !== FORMAT_VERSION) throw new Error('不支持的归档版本：' + manifest.formatVersion)
  if (manifest.dbKind !== 'sqlite') throw new Error('暂仅支持 SQLite 归档导入')

  const dbName = manifest.dbFile || 'zzwork.db'
  const dbData = files['data/' + dbName]
  if (!dbData) throw new Error('归档缺少数据库文件 data/' + dbName)

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'zzwork-import-'))
  const stagedDb = path.join(staging, dbName)
  fs.writeFileSync(stagedDb, Buffer.from(dbData))

  // 改写暂存库：任务路径指向新目录，工作目录设为所选位置
  const Database = require('better-sqlite3')
  const db = new Database(stagedDb)
  const tasks = []
  const used = new Set()
  try {
    for (const t of manifest.tasks || []) {
      if (!t.included || !t.archivedAs) continue
      const base = sanitizeName(baseNameAny(t.oldPath) || t.name || t.id)
      let dest = path.join(targetRoot, base)
      let k = 2
      while (used.has(dest.toLowerCase())) dest = path.join(targetRoot, base + '-' + (k++))
      used.add(dest.toLowerCase())
      db.prepare('UPDATE tasks SET path=? WHERE id=?').run(dest, t.id)
      tasks.push({ id: t.id, name: t.name, from: t.archivedAs, to: dest })
    }
    db.prepare("INSERT INTO settings (key,value) VALUES ('workdir',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(targetRoot)
    // 笔记库任务目录随笔记一起落到本机笔记目录
    try { db.prepare("UPDATE tasks SET path=? WHERE type='note' OR scope='note'").run(notesDir()) } catch {}
  } finally { db.close() }

  // 落地任务目录
  for (const m of tasks) writeFromFiles(files, m.from, m.to)

  // 笔记暂存（apply 时才覆盖真实目录）
  let notesStaged = ''
  const hasNotes = Object.keys(files).some((k) => k === 'notes' || k.startsWith('notes/'))
  if (hasNotes) { notesStaged = path.join(staging, 'notes'); writeFromFiles(files, 'notes', notesStaged) }
  for (const f of NOTES_JSON) {
    if (files[f]) { try { fs.writeFileSync(path.join(staging, f), Buffer.from(files[f])) } catch {} }
  }

  const planId = 'p' + Date.now() + Math.random().toString(36).slice(2)
  plans.set(planId, { staging, stagedDb, dbName, tasks, targetRoot, notesStaged })
  return {
    canceled: false, planId, workdir: targetRoot, staging,
    tasks: tasks.map((m) => ({ id: m.id, name: m.name, to: m.to })),
    notes: !!notesStaged, oldWorkdir: manifest.workdir || '', exportedAt: manifest.exportedAt || ''
  }
}

// ---- 导入：应用（备份当前 → 替换库/笔记 → 重启）----
async function applyImport(planId) {
  const plan = plans.get(planId)
  if (!plan) throw new Error('导入计划已失效，请重新选择归档')
  const S = getStore()
  const currentDb = S.dbPath
  const stamp = Date.now()

  // 备份当前数据库（含可能的 WAL/SHM）
  const bakBase = currentDb + '.before-import-' + stamp
  try {
    fs.copyFileSync(currentDb, bakBase)
    for (const ext of ['-wal', '-shm']) {
      const src = currentDb + ext
      if (fs.existsSync(src)) { try { fs.copyFileSync(src, bakBase + ext) } catch {} }
    }
  } catch (e) { throw new Error('备份当前数据库失败：' + e.message) }

  // 释放句柄后替换数据库文件
  S.close()
  try {
    fs.copyFileSync(plan.stagedDb, currentDb)
    for (const ext of ['-wal', '-shm']) { try { fs.rmSync(currentDb + ext, { force: true }) } catch {} }
  } catch (e) { throw new Error('写入数据库失败（应用将在重启后恢复备份）：' + e.message) }

  // 笔记：备份后替换
  const nd = notesDir()
  if (plan.notesStaged) {
    try { if (fs.existsSync(nd)) fs.renameSync(nd, nd + '.before-import-' + stamp) } catch {}
    try { fs.mkdirSync(path.dirname(nd), { recursive: true }); fs.cpSync(plan.notesStaged, nd, { recursive: true }) } catch {}
  }
  for (const f of NOTES_JSON) {
    const from = path.join(plan.staging, f)
    if (fs.existsSync(from)) { try { fs.copyFileSync(from, path.join(stateRoot(), f)) } catch {} }
  }

  try { fs.rmSync(plan.staging, { recursive: true, force: true }) } catch {}
  plans.delete(planId)

  const noRelaunch = process.env.ZZWORK_TEST_BACKUP_NO_RELAUNCH === '1'
  if (!noRelaunch) setTimeout(() => { try { app.relaunch(); app.exit(0) } catch { app.quit() } }, 300)
  return { ok: true, restarted: !noRelaunch, workdir: plan.targetRoot, tasks: plan.tasks.length, backup: bakBase }
}

// ---- 完整导入（对话框选归档 + 目标目录 → 计划 → 应用）----
async function importArchive(win, opts) {
  opts = opts || {}
  let zipPath = opts.zipPath || ''
  if (!zipPath) {
    const r = await dialog.showOpenDialog(win || undefined, {
      title: '选择要导入的归档', properties: ['openFile'], filters: [{ name: 'Zip 归档', extensions: ['zip'] }]
    })
    if (r.canceled || !r.filePaths.length) return { canceled: true }
    zipPath = r.filePaths[0]
  }
  let targetRoot = opts.targetRoot || ''
  if (!targetRoot) {
    const r = await dialog.showOpenDialog(win || undefined, {
      title: '选择任务目录迁移到的位置（将在此新建各任务文件夹）',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: getStore().workdir || docsDir()
    })
    if (r.canceled || !r.filePaths.length) return { canceled: true }
    targetRoot = r.filePaths[0]
  }
  const plan = await planImport(zipPath, targetRoot)
  const applied = await applyImport(plan.planId)
  return { ...plan, ...applied }
}

function register(ipcMain, getWin) {
  const win = () => { try { return typeof getWin === 'function' ? getWin() : null } catch { return null } }
  ipcMain.handle('zz:backup:export', (_e, p) => exportArchive(win(), p || {}))
  ipcMain.handle('zz:backup:import', (_e, p) => importArchive(win(), p || {}))
  ipcMain.handle('zz:backup:plan', (_e, p) => planImport((p && p.zipPath) || '', (p && p.targetRoot) || ''))
  ipcMain.handle('zz:backup:apply', (_e, p) => applyImport((p && p.planId) || ''))
}

module.exports = { register, exportArchive, importArchive, planImport, applyImport }
