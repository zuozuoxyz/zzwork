// macOS 系统通知触发器：只观察「飞书新增了一条系统通知」这个事实，不读取通知正文。
// 用途：飞书桌面客户端弹出通知时，立刻触发一次官方 API 拉取，把 @ 的发现延迟从
// 轮询间隔降到秒级；没有通知权限时自动退回纯定时轮询。
//
// 读取 ~/Library/Group Containers/group.com.apple.usernoted 需要给应用开启
// 「完全磁盘访问权限」（System Settings → Privacy & Security → Full Disk Access）。
// 这里只查询通知记录的 rowid 与来源 bundle id，不解析也不保存任何通知内容。
const fs = require('fs')
const os = require('os')
const path = require('path')

const FEISHU_BUNDLES = new Set(['com.electron.lark', 'com.bytedance.macos.feishu', 'com.ss.feishu'])
const DB_CANDIDATES = [
  path.join(os.homedir(), 'Library/Group Containers/group.com.apple.usernoted/db2/db'),
  path.join(os.homedir(), 'Library/Group Containers/group.com.apple.usernoted/db')
]
const POLL_MS = 1500
const RETRY_MS = 30000
const PERM_RE = /EPERM|EACCES|authorization denied|not permitted|SQLITE_CANTOPEN|unable to open/i

let db = null
let timer = null
let stopped = true
let schema = null
let cursor = 0
let onNotify = null
let status = { supported: process.platform === 'darwin', available: false, message: '未启动', at: 0 }

function setStatus(message, available) {
  status = { supported: process.platform === 'darwin', available: !!available, message, at: Date.now() }
}

function getStatus() {
  return { ...status }
}

function clearTimer() {
  if (!timer) return
  try { clearInterval(timer) } catch {}
  try { clearTimeout(timer) } catch {}
  timer = null
}

function closeDb() {
  try { if (db) db.close() } catch {}
  db = null
  schema = null
}

function openDb() {
  let Database
  try { Database = require('better-sqlite3') } catch { return { error: 'better-sqlite3 不可用' } }
  let permissionError = ''
  for (const p of DB_CANDIDATES) {
    try {
      const st = fs.statSync(p)
      if (!st.isFile()) continue
    } catch (e) {
      if (PERM_RE.test(String((e && e.message) || e))) permissionError = String(e.message || e)
      continue
    }
    try {
      return { db: new Database(p, { readonly: true, fileMustExist: true }), path: p }
    } catch (e) {
      const msg = String((e && e.message) || e)
      if (PERM_RE.test(msg)) permissionError = msg
    }
  }
  return permissionError ? { permission: true, error: permissionError } : { error: '未找到系统通知数据库' }
}

// 通知库是系统私有结构，不同 macOS 版本略有差异：先探测表/列，能读就启用，读不懂就退回轮询。
function detectSchema(d) {
  const tables = new Set(d.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name))
  if (!tables.has('record')) return null
  const cols = (t) => d.prepare(`PRAGMA table_info(${t})`).all().map((c) => String(c.name))
  const rec = cols('record')
  const recCursor = ['recuid', 'rowid'].find((c) => rec.includes(c)) || 'rowid'
  const maxSql = `SELECT COALESCE(MAX(${recCursor}),0) AS m FROM record`

  if (tables.has('app')) {
    const app = cols('app')
    const appId = ['app_id', 'appid'].find((c) => app.includes(c) && rec.includes(c))
    const ident = ['identifier', 'bundle_id', 'bundleid'].find((c) => app.includes(c))
    if (appId && ident) {
      return {
        maxSql,
        cursor: recCursor,
        sql: `SELECT r.${recCursor} AS rid, a.${ident} AS bid
              FROM record r LEFT JOIN app a ON a.${appId} = r.${appId}
              WHERE r.${recCursor} > ? ORDER BY r.${recCursor}`
      }
    }
  }
  const direct = ['bundle_id', 'bundleid', 'identifier'].find((c) => rec.includes(c))
  if (direct) {
    return {
      maxSql,
      cursor: recCursor,
      sql: `SELECT ${recCursor} AS rid, ${direct} AS bid FROM record WHERE ${recCursor} > ? ORDER BY ${recCursor}`
    }
  }
  return null
}

function reset(reason) {
  clearTimer()
  closeDb()
  if (stopped) return
  setStatus(reason || '通知数据库暂时不可读，稍后重试', false)
  timer = setTimeout(connect, RETRY_MS)
}

function connect() {
  timer = null
  if (stopped) return
  const r = openDb()
  if (!r.db) {
    if (r.permission) setStatus('通知触发不可用：需要在系统设置中给本应用开启「完全磁盘访问权限」', false)
    else setStatus('通知触发不可用：' + (r.error || '通知数据库不可读'), false)
    timer = setTimeout(connect, RETRY_MS)
    return
  }
  let sch = null
  try { sch = detectSchema(r.db) } catch { sch = null }
  if (!sch) {
    try { r.db.close() } catch {}
    setStatus('通知触发不可用：无法识别系统通知数据库结构，已退回定时轮询', false)
    timer = setTimeout(connect, RETRY_MS * 4)
    return
  }
  db = r.db
  schema = sch
  try { cursor = Number(db.prepare(sch.maxSql).get().m) || 0 } catch { cursor = 0 }
  setStatus('飞书通知触发已启用', true)
  timer = setInterval(poll, POLL_MS)
}

function poll() {
  if (!db || !schema) return
  try {
    const rows = db.prepare(schema.sql).all(cursor)
    let hit = false
    for (const row of rows) {
      const rid = Number(row && row.rid) || 0
      if (rid > cursor) cursor = rid
      if (row && FEISHU_BUNDLES.has(String(row.bid || ''))) hit = true
    }
    if (hit && typeof onNotify === 'function') {
      try { onNotify({ at: Date.now() }) } catch {}
    }
  } catch (e) {
    reset(PERM_RE.test(String((e && e.message) || e))
      ? '通知触发暂停：完全磁盘访问权限被撤销，恢复后自动重试'
      : '通知数据库暂时不可读，稍后重试')
  }
}

function start(cb) {
  if (process.platform !== 'darwin') {
    setStatus('仅 macOS 支持通知触发', false)
    return getStatus()
  }
  onNotify = typeof cb === 'function' ? cb : null
  if (timer || db) return getStatus()
  stopped = false
  setStatus('正在连接系统通知…', false)
  connect()
  return getStatus()
}

function stop() {
  stopped = true
  clearTimer()
  closeDb()
  setStatus('已停止', false)
}

module.exports = { start, stop, status: getStatus, FEISHU_BUNDLES }
