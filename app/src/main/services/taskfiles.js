// 任务文件读写助手：本地 / WSL(UNC) / SSH 统一入口，chat 与 featuremap 共用
const fs = require('fs')
const path = require('path')
const { parseRemotePath } = require('../../core/envs')
const remotefs = require('./remotefs')

// 任务内路径拼接：ssh:// 用 POSIX 分隔符，其余用本地 path
function taskJoin(base, ...segs) {
  const r = parseRemotePath(base)
  if (r) return 'ssh://' + r.envId + '/' + [r.remotePath.replace(/^\/+|\/+$/g, ''), ...segs].filter(Boolean).join('/')
  return path.join(base, ...segs)
}

// 小文本（memory/info/keyinfo）短期缓存：远端任务每次切换都会读这几份文件，
// 而它们通常只在一轮对话结束时才变化。ttl 由调用方传入，0 表示不缓存。
const textCache = new Map()
function cacheGet(file, ttl) {
  if (!ttl) return null
  const hit = textCache.get(file)
  return hit && Date.now() - hit.at < ttl ? hit : null
}
function cacheSet(file, text) {
  textCache.set(file, { at: Date.now(), text: String(text == null ? '' : text) })
  if (textCache.size > 300) {
    const cut = Date.now() - 10 * 60 * 1000
    for (const [k, v] of textCache) if (v.at < cut) textCache.delete(k)
  }
}
function invalidateTextCache(prefix) {
  const p = String(prefix || '')
  for (const k of textCache.keys()) if (!p || String(k).startsWith(p)) textCache.delete(k)
}

async function readTextFile(file, limit = 4000, opts = {}) {
  const ttl = Number(opts && opts.ttl) || 0
  const hit = cacheGet(file, ttl)
  if (hit) return hit.text.length > limit ? hit.text.slice(0, limit) : hit.text
  const r = parseRemotePath(file)
  let raw = ''
  if (r) {
    raw = await remotefs.readFile(r.envId, r.remotePath).catch(() => '')
  } else {
    try {
      // 异步 fs：\\wsl$ 等 9p/UNC 路径同步读会阻塞主线程数秒（界面无响应），转 libuv 线程池
      const st = await fs.promises.stat(file)
      if (st.isFile()) raw = await fs.promises.readFile(file, 'utf8')
    } catch { raw = '' }
  }
  if (ttl) cacheSet(file, raw)
  return raw.length > limit ? raw.slice(0, limit) : raw
}

async function writeTaskTextFile(file, content) {
  invalidateTextCache(file)
  const r = parseRemotePath(file)
  if (r) return remotefs.writeFile(r.envId, r.remotePath, content)
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  await fs.promises.writeFile(file, content, 'utf8')
}

// 列目录（本地 / 远程统一）：过滤 .zzwork/.git，目录优先。返回 [{ name, path, dir }]
async function listTaskDir(dir) {
  const r = parseRemotePath(dir)
  if (r) {
    const list = await remotefs.readDir(r.envId, r.remotePath).catch(() => [])
    return list.filter((x) => x.name !== '.zzwork' && x.name !== '.git')
  }
  const names = (await fs.promises.readdir(dir, { withFileTypes: true }))
    .filter((d) => d.name !== '.zzwork' && d.name !== '.git')
  names.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name))
  return names.slice(0, 200).map((d) => ({ name: d.name, path: path.join(dir, d.name), dir: d.isDirectory() }))
}

module.exports = { taskJoin, readTextFile, writeTaskTextFile, listTaskDir, invalidateTextCache }
