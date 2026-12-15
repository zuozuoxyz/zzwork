// AI 对话 pane：多会话切换、执行体/模型选择、变更卡片、子代理与编排
import { chat as chatApi, store, onChatEvent, fsapi, invoke, dialog } from '../lib/api.js'
import { $, esc, ic, refreshIcons, joinPath, fmtTok } from '../lib/ui.js'
import { renderMarkdown, highlightIn, enhanceMarkdown, bindMarkdownClicks, openImageZoom } from '../components/markdown.js'
import { toast } from '../components/toast.js'
import { showContextMenu } from '../components/contextMenu.js'
import { openDiffTab } from './editor.js'
import { showPane } from './tabs.js'
import { emit, on, state, isArchived, isNotesVault } from '../lib/state.js'
import { markTaskRead } from '../lib/unread.js'

let taskId = null
let sessionId = null
let info = null
let messages = []
// 与 messages 一一对应的已挂载 DOM 元素；用于增量渲染，避免每次事件都重建整段历史
let msgEls = []
let running = false
let runId = null
// 已结束（done）的 runId：丢弃收尾后才到达的迟到增量，避免把已结束的回合重新点亮成运行中
const finishedRunIds = new Set()
let orchestrateActive = false
let allowDelta = true
let mention = { open: false, items: [], idx: 0, start: 0, end: 0, dir: '', mode: 'root', currentKey: '', truncated: false, tab: 'files', tabPinned: false, focus: 'list', candidates: { files: [], agents: [], shared: [] }, counts: { files: 0, agents: 0, shared: 0 } }

// 待发送的图片附件：dataUrl 全分辨率，thumb 为 ~320px 缩略图（气泡/发送用）
let pendingAttachments = []
// 当前会话的后台 shell（Claude run_in_background 启动的常驻命令）
let shells = []
// 后台 shell 面板默认折叠，只显示「后台 Shell」这一行，点开才展开全部
let shellsOpen = false
// 每个任务各自保留未发送的输入草稿，切换任务时互不串台
const drafts = new Map()
// 运行中排队待发送的消息：按会话隔离，AI 一轮结束后自动逐条发出
const queues = new Map()
const ATT_MAX = 30
const ATT_MAX_BYTES = 8 * 1024 * 1024
const ATT_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
// 聊天内联 diff 只展示前这么多字符，完整内容可在编辑区标签页打开
const DIFF_INLINE_LIMIT = 2400

const STATUS_TEXT = { pending: '等待中', running: '运行中', done: '已完成', stopped: '已停止', error: '失败', draft: '草稿' }
const MENTION_SKIP = new Set(['node_modules', 'out', 'release', 'dist', 'build', '.zzwork', '.next',
  'target', '.venv', 'venv', '__pycache__', '.idea', '.vs', '.cache', 'coverage'])
// @ 选择器单栏最多渲染的条目数：大目录一次性渲染上千行 + 全量 lucide 扫描会阻塞主线程导致“未响应”
const MENTION_MAX = 200

function parseMeta(m) {
  if (!m) return {}
  if (typeof m === 'object') return m
  try { return JSON.parse(m) } catch { return {} }
}

function copyToClipboard(text) {
  const t = String(text || '')
  if (!t) return
  try {
    navigator.clipboard.writeText(t).then(() => toast('已复制')).catch(() => { invoke('terminal', 'copy', { text: t }); toast('已复制') })
  } catch {
    invoke('terminal', 'copy', { text: t })
    toast('已复制')
  }
}

// 把图片写进系统剪贴板：优先按 data-path 读原图，回退到元素上的 data: URL
async function copyImageToClipboard(img) {
  if (!img) return
  let dataUrl = ''
  const path = img.getAttribute('data-path')
  const src = img.getAttribute('src') || ''
  if (path) {
    try {
      const d = await fsapi('readBase64', { path })
      dataUrl = (d && d.dataUrl) || ''
    } catch {}
  }
  if (!dataUrl && /^data:image\//.test(src)) dataUrl = src
  if (!dataUrl) { toast('无法读取图片', 'err'); return }
  try {
    const ok = await invoke('app', 'copyImage', { dataUrl })
    if (ok) toast('已复制图片')
    else toast('复制失败', 'err')
  } catch (e) {
    toast('复制失败：' + e.message, 'err')
  }
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => resolve(String(fr.result || ''))
    fr.onerror = () => reject(fr.error || new Error('读取失败'))
    fr.readAsDataURL(file)
  })
}
// 缩略图：等比缩到不超过 max 边长，JPEG 压缩；失败回退原图
function makeThumb(dataUrl, max) {
  return new Promise((resolve) => {
    try {
      const img = new Image()
      img.onload = () => {
        try {
          const scale = Math.min(1, max / Math.max(img.width, img.height || 1))
          const w = Math.max(1, Math.round(img.width * scale))
          const h = Math.max(1, Math.round((img.height || img.width) * scale))
          const c = document.createElement('canvas')
          c.width = w; c.height = h
          c.getContext('2d').drawImage(img, 0, 0, w, h)
          resolve(c.toDataURL('image/jpeg', 0.82))
        } catch { resolve(dataUrl) }
      }
      img.onerror = () => resolve(dataUrl)
      img.src = dataUrl
    } catch { resolve(dataUrl) }
  })
}
// 发给模型用的图片：超大截图（如 2806×1854）会让网关/模型处理失败（返回空或卡住），
// 这里把长边限制到 maxEdge 并转 JPEG，保持在模型能稳定接受的尺寸；已经足够小的图原样返回。
const MODEL_IMG_MAX_EDGE = 1568
function makeScaled(dataUrl, maxEdge, quality) {
  return new Promise((resolve) => {
    try {
      const img = new Image()
      img.onload = () => {
        try {
          const long = Math.max(img.width, img.height || 1)
          if (long <= maxEdge) { resolve(dataUrl); return }
          const scale = maxEdge / long
          const w = Math.max(1, Math.round(img.width * scale))
          const h = Math.max(1, Math.round((img.height || img.width) * scale))
          const c = document.createElement('canvas')
          c.width = w; c.height = h
          c.getContext('2d').drawImage(img, 0, 0, w, h)
          resolve(c.toDataURL('image/jpeg', quality || 0.85))
        } catch { resolve(dataUrl) }
      }
      img.onerror = () => resolve(dataUrl)
      img.src = dataUrl
    } catch { resolve(dataUrl) }
  })
}
// 把粘贴/拖入的文件构建为附件对象（校验类型与大小）；失败返回 null
export async function buildImageAttachment(file) {
  if (!ATT_MIMES.has(file.type)) { toast('仅支持 png/jpeg/webp/gif', 'warn'); return null }
  if (file.size > ATT_MAX_BYTES) { toast('单张图片不能超过 8MB', 'warn'); return null }
  let dataUrl = ''
  try { dataUrl = await readAsDataUrl(file) } catch { toast('读取图片失败', 'err'); return null }
  const thumb = await makeThumb(dataUrl, 320)
  // sendDataUrl：发给模型（必要时缩到长边 ≤1568），dataUrl 仍保留原图用于落盘/预览/放大
  const sendDataUrl = await makeScaled(dataUrl, MODEL_IMG_MAX_EDGE, 0.85)
  return {
    id: 'att-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    name: file.name || '粘贴图片', mime: file.type, dataUrl, sendDataUrl, thumb: thumb || dataUrl, size: file.size
  }
}
// 从剪贴板事件里取出图片文件（兼容仅 files、没有 items 的来源）
export function imagesFromPaste(e) {
  const cd = e.clipboardData
  const fromItems = [...((cd && cd.items) || [])]
    .filter((it) => it.kind === 'file' && /^image\//.test(it.type))
    .map((it) => it.getAsFile()).filter(Boolean)
  const fromFiles = [...((cd && cd.files) || [])].filter((f) => /^image\//.test(f.type))
  return fromItems.length ? fromItems : fromFiles
}
async function addAttachment(file) {
  if (pendingAttachments.length >= ATT_MAX) { toast(`最多 ${ATT_MAX} 张图片`, 'warn'); return }
  const att = await buildImageAttachment(file)
  if (!att) return
  pendingAttachments.push(att)
  renderAttachments()
}
function onPaste(e) {
  const files = imagesFromPaste(e)
  if (!files.length) return
  e.preventDefault()
  const room = ATT_MAX - pendingAttachments.length
  if (room <= 0) { toast(`最多 ${ATT_MAX} 张图片`, 'warn'); return }
  files.slice(0, room).forEach((f) => addAttachment(f))
}
export const ATTACH_MAX = ATT_MAX
function renderAttachments() {
  const el = $('#chatAttach')
  if (!el) return
  el.classList.toggle('on', pendingAttachments.length > 0)
  el.innerHTML = pendingAttachments.map((a) =>
    `<div class="attchip" title="${esc(a.name)}"><img src="${esc(a.thumb || a.dataUrl)}" alt="">
       <button class="attx" data-rm="${esc(a.id)}" title="移除">×</button></div>`).join('')
}
function clearAttachments() {
  if (!pendingAttachments.length) return
  pendingAttachments = []
  renderAttachments()
}

// —— 运行中消息队列 ——
function queueKey() { return sessionId || ('task:' + taskId) || '' }
function currentQueue() {
  const k = queueKey()
  if (!k) return []
  if (!queues.has(k)) queues.set(k, [])
  return queues.get(k)
}
// 首轮运行时 sessionId 尚未确定，队列暂存在 task 键下；拿到 sessionId 后迁移过去，避免漏发
function adoptTaskQueue() {
  if (!taskId || !sessionId) return
  const from = 'task:' + taskId
  const orphan = queues.get(from)
  if (!orphan) return
  if (orphan.length) currentQueue().unshift(...orphan)
  queues.delete(from)
}
function renderQueue() {
  const el = $('#chatQueue')
  if (!el) return
  const q = currentQueue()
  el.classList.toggle('on', q.length > 0)
  if (!q.length) { el.innerHTML = ''; return }
  el.innerHTML = q.map((it, i) => {
    const imgs = it.atts && it.atts.length
    const label = it.text ? esc(it.text.replace(/\s+/g, ' ').slice(0, 200)) : '（图片）'
    return `<div class="qrow">
      <span class="qhb">${i + 1}</span>
      <span class="qt" title="${esc(it.text || '')}">${label}</span>
      ${imgs ? `<span class="qimg">${ic('image', 12)} ${it.atts.length}</span>` : ''}
      <button class="qx" data-qrm="${esc(it.id)}" title="取消此条">×</button>
    </div>`
  }).join('')
  refreshIcons()
}
function enqueue(text, atts) {
  const q = currentQueue()
  q.push({ id: 'q-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7), text: text || '', atts: atts || [] })
  renderQueue()
}
function removeQueueItem(id) {
  const q = currentQueue()
  const i = q.findIndex((x) => x.id === id)
  if (i >= 0) q.splice(i, 1)
  renderQueue()
}
// AI 一轮正常结束后，把队列头当作独立一轮发出
function drainIfQueued() {
  const q = currentQueue()
  if (!q.length || !taskId) return
  const it = q.shift()
  renderQueue()
  dispatchSend(it.text, it.atts)
}
// 停止时把尚未发出的队列内容回写到输入框，供用户重新编辑
function flushQueueToInput() {
  const q = currentQueue()
  if (!q.length) return
  const el = $('#chatInput')
  if (el) {
    const texts = q.map((x) => x.text).filter(Boolean)
    const joined = (el.value ? el.value + '\n' : '') + texts.join('\n')
    el.value = joined
    autosize()
  }
  const atts = q.flatMap((x) => (x.atts || []).map((a) => ({ ...a, id: a.id || ('att-' + Math.random().toString(36).slice(2)) })))
  if (atts.length) {
    const room = ATT_MAX - pendingAttachments.length
    if (room > 0) { pendingAttachments = pendingAttachments.concat(atts.slice(0, room)); renderAttachments() }
  }
  q.length = 0
  renderQueue()
}

function upsertShell(sh) {
  if (!sh || !sh.id) return
  const i = shells.findIndex((s) => s.id === sh.id)
  // 停止/结束的后台 shell 不再展示
  if (sh.removed || (sh.status && sh.status !== 'running')) {
    if (i >= 0) shells.splice(i, 1)
    return
  }
  if (i >= 0) shells[i] = { ...shells[i], ...sh }
  else shells.push(sh)
}
function shellRow(s) {
  const running = s.status === 'running'
  const cmd = s.command || s.shellId || '后台命令'
  const dur = s.at ? fmtDur(Date.now() - s.at) : ''
  const det = [s.cwd ? '目录：' + s.cwd : '', s.shellId ? 'ID：' + s.shellId : '', s.output ? '输出：\n' + s.output : '']
    .filter(Boolean).join('\n')
  const stateTxt = running ? '' : (s.status === 'stopped' ? '已停止' : s.status === 'error' ? '失败' : '已结束')
  return `<div class="shellitem">
    <div class="shrow ${running ? 'run' : esc(s.status || '')}">
      ${running ? '<span class="tspin"></span>' : '<span class="shdot"></span>'}
      <span class="shcmd" title="${esc(cmd)}">${esc(cmd)}</span>
      ${dur ? `<span class="shdur" data-at="${Number(s.at) || 0}">${esc(dur)}</span>` : ''}
      ${stateTxt ? `<span class="shstate">${esc(stateTxt)}</span>` : ''}
      ${running ? `<button class="shstop" data-shell-stop="${esc(s.id)}">停止</button>` : ''}
    </div>
    ${det ? `<details class="shview"><summary>查看</summary><pre>${esc(det)}</pre></details>` : ''}
  </div>`
}
function renderShells() {
  const el = $('#chatShells')
  if (!el) return
  el.classList.toggle('on', shells.length > 0)
  if (!shells.length) { el.innerHTML = ''; shellsOpen = false; el.classList.remove('open'); return }
  const live = shells.filter((s) => s.status === 'running').length
  const rows = shells.slice(-8).reverse().map(shellRow).join('')
  el.classList.toggle('open', shellsOpen)
  el.innerHTML = `<div class="shhead" data-shell-toggle title="${shellsOpen ? '收起' : '展开'}后台 Shell">
      <span class="shcaret">${shellsOpen ? '▾' : '▸'}</span>${ic('terminal', 13)}<span class="sht">后台 Shell</span>
      <span class="shn">${live} 运行中${shells.length > live ? ' · 共 ' + shells.length + ' 条' : ''}</span>
      ${live ? '<button class="shstopall" data-shell-stopall>全部停止</button>' : ''}
    </div>
    <div class="shlist">${rows}</div>`
  refreshIcons()
}

export function initChatView() {
  $('#chatSend').addEventListener('click', send)
  $('#chatStop').addEventListener('click', stop)
  const input = $('#chatInput')
  input.addEventListener('keydown', (e) => {
    if (mentionKey(e)) return
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault()
      send()
    }
  })
  input.addEventListener('input', () => { autosize(); updateMention() })
  input.addEventListener('paste', onPaste)
  const att = $('#chatAttach')
  if (att) att.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('[data-rm]')
    if (!btn) return
    pendingAttachments = pendingAttachments.filter((a) => a.id !== btn.getAttribute('data-rm'))
    renderAttachments()
  })
  const qEl = $('#chatQueue')
  if (qEl) qEl.addEventListener('click', (e) => {
    const btn = e.target.closest && e.target.closest('[data-qrm]')
    if (!btn) return
    removeQueueItem(btn.getAttribute('data-qrm'))
  })
  const shEl = $('#chatShells')
  if (shEl) shEl.addEventListener('click', async (e) => {
    const stopAll = e.target.closest && e.target.closest('[data-shell-stopall]')
    if (stopAll) {
      const running = shells.filter((s) => s.status === 'running')
      if (!running.length) return
      stopAll.disabled = true
      const stopped = []
      for (const s of running) {
        try { await invoke('chat', 'shellStop', { taskId, sessionId, id: s.id }); stopped.push(s.id) } catch {}
      }
      const gone = new Set(stopped)
      shells = shells.filter((s) => !gone.has(s.id))
      renderShells()
      if (stopped.length) toast(`已停止 ${stopped.length} 个后台 shell`)
      else toast('停止失败', 'err')
      return
    }
    const btn = e.target.closest && e.target.closest('[data-shell-stop]')
    if (btn) {
      const id = btn.getAttribute('data-shell-stop')
      btn.disabled = true
      try {
        await invoke('chat', 'shellStop', { taskId, sessionId, id })
        shells = shells.filter((s) => s.id !== id)
        renderShells()
        toast('已停止后台 shell')
      } catch (er) {
        btn.disabled = false
        toast('停止失败：' + er.message, 'err')
      }
      return
    }
    // 点击头部（图标/标题/计数）切换展开、折叠
    if (e.target.closest && e.target.closest('[data-shell-toggle]')) {
      shellsOpen = !shellsOpen
      renderShells()
    }
  })
  // 运行中 shell 的耗时常驻刷新
  setInterval(() => {
    document.querySelectorAll('#chatShells .shdur[data-at]').forEach((n) => {
      const at = Number(n.getAttribute('data-at')) || 0
      if (at) n.textContent = fmtDur(Date.now() - at)
    })
  }, 1000)
  $('#chatInner').addEventListener('contextmenu', (e) => {
    const sel = String(window.getSelection() || '')
    const msg = e.target.closest && e.target.closest('.msg')
    const img = e.target.closest && e.target.closest('img.uimg, img.mdimg')
    const items = []
    if (img) items.push({ label: '复制图片', icon: 'copy', action: () => copyImageToClipboard(img) })
    if (sel.trim()) items.push({ label: '复制所选', icon: 'copy', action: () => copyToClipboard(sel) })
    if (msg) items.push({ label: '复制本条', icon: 'clipboard-copy', action: () => copyToClipboard(msg.innerText) })
    if (!items.length) return
    e.preventDefault()
    e.stopPropagation()
    showContextMenu(e.clientX, e.clientY, items)
  })
  document.addEventListener('mousedown', (e) => {
    if (!mention.open) return
    if (e.target.closest && (e.target.closest('#chatMention') || e.target.closest('#chatInput'))) return
    hideMention()
  })

  $('#newSessionBtn').addEventListener('click', newSession)
  $('#aiSessionList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-session]')
    if (!btn || !taskId) return
    const sid = btn.getAttribute('data-session')
    if (sid && sid !== sessionId) renderChat(taskId, sid)
  })
  $('#aiSessionList').addEventListener('contextmenu', (e) => {
    const btn = e.target.closest('[data-session]')
    if (!btn || !btn.getAttribute('data-session-deletable')) return
    e.preventDefault()
    const sid = btn.getAttribute('data-session')
    const s = (info && info.sessions || []).find((x) => x.id === sid)
    showContextMenu(e.clientX, e.clientY, [
      { label: '删除会话', icon: 'trash-2', danger: true, action: () => deleteChatSession(sid, s) }
    ])
  })

  $('#chatInner').addEventListener('click', (e) => {
    const ob = e.target.closest('[data-open-diff]')
    if (ob) {
      e.preventDefault()
      e.stopPropagation()
      const box = ob.closest('.diffbox')
      const mid = box && box.getAttribute('data-mid')
      const m = messages.find((x) => x.id === mid)
      const files = (m && m.meta && Array.isArray(m.meta.files)) ? m.meta.files : []
      const v = ob.getAttribute('data-open-diff')
      if (v === 'all') openDiffTab(files, '本次修改')
      else { const f = files[Number(v)]; if (f) openDiffTab([f], f.path || 'diff') }
      return
    }
    const uimg = e.target.closest && e.target.closest('img.uimg')
    if (uimg) {
      e.preventDefault()
      const path = uimg.getAttribute('data-path')
      const fallback = uimg.getAttribute('src') || ''
      if (path) {
        fsapi('readBase64', { path }).then((d) => openImageZoom((d && d.dataUrl) || fallback, uimg.alt))
          .catch(() => openImageZoom(fallback, uimg.alt))
      } else openImageZoom(fallback, uimg.alt)
      return
    }
    const sess = e.target.closest('[data-open-session]')
    if (sess) {
      const sid = sess.getAttribute('data-open-session')
      if (taskId && sid) renderChat(taskId, sid)
      return
    }
    const opt = e.target.closest('[data-qopt]')
    if (opt) { handleAskOption(opt); return }
    const sub = e.target.closest('[data-ask-submit]')
    if (sub) { submitAsk(sub); return }
  })
  bindMarkdownClicks($('#chatInner'))

  // 切到 AI 对话时滚到最新一条（首次打开任务时 pane 尚未可见，renderChat 里滚动无效）
  on('pane-changed', (name) => {
    if (name === 'ai' && taskId) {
      // 离开 AI 页时暂停了流式重排，切回时补渲染一次最新内容
      if (running && messages.length) scheduleStreamRender(messages[messages.length - 1])
      requestAnimationFrame(() => scrollBottom(true))
      markTaskRead(taskId)
    }
  })
  // 窗口回到前台且正停在 AI 对话：把当前任务的未读清掉
  const markVisibleRead = () => {
    if (document.visibilityState === 'hidden') return
    if (state.pane === 'ai' && taskId) markTaskRead(taskId)
  }
  document.addEventListener('visibilitychange', markVisibleRead)
  window.addEventListener('focus', markVisibleRead)

  onChatEvent(handleEvent)
}

function handleAskOption(opt) {
  const aq = opt.closest('.aq')
  if (!aq) return
  if (aq.getAttribute('data-multi') === '1') opt.classList.toggle('on')
  else aq.querySelectorAll('[data-qopt]').forEach((b) => b.classList.toggle('on', b === opt))
}

async function submitAsk(btn) {
  const card = btn.closest('.askcard')
  if (!card) return
  const requestId = card.getAttribute('data-ask')
  const run = card.getAttribute('data-run') || runId
  const answers = {}
  card.querySelectorAll('.aq').forEach((aq) => {
    const qtext = aq.getAttribute('data-qtext') || ''
    const other = aq.querySelector('.qother')
    const text = other ? other.value.trim() : ''
    const labels = [...aq.querySelectorAll('[data-qopt].on')].map((b) => b.getAttribute('data-o'))
    if (text) answers[qtext] = text
    else if (labels.length) answers[qtext] = labels.join(', ')
    else answers[qtext] = ''
  })
  btn.disabled = true
  try {
    const ok = await invoke('chat', 'answer', { runId: run, requestId, answers })
    if (!ok) { toast('该提问已失效', 'warn'); btn.disabled = false; return }
    const mi = messages.findIndex((x) => x.kind === 'ask' && (x.meta || {}).requestId === requestId)
    if (mi >= 0) messages[mi].answered = answers
    rerenderAt(mi)
    scrollBottom(false)
    emit('unread-changed')
  } catch (e) { btn.disabled = false; toast('提交失败：' + e.message, 'err') }
}

function autosize() {
  const el = $('#chatInput')
  el.style.height = 'auto'
  el.style.height = Math.min(180, el.scrollHeight) + 'px'
}

// 保存/恢复按任务隔离的输入草稿：切换任务时各自保留自己的未发送内容
function saveDraft() {
  const el = $('#chatInput')
  if (!el || !taskId) return
  const v = el.value
  if (v) drafts.set(taskId, v)
  else drafts.delete(taskId)
}
function restoreDraft(id) {
  const el = $('#chatInput')
  if (!el) return
  el.value = (id && drafts.get(id)) || ''
  autosize()
}

function resetHeader() {
  info = null
  messages = []
  msgEls = []
  running = false
  runId = null
  orchestrateActive = false
  allowDelta = true
  cancelStreamRender()
  hideMention()
  clearAttachments()
  shells = []
  renderShells()
}

export async function renderChat(id, sid) {
  if (id && id === taskId && running && !sid) return
  const switched = id !== taskId
  if (switched) {
    saveDraft() // 先存下当前任务的草稿
    resetHeader()
  }
  if (sid && sid !== sessionId) clearAttachments()
  taskId = id
  if (!id) {
    resetHeader()
    sessionId = null
    $('#chatInner').innerHTML = `<div class="empty">选择一个任务后在此与 AI 对话。</div>`
    const list = $('#aiSessionList')
    if (list) list.innerHTML = ''
    const ci = $('#chatInput')
    if (ci) { ci.value = ''; autosize() }
    $('#chatInput').disabled = true
    $('#chatSend').disabled = true
    renderQueue()
    return
  }
  $('#chatInput').disabled = false
  $('#chatSend').disabled = false
  if (switched) restoreDraft(id) // 恢复目标任务自己的草稿（不显示其他任务的内容）
  try {
    const next = await chatApi('init', { taskId: id, sessionId: sid || sessionId || '' })
    info = next
    if (!next || !next.task) {
      $('#chatInner').innerHTML = `<div class="empty">任务不存在。</div>`
      return
    }
    sessionId = next.session ? next.session.id : null
    // 归档任务只读：禁用发送，提示可去「归档」恢复为进行中
    const ci = $('#chatInput'), sb = $('#chatSend')
    if (isArchived(next.task)) {
      if (ci) { ci.disabled = true; ci.placeholder = '该任务已完成并归档，仅可查看；可在左侧「归档」恢复为进行中。' }
      if (sb) sb.disabled = true
    } else if (ci) {
      ci.placeholder = '继续发送…（Enter 发送，Shift+Enter 换行）'
    }
    adoptTaskQueue()
    const isOrch = !!(next.task && next.task.scope === 'orchestrator')
    messages = (next.messages || [])
      .map((m) => ({ ...m, meta: parseMeta(m.meta) }))
      .filter((m) => !(isOrch && (m.kind || '') === 'aux' && /会话摘要|任务简介/.test(String((m.meta && m.meta.title) || ''))))
    // 本轮仍在跑：主进程给出快照（步骤/计划/待回答提问只在本轮内存里），重建进行中的气泡
    const live = next.live
    if (live && live.runId) {
      running = true
      runId = live.runId
      const parts = (Array.isArray(live.parts) ? live.parts : []).map((p) =>
        (p.t === 'think' || p.t === 'tool') ? { ...p, at: p.at || p.t0 } : p)
      const asks = Array.isArray(live.asks) ? live.asks : []
      messages.push({
        role: 'assistant', kind: 'text', content: '', thinking: live.thinking || '', steps: [],
        parts, plan: Array.isArray(live.plan) ? live.plan : [],
        stream: !asks.length, pending: !asks.length && !parts.length,
        startedAt: live.startedAt || Date.now(),
        created_at: live.startedAt ? new Date(live.startedAt).toISOString() : new Date().toISOString(),
        meta: {}
      })
      for (const a of asks) {
        messages.push({
          role: 'assistant', kind: 'ask', content: '',
          meta: { requestId: a.requestId, input: a.input || {}, runId: live.runId }
        })
      }
    } else {
      running = false
      runId = null
    }
    shells = Array.isArray(next.shells) ? next.shells.slice() : []
    if (next.agentNotice) toast(next.agentNotice, 'warn', 6000)
    refreshChatHeader()
    renderShells()
    renderQueue()
    renderAll()
    scrollBottom(true)
    // 回到本任务时若还有未发出的排队消息（中途切走导致没能接力），在此恢复发送
    if (!running) requestAnimationFrame(() => { if (!running) drainIfQueued() })
  } catch (e) {
    $('#chatInner').innerHTML = `<div class="err">初始化会话失败：${esc(e.message)}</div>`
  }
}

export function refreshChatHeader() {
  if (!info || !info.task) return
  const list = $('#aiSessionList')
  if (list) {
    const mainId = (info.sessions[0] || {}).id // 首个非 ask 会话即主会话（init 已过滤 ask）
    list.innerHTML = (info.sessions || []).map((s) => {
      const label = (s.kind === 'subagent' ? '子 · ' : '') + (s.title || '会话')
      const deletable = s.id !== mainId ? ' data-session-deletable="1"' : ''
      return `<button class="chsess-item${s.id === sessionId ? ' on' : ''}" data-session="${esc(s.id)}"${deletable} title="${esc(label)}">${esc(label)}</button>`
    }).join('')
  }
  updateButtons()
}

function updateButtons() {
  // 发送按钮常驻（运行中点击即入队）；运行中额外显示停止
  $('#chatSend').style.display = ''
  $('#chatStop').style.display = running ? 'inline-block' : 'none'
}

function taskRoot() {
  return (info && info.task && info.task.path) || ''
}

function fmtDur(ms) {
  const n = Math.max(0, Number(ms) || 0)
  if (n < 1000) return Math.max(1, Math.round(n)) + ' 毫秒'
  const s = n / 1000
  if (s < 60) return (s < 10 ? String(Math.round(s * 10) / 10) : String(Math.round(s))) + ' 秒'
  const m = Math.floor(s / 60)
  return m + ' 分 ' + Math.round(s % 60) + ' 秒'
}

// 一轮输出的有序片段：思考 / 工具 / 正文，按事件到达顺序交错展示
function partsOf(m) {
  const src = m.parts || (m.meta && m.meta.parts)
  if (Array.isArray(src) && src.length) return src
  const out = []
  const think = m.thinking || (m.meta && m.meta.thinking) || ''
  const steps = m.steps || (m.meta && m.meta.steps) || []
  if (think) out.push({ t: 'think', text: think })
  for (const s of steps) out.push({ t: 'tool', id: s.id, name: s.name, detail: s.detail, status: s.status, ms: s.ms })
  if (m.content) out.push({ t: 'text', text: m.content })
  return out
}

const TOOL_CATS = {
  run: { icon: 'terminal', name: '命令' },
  explore: { icon: 'search', name: '查阅' },
  change: { icon: 'file-pen-line', name: '修改' },
  agent: { icon: 'bot', name: '子代理' },
  todo: { icon: 'list-checks', name: '计划' },
  other: { icon: 'wrench', name: '工具' }
}
const GROUP_LABEL = { run: '已执行', explore: '已查阅', change: '已修改', agent: '子代理', todo: '计划', other: '工具' }
const GROUP_UNIT = { run: ' 条命令', explore: ' 项', change: ' 个文件', agent: ' 个', todo: ' 项', other: ' 项' }

function toolCategory(s) {
  const n = String((s && s.name) || '')
  if (/bash|shell|terminal|command|execute|run|命令|执行|终端/i.test(n)) return 'run'
  if (/read|glob|grep|^ls$|list|search|fetch|web|查阅|搜索|查看|读取|列出|打开/i.test(n)) return 'explore'
  if (/task|agent|子代理|子会话/i.test(n)) return 'agent'
  if (/todo|plan|计划/i.test(n)) return 'todo'
  if (/edit|write|patch|apply|文件变更|notebook|修改|写入|更新/i.test(n)) return 'change'
  return 'other'
}

function groupSummary(group) {
  const counts = {}
  for (const s of group) { const c = toolCategory(s); counts[c] = (counts[c] || 0) + 1 }
  const bits = []
  for (const c of ['run', 'explore', 'change', 'agent', 'todo', 'other']) {
    if (!counts[c]) continue
    bits.push(GROUP_LABEL[c] + ' ' + counts[c] + GROUP_UNIT[c])
  }
  return bits.join('，') || '运行过程'
}

// —— 待办计划（TodoWrite / todo_list）——
function planRowHtml(it) {
  const st = it.status || 'pending'
  const icon = st === 'completed'
    ? `<span class="plic ok">${ic('circle-check', 13)}</span>`
    : st === 'in_progress'
      ? '<span class="plic run"><span class="tspin"></span></span>'
      : `<span class="plic">${ic('circle', 12)}</span>`
  return `<li class="plitem ${esc(st)}">${icon}<span class="pltext">${esc(it.text || '')}</span></li>`
}

function planHtml(plan) {
  const items = Array.isArray(plan) ? plan.filter((x) => x && x.text) : []
  if (!items.length) return ''
  const done = items.filter((x) => x.status === 'completed').length
  let body = ''
  if (items.length > 6) {
    // 参照 zcode：折叠时只保留进行中附近的 3 项，前后各折成一行
    let focus = items.findIndex((x) => x.status === 'in_progress')
    if (focus < 0) focus = items.findIndex((x) => x.status !== 'completed')
    if (focus < 0) focus = Math.max(0, items.length - 3)
    const start = Math.max(0, Math.min(focus, items.length - 3))
    const pre = items.slice(0, start)
    const mid = items.slice(start, start + 3)
    const post = items.slice(start + 3)
    body = (pre.length ? `<li class="plfold">前面 ${pre.length} 项</li>` : '')
      + mid.map(planRowHtml).join('')
      + (post.length ? `<li class="plfold">后面 ${post.length} 项</li>` : '')
  } else {
    body = items.map(planRowHtml).join('')
  }
  return `<div class="planlist">
    <div class="plhead">${ic('list-checks', 13)}<span class="plt">待办</span><span class="pln${done === items.length ? ' done' : ''}">${done}/${items.length}</span></div>
    <ul>${body}</ul></div>`
}

// —— 思考 + 执行合并为一个可折叠工作框 ——
function stepRow(s) {
  const cat = toolCategory(s)
  const status = s.status || 'running'
  const dur = s.ms != null ? fmtDur(s.ms) : ''
  return `<div class="strow ${esc(status)}"><span class="stic">${ic(TOOL_CATS[cat].icon, 13)}</span>
    <span class="stnm">${esc(s.name || TOOL_CATS[cat].name)}</span>
    ${s.detail ? `<span class="stdet">${esc(s.detail)}</span>` : '<span class="stdet"></span>'}
    <span class="stst"></span>${dur ? `<span class="stdur">${esc(dur)}</span>` : ''}</div>`
}

function thinkRow(p, live) {
  const ms = p.ms != null ? p.ms : (live && p.at ? Date.now() - p.at : null)
  return `<div class="wbthink"><div class="wbh"><span class="tk">思考</span>${ms != null ? `<span class="tdur">· ${esc(fmtDur(ms))}</span>` : ''}</div>
    <div class="thinktext">${esc(p.text || '')}</div></div>`
}

// 工作框的展示模型（供整段渲染与流式就地更新共用，避免两处逻辑漂移）
function workboxModel(group, live) {
  const running = live && group.some((p) => (p.t === 'think' && p.ms == null) || (p.t === 'tool' && (p.status || 'running') === 'running'))
  const thinkMs = group.reduce((n, p) => n + (p.t === 'think' ? (p.ms != null ? p.ms : (live && p.at ? Date.now() - p.at : 0)) : 0), 0)
  const tools = group.filter((p) => p.t === 'tool')
  const counts = tools.length ? groupSummary(tools) : ''
  const total = group.reduce((n, p) => n + (Number(p.ms) || 0), 0)
  const stats = [thinkMs ? '思考 ' + fmtDur(thinkMs) : '', counts].filter(Boolean).join('，') || '运行过程'
  // 运行中：头部只显示当前动作（参照 zcode），不使用统计文案
  let head = stats
  if (running) {
    const last = group[group.length - 1]
    const t = [...group].reverse().find((p) => p.t === 'tool' && (p.status || 'running') === 'running')
    head = last && last.t === 'think' ? '正在思考…' : t ? '正在执行 ' + (t.detail || t.name || '') : '正在处理…'
  }
  const iconHtml = running ? '<span class="tspin"></span>' : `<span class="wbic">${ic('check-check', 13)}</span>`
  const durText = total && !running ? '· ' + fmtDur(total) : ''
  const rows = group.map((p) => (p.t === 'think' ? thinkRow(p, live) : p.t === 'tool' ? stepRow(p) : '')).join('')
  return { running, head, iconHtml, durText, rows }
}

function workboxHtml(group, live) {
  const m = workboxModel(group, live)
  return `<details class="workbox"${m.running ? ' data-running="1"' : ''}><summary>${m.iconHtml}
    <span class="gbsum${m.running ? ' run' : ''}" title="${esc(m.head)}">${esc(m.head)}</span>
    ${m.durText ? `<span class="tdur">${esc(m.durText)}</span>` : ''}
    <span class="wbchev">${ic('chevron-right', 12)}</span></summary>
    <div class="wbtl">${m.rows}</div></details>`
}

// 就地把已有 workbox 更新到最新状态：保留 <details>/<summary> 元素本体（展开状态与点击都不被摧毁），
// 只更新头部文案、图标、耗时与展开区行内容。这是「运行中点不开/一直转圈」的修复关键。
function updateWorkbox(details, group, live) {
  const m = workboxModel(group, live)
  if (m.running) details.setAttribute('data-running', '1')
  else details.removeAttribute('data-running')
  const summary = details.querySelector(':scope > summary')
  if (!summary) return
  // 图标：运行中=转圈，否则=对勾；仅在状态切换时替换，避免无谓的 DOM 变动打断点击
  const curIcon = summary.firstElementChild
  const isSpin = !!curIcon && curIcon.classList.contains('tspin')
  if (isSpin !== m.running) {
    const wrap = document.createElement('span')
    wrap.innerHTML = m.iconHtml
    const next = wrap.firstElementChild
    if (next) { if (curIcon) curIcon.replaceWith(next); else summary.prepend(next) }
  }
  const gb = summary.querySelector('.gbsum')
  if (gb) {
    if (gb.textContent !== m.head) { gb.textContent = m.head; gb.title = m.head }
    gb.classList.toggle('run', m.running)
  }
  let td = summary.querySelector('.tdur')
  if (m.durText) {
    if (!td) {
      td = document.createElement('span'); td.className = 'tdur'
      const chev = summary.querySelector('.wbchev')
      if (chev) summary.insertBefore(td, chev); else summary.appendChild(td)
    }
    if (td.textContent !== m.durText) td.textContent = m.durText
  } else if (td) td.remove()
  const tl = details.querySelector(':scope > .wbtl')
  if (tl) { const st = tl.scrollTop; tl.innerHTML = m.rows; if (st) tl.scrollTop = st }
}

function renderParts(parts, streaming, plan) {
  const out = []
  let i = 0
  while (i < parts.length) {
    const p = parts[i]
    if (p.t === 'think' || p.t === 'tool') {
      const group = []
      while (i < parts.length && (parts[i].t === 'think' || parts[i].t === 'tool')) { group.push(parts[i]); i++ }
      out.push(workboxHtml(group, streaming && i === parts.length))
    } else if (p.t === 'text') {
      const buf = []
      while (i < parts.length && parts[i].t === 'text') { buf.push(parts[i].text || ''); i++ }
      const cursor = streaming && i === parts.length ? '<span class="cursor"></span>' : ''
      out.push(`<div class="abody md">${renderMarkdown(buf.join(''))}${cursor}</div>`)
    } else i++
  }
  // 待办与运行状态始终钉在正文最下方（参照 Claude Code 底部 shell 指示）
  const planBlock = planHtml(plan)
  if (planBlock) out.push(planBlock)
  const statusBlock = streaming ? runStatusHtml(parts) : ''
  if (statusBlock) out.push(statusBlock)
  return out.join('')
}

// —— 流式就地重组：复用已有顶层节点（尤其 workbox 的 <details>），只更新内容 ——
// 目标：运行中用户点开「正在思考…」时，元素不被 90ms 一次的整段重排摧毁，展开状态得以保留。
function partsSegments(parts) {
  const segs = []
  let i = 0
  while (i < parts.length) {
    const p = parts[i]
    if (p.t === 'think' || p.t === 'tool') {
      const group = []
      while (i < parts.length && (parts[i].t === 'think' || parts[i].t === 'tool')) { group.push(parts[i]); i++ }
      segs.push({ k: 'wb', group })
    } else if (p.t === 'text') {
      const buf = []
      while (i < parts.length && parts[i].t === 'text') { buf.push(parts[i].text || ''); i++ }
      segs.push({ k: 'text', text: buf.join('') })
    } else i++
  }
  return segs
}

function segMatches(el, kind) {
  if (!el) return false
  if (kind === 'wb') return el.classList.contains('workbox')
  if (kind === 'text') return el.classList.contains('abody')
  if (kind === 'plan') return el.classList.contains('planlist')
  if (kind === 'status') return el.classList.contains('runstatus')
  return false
}

function buildSeg(seg, live, streaming) {
  const wrap = document.createElement('div')
  if (seg.k === 'wb') wrap.innerHTML = workboxHtml(seg.group, live)
  else if (seg.k === 'text') wrap.innerHTML = `<div class="abody md">${renderMarkdown(seg.text)}${seg.cursor ? '<span class="cursor"></span>' : ''}</div>`
  else if (seg.k === 'plan') wrap.innerHTML = planHtml(seg.plan)
  else if (seg.k === 'status') wrap.innerHTML = runStatusHtml(seg.parts || [])
  return wrap.firstElementChild
}

function applySeg(existing, seg, live, streaming) {
  if (seg.k === 'wb') { updateWorkbox(existing, seg.group, live); return existing }
  if (seg.k === 'text') {
    existing.innerHTML = renderMarkdown(seg.text) + (seg.cursor ? '<span class="cursor"></span>' : '')
    return existing
  }
  // 计划 / 运行状态固定在末尾，直接整块替换（非点击关键区域）
  const fresh = buildSeg(seg, false, streaming)
  if (fresh) existing.replaceWith(fresh)
  return fresh || existing
}

function reconcileParts(container, parts, streaming, plan) {
  const segs = partsSegments(parts)
  const partsSegCount = segs.length
  if (planHtml(plan)) segs.push({ k: 'plan', plan })
  if (streaming && runStatusHtml(parts)) segs.push({ k: 'status', parts })
  // 仅当「最后一个输出片段」就是工作框/正文时，才带上运行态/光标
  if (streaming && partsSegCount) {
    const lastSeg = segs[partsSegCount - 1]
    if (lastSeg && lastSeg.k === 'text') lastSeg.cursor = true
  }
  let cur = container.firstElementChild
  for (let s = 0; s < segs.length; s++) {
    const seg = segs[s]
    const live = streaming && seg.k === 'wb' && s === partsSegCount - 1
    if (segMatches(cur, seg.k)) {
      const used = applySeg(cur, seg, live, streaming)
      cur = (used || cur).nextElementSibling
    } else {
      const node = buildSeg(seg, live, streaming)
      if (!node) continue
      if (cur) container.insertBefore(node, cur)
      else container.appendChild(node)
      cur = node.nextElementSibling
    }
  }
  while (cur) { const n = cur.nextElementSibling; cur.remove(); cur = n }
}

// 底部常驻：后台仍运行的命令数（相当于 Claude Code 的“x shell”）
function runStatusHtml(parts) {
  const running = (parts || []).filter((p) => p.t === 'tool' && (p.status || 'running') === 'running')
  if (!running.length) return ''
  const last = running[running.length - 1]
  const detail = last.detail || last.name || ''
  const label = running.length > 1
    ? `${running.length} 个命令运行中`
    : (detail ? '正在运行 ' + detail : '正在运行命令')
  return `<div class="runstatus"><span class="tspin"></span><span class="rst" title="${esc(label)}">${esc(label)}</span></div>`
}

function tokenBits(meta) {
  const i = Number(meta.inputTokens) || 0
  const o = Number(meta.outputTokens) || 0
  const c = Number(meta.cachedTokens) || 0
  if (i || o || c) {
    const parts = ['输入 ' + fmtTok(i), '输出 ' + fmtTok(o)]
    if (c) parts.push('缓存 ' + fmtTok(c))
    return parts.join(' · ')
  }
  if (meta.tokens) return '约 ' + fmtTok(meta.tokens) + ' tokens'
  return ''
}

function footHtml(m, streaming, fallbackAgent) {
  const meta = m.meta || {}
  const bits = []
  if (streaming) {
    if (m.startedAt) bits.push('工作中 · ' + fmtDur(Date.now() - m.startedAt))
  } else if (meta.durationMs) bits.push('工作耗时 ' + fmtDur(meta.durationMs))
  const tok = tokenBits(meta)
  if (tok) bits.push(tok)
  const agent = meta.agentName || fallbackAgent || ''
  const model = meta.modelName || ''
  if (agent) bits.push(model && model !== agent ? agent + ' · ' + model : agent)
  return bits.map(esc).join(' · ')
}

// 消息时间标签：今天显示 HH:MM，非今天显示 M-D HH:MM；无效时间返回空串
function msgTime(iso) {
  const d = iso ? new Date(iso) : null
  if (!d || isNaN(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  const hm = pad(d.getHours()) + ':' + pad(d.getMinutes())
  return d.toDateString() === new Date().toDateString() ? hm : ((d.getMonth() + 1) + '-' + d.getDate() + ' ' + hm)
}

function askCardHtml(m) {
  const meta = m.meta || {}
  const qs = (meta.input && Array.isArray(meta.input.questions)) ? meta.input.questions : []
  const answered = m.answered || null
  const body = qs.map((q, qi) => {
    const opts = Array.isArray(q.options) ? q.options : []
    const multi = !!q.multiSelect
    const ans = answered ? answered[q.question] : undefined
    const ansArr = Array.isArray(ans) ? ans : (typeof ans === 'string' ? ans.split(/\s*,\s*/) : [])
    const optHtml = opts.map((o) => {
      const label = String(o.label || '')
      const desc = String(o.description || '')
      const on = answered && ansArr.includes(label)
      return `<button class="qopt${on ? ' on' : ''}" data-qopt data-o="${esc(label)}"${answered ? ' disabled' : ''}>
        <span class="olabel">${esc(label)}</span>${desc ? `<span class="odesc">${esc(desc)}</span>` : ''}</button>`
    }).join('')
    return `<div class="aq" data-qi="${qi}" data-qtext="${esc(q.question || '')}" data-multi="${multi ? '1' : ''}">
      <div class="qq">${esc(q.question || '')}${multi ? '<span class="qmulti">可多选</span>' : ''}</div>
      <div class="qopts">${optHtml}</div>
      ${answered ? '' : '<input class="qother" type="text" placeholder="其他（可输入自定义回答）">'}
    </div>`
  }).join('')
  const foot = answered
    ? `<span class="fdone">${ic('check', 12)} 已回答</span>`
    : '<button class="btn sm primary" data-ask-submit>提交</button>'
  return `<div class="msg a"><div class="askcard" data-ask="${esc(meta.requestId || '')}" data-run="${esc(meta.runId || '')}">
    <div class="ahead">${ic('help-circle', 13)} AI 想向你确认</div>
    ${body}
    <div class="afoot">${foot}</div>
  </div></div>`
}

// 供看板卡片对话复用：opts.agentName 控制底部执行体回退（看板不沿用项目对话当前选中的执行体）
export function messageHtml(m, opts = {}) {
  const kind = m.kind || 'text'
  if (kind === 'context') {
    const meta = m.meta || {}
    return `<details class="ctxchg"><summary>${esc(meta.summary || m.content || '工作区变更')}</summary>
      <pre>${esc(meta.details || '')}</pre></details>`
  }
  if (kind === 'aux') {
    const meta = m.meta || {}
    const st = meta.status || 'done'
    const stateHtml = st === 'running'
      ? '<span class="tspin"></span>'
      : st === 'error'
        ? '<span class="aux-dot error"></span>'
        : '<span class="aux-dot done"></span>'
    const summary = meta.summary ? `<span class="aux-sum">${esc(meta.summary)}</span>` : ''
    const body = meta.details ? `<div class="aux-body"><pre>${esc(meta.details)}</pre></div>` : ''
    return `<div class="msg a"><details class="auxcard${st === 'error' ? ' err' : ''}"${st === 'error' ? ' open' : ''}>
      <summary><span class="aux-ico">${ic('sparkles', 13)}</span><span class="aux-title">${esc(meta.title || '辅助处理')}</span>${summary}<span class="aux-state">${stateHtml}</span></summary>
      ${body}</details></div>`
  }
  if (kind === 'subagent') {
    const meta = m.meta || {}
    const st = meta.status || 'pending'
    return `<div class="subcard" data-sub="${esc(meta.childSessionId || '')}">
      <div class="shead">${ic('bot', 13)}<span class="stt">${esc(meta.title || '子代理')}</span>
        <span class="sst">${esc(meta.agentName || '')}${meta.agentName ? ' · ' : ''}${esc(STATUS_TEXT[st] || st)}</span></div>
      ${meta.result ? `<div class="sres">${esc(meta.result)}</div>` : ''}
      ${meta.childSessionId ? `<button class="btn sm open" data-open-session="${esc(meta.childSessionId)}">打开子会话</button>` : ''}
    </div>`
  }
  if (kind === 'plan') {
    const meta = m.meta || {}
    const subs = Array.isArray(meta.subtasks) ? meta.subtasks : []
    const body = subs.map((s, i) => `${i + 1}. ${esc(s.title || '')} → ${esc(s.agent || '')}`).join('<br>')
    return `<div class="planbox"><b>编排计划</b>${body ? '<br>' + body : ''}</div>`
  }
  if (kind === 'error') {
    return `<div class="err">${esc(m.content)}</div>`
  }
  if (kind === 'diff') {
    const meta = m.meta || {}
    const files = Array.isArray(meta.files) ? meta.files : []
    const rows = files.map(diffFileHtml).join('')
    const note = meta.note ? `<span class="dnote">${esc(meta.note)}</span>` : ''
    const adds = files.reduce((n, f) => n + (Number(f.adds) || 0), 0)
    const dels = files.reduce((n, f) => n + (Number(f.dels) || 0), 0)
    // 文件多时默认收起，点标题行展开/收起
    const open = files.length > 5 ? '' : ' open'
    const allBtn = files.length > 1 ? `<button class="dall" data-open-diff="all">全部</button>` : ''
    return `<details class="diffbox"${open} data-mid="${esc(m.id)}"><summary class="dhead">
      <span class="dbchev">${ic('chevron-right', 12)}</span>${ic('git-compare', 13)}
      <span class="dtitle">${esc(m.content || '本次修改')}</span>
      <span class="dfiles">${files.length} 个文件</span>
      <span class="dstat"><span class="plus">+${adds}</span><span class="minus">−${dels}</span></span>${allBtn}
      ${note}</summary>
      <div class="dbody">${rows}</div></details>`
  }
  if (kind === 'ask') return askCardHtml(m)
  if (m.role === 'user') {
    const meta = m.meta || {}
    const atts = Array.isArray(meta.attachments) ? meta.attachments : []
    const imgs = atts
      .filter((a) => a && (a.thumb || a.dataUrl))
      .map((a) => `<img class="uimg" src="${esc(a.thumb || a.dataUrl)}"${a.path ? ` data-path="${esc(a.path)}"` : ''} alt="${esc(a.name || '图片')}" title="点击放大">`)
      .join('')
    const textHtml = m.content ? `<div class="bub">${esc(m.content)}</div>` : ''
    const t = msgTime(m.created_at)
    return `<div class="msg u" data-mid="${esc(m.id || '')}" data-run="${esc((m.meta && m.meta.runId) || m.run_id || '')}">${textHtml}${imgs ? `<div class="ubatt">${imgs}</div>` : ''}${t ? `<span class="mtime">${esc(t)}</span>` : ''}</div>`
  }
  if (m.pending) {
    return `<div class="msg a"><div class="pendthink"><span class="tspin"></span><span>思考中…</span></div></div>`
  }
  const streaming = !!m.stream
  const plan = m.plan || (m.meta && m.meta.plan) || []
  const fallbackAgent = Object.prototype.hasOwnProperty.call(opts, 'agentName')
    ? opts.agentName
    : ((info && info.agentName) || '')
  const foot = footHtml(m, streaming, fallbackAgent)
  const t = msgTime(m.created_at)
  const footBits = []
  if (t) footBits.push(esc(t))
  if (foot) footBits.push(foot)
  const footLine = footBits.length ? `<div class="turnfoot">${footBits.join(' · ')}</div>` : ''
  return `<div class="msg a" data-mid="${esc(m.id || '')}" data-run="${esc((m.meta && m.meta.runId) || m.run_id || '')}"><div class="parts">${renderParts(partsOf(m), streaming, plan)}</div>${footLine}</div>`
}

function diffFileHtml(f, i) {
  const file = f || {}
  const st = file.status === 'added' ? 'A' : file.status === 'deleted' ? 'D' : 'M'
  const cls = file.status === 'added' ? 'add' : file.status === 'deleted' ? 'del' : 'mod'
  let body
  if (file.binary) {
    body = `<div class="dtag">二进制文件</div>`
  } else if (file.patch) {
    const full = String(file.patch)
    const shown = full.length > DIFF_INLINE_LIMIT ? full.slice(0, DIFF_INLINE_LIMIT) + '\n…（已截断）' : full
    body = `<pre>${diffPre(shown)}</pre><div class="dopen"><button data-open-diff="${i}">在标签页打开完整 diff</button></div>`
  } else {
    body = ''
  }
  return `<details class="drow"><summary><span class="dst ${cls}">${st}</span>
    <span class="dp">${esc(file.path || '')}</span>
    <span class="dn"><span class="plus">+${Number(file.adds) || 0}</span><span class="minus">−${Number(file.dels) || 0}</span></span></summary>${body}</details>`
}

function diffPre(text) {
  return String(text || '').replace(/\n$/, '').split(/\r?\n/).map((line) => {
    let cls = 'dl'
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) cls += ' meta'
    else if (line.startsWith('@@')) cls += ' hunk'
    else if (line.startsWith('+')) cls += ' in'
    else if (line.startsWith('-')) cls += ' out'
    return `<span class="${cls}">${esc(line) || ' '}</span>`
  }).join('')
}

function renderAll() {
  cancelStreamRender() // 整段重渲染会取代尚未执行的流式局部渲染，避免其随后又覆盖一次
  const inner = $('#chatInner')
  if (!messages.length) {
    inner.innerHTML = `<div class="empty">还没有对话。在下方输入需求，Enter 发送。</div>`
    msgEls = []
    return
  }
  inner.innerHTML = messages.map(messageHtml).join('')
  msgEls = Array.from(inner.children)
  inner.querySelectorAll('.abody').forEach((b) => {
    highlightIn(b)
    enhanceMarkdown(b, { root: taskRoot() })
  })
  refreshIcons()
}

// 挂载单条消息元素：只对这一条做代码高亮与富内容增强（避免整段历史反复处理）
function mountMessage(m) {
  const tmp = document.createElement('div')
  tmp.innerHTML = messageHtml(m)
  const el = tmp.firstElementChild || document.createElement('div')
  el.querySelectorAll('.abody').forEach((b) => {
    highlightIn(b)
    enhanceMarkdown(b, { root: taskRoot() })
  })
  return el
}

// 增量渲染：从 from 起把新增消息追加进对话区；DOM 与 messages 未对齐时回退整段渲染
function renderNew(from) {
  const inner = $('#chatInner')
  if (!inner) return
  if (msgEls.length !== from) { renderAll(); return }
  if (inner.firstElementChild && inner.firstElementChild.classList.contains('empty')) inner.innerHTML = ''
  for (let i = from; i < messages.length; i++) {
    const el = mountMessage(messages[i])
    inner.appendChild(el)
    msgEls.push(el)
  }
  refreshIcons()
}

// 就地替换第 i 条消息（用于流式结束定格、回答卡片更新等 mutation）
function rerenderAt(i) {
  if (i < 0 || i >= messages.length) return
  if (msgEls.length !== messages.length) { renderAll(); return }
  const old = msgEls[i]
  const el = mountMessage(messages[i])
  if (old && old.parentNode) { old.replaceWith(el); msgEls[i] = el; refreshIcons() }
  else renderAll()
}

function rerenderLast() {
  if (messages.length) rerenderAt(messages.length - 1)
}

function scrollBottom(force) {
  const sc = $('#chatScroll')
  if (!sc) return
  if (force || sc.scrollHeight - sc.scrollTop - sc.clientHeight < 160) sc.scrollTop = sc.scrollHeight
}

async function send() {
  const input = $('#chatInput')
  const text = input.value.trim()
  const atts = pendingAttachments.map(({ name, mime, dataUrl, sendDataUrl, thumb, size }) => ({ name, mime, dataUrl, sendDataUrl, thumb, size }))
  if ((!text && !atts.length) || !taskId) return
  if (info && isArchived(info.task)) return
  input.value = ''
  autosize()
  clearAttachments()
  drafts.delete(taskId) // 已发送，清掉该任务的草稿，切回时不再回填
  // 运行中：优先把消息直接插入正在执行的回合（对齐 Claude Code TUI 的「在运行中投放」）；
  // 执行体不支持或进程已结束时，退回排队、等本轮结束后再发。
  if (running && runId) {
    chatApi('inject', { taskId, sessionId, runId, text, attachments: atts }).then((r) => {
      if (r && r.injected) return // 已插入，气泡由 user 事件回显
      enqueue(text, atts)
    }).catch(() => enqueue(text, atts))
    return
  }
  enqueue(text, atts)
  if (!running) drainIfQueued()
}

function dispatchSend(text, atts) {
  running = true
  updateButtons()
  chatApi('send', { taskId, sessionId, text, attachments: atts || [] }).then((r) => {
    runId = r && r.runId
  }).catch((e) => {
    pendingAttachments = (atts || []).map((a) => ({ ...a, id: a.id || ('att-' + Math.random().toString(36).slice(2)) }))
    renderAttachments()
    const input = $('#chatInput')
    if (input) { input.value = text || ''; autosize() }
    if (text) drafts.set(taskId, text)
    running = false
    updateButtons()
    toast('发送失败：' + e.message, 'err', 4000)
  })
}

// 供功能图/画板把上下文预填或直接发送到 AI 对话
export function prefillChat(text) {
  if (!taskId) return
  showPane('ai')
  const el = $('#chatInput')
  if (!el) return
  el.value = text || ''
  autosize()
  el.focus()
  try { el.setSelectionRange(el.value.length, el.value.length) } catch {}
}

export async function sendChatText(text) {
  if (!taskId) return
  showPane('ai')
  const el = $('#chatInput')
  if (!el) return
  el.value = text || ''
  autosize()
  await send()
}

// 会话管理「发送」：把提示词（含粘贴的图片）作为一条消息发到当前任务的会话
export async function sendChatMessage(payload = {}) {
  if (!taskId) return false
  showPane('ai')
  const extra = Array.isArray(payload.attachments) ? payload.attachments : []
  if (extra.length) {
    const room = ATT_MAX - pendingAttachments.length
    if (room > 0) { pendingAttachments = pendingAttachments.concat(extra.slice(0, room)); renderAttachments() }
  }
  const el = $('#chatInput')
  if (el) { el.value = String(payload.text || ''); autosize() }
  await send()
  return true
}

export function currentChatSession() {
  return { taskId, sessionId }
}

async function stop() {
  // 停止前把尚未发出的队列内容回写到输入框，并清空队列
  flushQueueToInput()
  if (!runId) return
  try { await chatApi('stop', { runId }) } catch {}}

async function newSession() {
  if (!taskId) return
  try {
    const s = await store('sessions.create', { dto: { taskId, title: '会话 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) } })
    await renderChat(taskId, s.id)
    toast('已新建会话')
  } catch (e) { toast('新建会话失败：' + e.message, 'err') }
}

async function deleteChatSession(sid, session) {
  const name = (session && session.title) || '该会话'
  const ok = await dialog('confirm', { message: `删除会话「${name}」？`, detail: '将删除该会话的全部消息与运行记录，无法恢复。主会话与隐藏会话不可删除。' })
  if (!ok) return
  try {
    await store('sessions.delete', { id: sid })
    if (sid === sessionId) await renderChat(taskId) // 删的是当前会话：重新初始化会回落到主会话
    else { if (info) info.sessions = (info.sessions || []).filter((x) => x.id !== sid); refreshChatHeader() }
    toast('已删除会话')
  } catch (e) { toast('删除失败：' + e.message, 'err') }
}

export function handleEvent(ev) {
  if (!ev || ev.taskId !== taskId) return
  if (ev.sessionId && sessionId && ev.sessionId !== sessionId) return
  // 收尾（done）后迟到的实时增量：直接丢弃，避免把已结束的回合重新点亮成运行中、并留下「工作中」气泡。
  // 注意幂等顺序：必须在下面的 `if (ev.runId && !runId) runId = ev.runId` 之前判断，否则 runId 会被复活。
  if (ev.runId && finishedRunIds.has(ev.runId)
    && (ev.type === 'delta' || ev.type === 'step' || ev.type === 'thinking' || ev.type === 'plan')) return
  if (ev.runId && !runId) runId = ev.runId
  const type = ev.type
  if (type === 'featuremap') { emit('featuremap-updated', { taskId: ev.taskId, map: ev.map }); return }
  if (type === 'aux') {
    const meta = { title: ev.title || '辅助处理', status: ev.status || 'done', summary: ev.summary || '', details: ev.details || '' }
    const existingIdx = ev.messageId ? messages.findIndex((m) => m.id === ev.messageId) : -1
    if (existingIdx >= 0) {
      const existing = messages[existingIdx]
      existing.kind = 'aux'; existing.role = 'assistant'; existing.meta = meta; existing.pending = false; existing.stream = false
      rerenderAt(existingIdx)
    } else {
      const from = messages.length
      messages.push({ id: ev.messageId || ('aux-' + Date.now()), role: 'assistant', kind: 'aux', content: '', meta })
      renderNew(from)
    }
    scrollBottom(true)
    return
  }
  if (type === 'board-sent') { emit('board-sent', ev.taskId); return }
  if (type === 'context') {
    const from = messages.length
    messages.push({
      id: ev.messageId, role: 'assistant', kind: 'context', content: ev.summary || '',
      meta: { summary: ev.summary, details: ev.details, count: ev.count }
    })
    renderNew(from)
    scrollBottom(true)
    return
  }
  if (type === 'diff') {
    const from = messages.length
    messages.push({
      id: ev.messageId, role: 'assistant', kind: 'diff', content: ev.summary || '',
      meta: { files: ev.files || [], note: ev.note || '' }
    })
    renderNew(from)
    scrollBottom(true)
    // 本回合有文件改动：刷新文件树并重读未修改的已打开文件（远程任务没有本地 watcher，靠这里兜底）
    emit('files-changed')
    return
  }
  if (type === 'ask') {
    // 问到用户：清掉空的“思考中”占位，把已产出的流式内容定格，插入提问卡片
    messages = messages.filter((m) => !(m.stream && m.pending && !m.content && !(m.parts || []).length))
    messages.forEach((m) => { if (m.stream) { m.stream = false; m.pending = false } })
    messages.push({
      id: ev.messageId, role: 'assistant', kind: 'ask', content: '',
      meta: { requestId: ev.requestId, input: ev.input || {}, runId: ev.runId || runId }
    })
    renderAll()
    scrollBottom(true)
    return
  }
  if (type === 'user') {
    // 运行中插入：先把当前正在流式输出的助手气泡定格，插入的用户消息才会排在其后，
    // 后续被注入触发的输出则会自然开一个新的助手气泡（append-only 风格，与执行体一致）。
    if (ev.injected) {
      const cur = messages[messages.length - 1]
      if (cur && cur.stream) {
        cur.stream = false; cur.pending = false
        try { closeStreamMsg(cur, {}) } catch {}
        rerenderAt(messages.length - 1)
      }
    }
    const from = messages.length
    messages.push({ id: ev.messageId, role: 'user', kind: 'text', content: ev.text, created_at: new Date().toISOString(), meta: { attachments: ev.attachments || [], injected: !!ev.injected } })
    // 立即给出“思考中…”占位，避免执行体启动的几秒空白
    if (running && !messages.some((m) => m.stream)) {
      messages.push({
        role: 'assistant', kind: 'text', content: '', thinking: '', steps: [], parts: [], plan: [],
        stream: true, pending: true, startedAt: Date.now(), created_at: new Date().toISOString(), meta: {}
      })
    }
    renderNew(from)
    scrollBottom(true)
    return
  }
  if (type === 'shell') {
    upsertShell(ev.shell)
    renderShells()
    return
  }
  if (type === 'step') {
    if (orchestrateActive && !allowDelta) return
    if (!running) { running = true; updateButtons() }
    const last = ensureStreamMsg()
    last.pending = false
    if (!last.steps) last.steps = []
    const st = ev.step || {}
    if (st.id) {
      const i = last.steps.findIndex((s) => s.id === st.id)
      if (i >= 0) last.steps[i] = { ...last.steps[i], ...st }
      else last.steps.push({ name: '步骤', ...st })
    }
    upsertTool(last, st)
    scheduleStreamRender(last)
    return
  }
  if (type === 'plan') {
    if (orchestrateActive && !allowDelta) return
    if (!running) { running = true; updateButtons() }
    const last = ensureStreamMsg()
    last.pending = false
    last.plan = Array.isArray(ev.plan) ? ev.plan : []
    scheduleStreamRender(last)
    return
  }
  if (type === 'thinking') {
    if (orchestrateActive && !allowDelta) return
    if (!running) { running = true; updateButtons() }
    const last = ensureStreamMsg()
    last.pending = false
    last.thinking = (last.thinking || '') + ev.text
    pushThink(last, ev.text)
    scheduleStreamRender(last)
    return
  }
  if (type === 'delta') {
    if (orchestrateActive && !allowDelta) return
    if (!running) { running = true; updateButtons() }
    const last = ensureStreamMsg()
    last.pending = false
    last.content += ev.text
    pushText(last, ev.text)
    scheduleStreamRender(last)
    return
  }
  if (type === 'reset') {
    // 主进程检测到上下文超限并自动压缩重试：清空本轮已流式输出的错误文本，用重试结果重新填充
    cancelStreamRender()
    const last = messages[messages.length - 1]
    if (last && last.stream) {
      last.content = ''
      last.parts = []
      last.thinking = ''
      last.steps = []
      last.plan = null
      rerenderLast()
    }
    return
  }
  if (type === 'done') {
    cancelStreamRender()
    const wasOrchestrate = orchestrateActive
    if (ev.runId || runId) {
      if (finishedRunIds.size > 200) finishedRunIds.clear()
      finishedRunIds.add(ev.runId || runId)
    }
    running = false
    runId = null
    orchestrateActive = false
    allowDelta = true
    updateButtons()
    // 空占位（未产生任何内容）直接移除，避免留下空的助手气泡
    if (messages.length && messages[messages.length - 1].stream && messages[messages.length - 1].pending
      && !messages[messages.length - 1].content && !(messages[messages.length - 1].parts || []).length) {
      messages.pop()
      if (msgEls.length === messages.length + 1) { const g = msgEls.pop(); if (g && g.parentNode) g.remove() }
    }
    const last = messages[messages.length - 1]
    if (ev.error) {
      // 先把本轮的流式气泡定格（工具置完成、收起思考），否则看门狗/报错中止后气泡仍停在「工作中」
      if (last && last.stream) { last.stream = false; closeStreamMsg(last, {}); rerenderLast() }
      const from = messages.length
      messages.push({ role: 'assistant', kind: 'error', content: '出错：' + ev.error, meta: {} })
      renderNew(from)
      scrollBottom(true)
      return
    }
    if (last && last.stream) {
      last.stream = false
      last.created_at = new Date().toISOString() // 以回复完成时间作为该条回复时间
      closeStreamMsg(last, ev)
      rerenderLast()
    } else if (ev.content) {
      const from = messages.length
      messages.push({
        id: ev.messageId, run_id: ev.runId, role: 'assistant', kind: 'text', content: ev.content, created_at: new Date().toISOString(),
        meta: {
          tokens: ev.tokens, parts: ev.parts, durationMs: ev.durationMs, plan: ev.plan || undefined,
          inputTokens: ev.inputTokens, outputTokens: ev.outputTokens, cachedTokens: ev.cachedTokens
        }
      })
      renderNew(from)
    }
    scrollBottom(true)
    if (!wasOrchestrate) refreshChatHeader()
    // 正停在本任务的 AI 对话且窗口可见：本轮回复即时算作已读
    if (state.pane === 'ai' && document.visibilityState !== 'hidden') markTaskRead(taskId)
    // 本轮正常结束：若有排队消息，自动发出下一条（顺序接力，一条一轮）
    drainIfQueued()
    return
  }
  if (type === 'child') {
    const idx = messages.findIndex((m) => m.kind === 'subagent' && m.id && m.id === ev.messageId)
    const meta = {
      childSessionId: ev.childSessionId, title: ev.title, agentName: ev.agentName,
      status: ev.status, result: ev.result || ''
    }
    if (idx >= 0) {
      messages[idx] = { ...messages[idx], meta: { ...(messages[idx].meta || {}), ...meta } }
      rerenderAt(idx)
    } else {
      const from = messages.length
      messages.push({ id: ev.messageId, role: 'assistant', kind: 'subagent', content: '', meta })
      renderNew(from)
    }
    scrollBottom(false)
    return
  }
  if (type === 'orchestrate') {
    orchestrateActive = true
    if (ev.stage === 'plan') {
      allowDelta = false
      // 编排开始：去掉“思考中…”占位，用计划卡片代替
      const pi = messages.findIndex((m) => m.stream && m.pending && !m.content && !(m.parts || []).length)
      if (pi >= 0) messages.splice(pi, 1)
      messages.push({
        id: ev.messageId, role: 'assistant', kind: 'plan', content: '编排计划',
        meta: { subtasks: ev.subtasks || [] }
      })
      renderAll()
      scrollBottom(true)
    } else if (ev.stage === 'child') {
      if (!running) { running = true; updateButtons() }
      if (Number(ev.index) === Number(ev.total) - 1) allowDelta = true
    }
    return
  }
  if (type === 'summary') {
    if (info && info.session) info.session.summary = ev.summary
    toast('会话摘要已更新')
    return
  }
  if (type === 'brief') {
    if (info && info.task) info.task.brief = ev.brief
    emit('brief-updated', { taskId: ev.taskId, brief: ev.brief })
    return
  }
  if (type === 'keyinfo') {
    emit('keyinfo-updated', { taskId: ev.taskId, content: ev.content })
    return
  }
}

function ensureStreamMsg() {
  let last = messages[messages.length - 1]
  if (!last || last.role !== 'assistant' || last.kind !== 'text' || !last.stream) {
    const from = messages.length
    last = {
      role: 'assistant', kind: 'text', content: '', thinking: '', steps: [], parts: [], plan: [],
      stream: true, startedAt: Date.now(), created_at: new Date().toISOString(), meta: {}
    }
    messages.push(last)
    renderNew(from)
    scrollBottom(true)
  }
  return last
}

function lastPartOf(msg) {
  return msg.parts && msg.parts.length ? msg.parts[msg.parts.length - 1] : null
}

function pushThink(msg, text) {
  if (!text) return
  if (!msg.parts) msg.parts = []
  const last = lastPartOf(msg)
  if (last && last.t === 'think' && last.ms == null) last.text += text
  else msg.parts.push({ t: 'think', text, at: Date.now() })
}

function closeThinkPart(msg) {
  const last = lastPartOf(msg)
  if (last && last.t === 'think' && last.ms == null) last.ms = Date.now() - (last.at || Date.now())
}

function pushText(msg, text) {
  if (!text) return
  if (!msg.parts) msg.parts = []
  closeThinkPart(msg)
  const last = lastPartOf(msg)
  if (last && last.t === 'text') last.text += text
  else msg.parts.push({ t: 'text', text })
}

function upsertTool(msg, st) {
  if (!st || !st.id) return
  if (!msg.parts) msg.parts = []
  closeThinkPart(msg)
  let p = msg.parts.find((x) => x.t === 'tool' && x.id === st.id)
  if (!p) {
    p = {
      t: 'tool', id: st.id, name: st.name || '步骤', detail: st.detail || '',
      status: st.status || 'running', at: Date.now()
    }
    msg.parts.push(p)
  } else {
    if (st.name) p.name = st.name
    if (st.detail != null) p.detail = st.detail
    if (st.status) p.status = st.status
  }
  if (p.status !== 'running' && p.ms == null) p.ms = Date.now() - (p.at || Date.now())
}

function closeStreamMsg(msg, ev) {
  // 补上落库后的真实消息 id / runId：流式占位气泡此前没有 id，
  // 执行流等外部模块要靠 data-mid / data-run 把内容挂到这条回答后面。
  if (ev && ev.messageId) msg.id = ev.messageId
  if (ev && ev.runId) msg.run_id = ev.runId
  closeThinkPart(msg)
  for (const p of msg.parts || []) {
    if (p.t === 'tool' && p.status === 'running') {
      p.status = 'done'
      if (p.ms == null) p.ms = Date.now() - (p.at || Date.now())
    }
  }
  if (Array.isArray(ev && ev.parts) && ev.parts.length) msg.parts = ev.parts
  if (ev && Array.isArray(ev.plan) && ev.plan.length) msg.plan = ev.plan
  const meta = { ...(msg.meta || {}), parts: msg.parts || [] }
  if (msg.thinking) meta.thinking = msg.thinking
  if (msg.steps && msg.steps.length) meta.steps = msg.steps
  if (msg.plan && msg.plan.length) meta.plan = msg.plan
  if (ev && ev.tokens) meta.tokens = ev.tokens
  if (ev && ev.inputTokens != null) meta.inputTokens = ev.inputTokens
  if (ev && ev.outputTokens != null) meta.outputTokens = ev.outputTokens
  if (ev && ev.cachedTokens != null) meta.cachedTokens = ev.cachedTokens
  meta.durationMs = (ev && ev.durationMs) || (msg.startedAt ? Date.now() - msg.startedAt : 0)
  msg.meta = meta
  if (ev && ev.content != null && ev.content !== '') msg.content = ev.content
}

function partsSig(parts, plan) {
  let s = ''
  for (const p of parts || []) {
    if (p.t === 'text') s += 'x' + String(p.text || '').length
    else if (p.t === 'think') s += 'k' + String(p.text || '').length + (p.ms != null ? 'm' : '')
    else s += 't' + (p.id || '') + ':' + (p.status || '') + ':' + String(p.detail || '').length + (p.ms != null ? 'm' : '')
  }
  return s + '|p' + (plan || []).map((x) => (x.status || '') + String(x.text || '').length).join(',')
}

// 流式渲染节流：把每帧全量重排降为约 90ms 一次，避免不断增长的文本被反复解析/重排（O(n²) 卡顿）
let streamTimer = 0
let pendingStreamMsg = null
let lastStreamAt = 0
const STREAM_MIN_INTERVAL = 90
const STREAM_MAX_INTERVAL = 500
function scheduleStreamRender(msg) {
  pendingStreamMsg = msg
  if (streamTimer) return
  // 文本越长节流越狠：整段 markdown 每帧全量重解析是 O(n²)，长回复时降低刷新频率以压住主线程
  const len = (msg && msg.content) ? msg.content.length : 0
  const interval = Math.min(STREAM_MAX_INTERVAL, STREAM_MIN_INTERVAL + Math.floor(len / 120))
  const wait = Math.max(0, interval - (Date.now() - lastStreamAt))
  streamTimer = setTimeout(() => {
    streamTimer = 0
    lastStreamAt = Date.now()
    const m = pendingStreamMsg
    pendingStreamMsg = null
    if (!m) return
    // 不在 AI 对话页时不重排（留到切回或结束时统一渲染），避免切页/移窗时与流式重排叠加卡顿
    if (state.pane !== 'ai') { pendingStreamMsg = m; return }
    flushStreamRender(m)
  }, wait)
}
function cancelStreamRender() {
  if (streamTimer) { clearTimeout(streamTimer); streamTimer = 0 }
  pendingStreamMsg = null
}
function flushStreamRender(msg) {
  const els = document.querySelectorAll('#chatInner .msg.a')
  const el = els[els.length - 1]
  if (!el) { renderAll(); return }
  const container = el.querySelector('.parts')
  if (!container) { renderAll(); return }
  const sig = partsSig(msg.parts, msg.plan)
  if (container.dataset.sig !== sig) {
    // 就地重组并复用已有节点（尤其 workbox 的 <details>）：不再整段 innerHTML 重建，
    // 这样用户运行中点开「正在思考…」不会被下一次刷新拆掉，展开状态与点击都得以保留。
    reconcileParts(container, msg.parts || [], true, msg.plan)
    container.dataset.sig = sig
    refreshIcons()
    // 流式期间跳过高成本的代码高亮与富内容增强（图片/路径探测、代码工具条、大量 IPC），
    // 留到本轮 done 时的完整渲染统一处理，避免拖慢每一帧
  }
  let foot = el.querySelector('.turnfoot')
  if (!foot) {
    foot = document.createElement('div')
    foot.className = 'turnfoot'
    el.appendChild(foot)
  }
  foot.innerHTML = footHtml(msg, true)
  scrollBottom(false)
}

// ---------- @ 文件/文件夹引用选择器（按目录逐层浏览） ----------

function relJoin(dir, name) { return dir ? dir + '/' + name : name }

// 只读取当前层，逐层浏览；目录不可读返回 null
async function listDirEntries(relDir) {
  const root = info && info.task && info.task.path
  if (!root) return null
  // 超出任务目录的相对路径（如手输 @../）直接收起，避免主进程报错
  if (relDir.split('/').some((seg) => seg === '..')) return null
  let list
  try { list = await fsapi('readDir', { path: relDir ? joinPath(root, relDir) : root }) } catch { return null }
  const out = []
  for (const it of list) {
    if (it.name.startsWith('.')) continue
    if (it.dir) {
      if (MENTION_SKIP.has(it.name)) continue
      out.push({ name: it.name, path: relJoin(relDir, it.name), dir: true })
    } else {
      out.push({ name: it.name, path: relJoin(relDir, it.name), dir: false })
    }
  }
  out.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name)))
  return out
}

function mentionEl() {
  let el = document.getElementById('chatMention')
  if (el) return el
  const comp = document.querySelector('#pane-ai .comp')
  if (!comp) return null
  el = document.createElement('div')
  el.id = 'chatMention'
  comp.appendChild(el)
  return el
}

async function updateMention() {
  const el = $('#chatInput')
  if (!el || !taskId) { hideMention(); return }
  const m = el.value.slice(0, el.selectionStart).match(/(^|[\s(])@([^\s@]*)$/)
  if (!m) { hideMention(); return }
  const query = m[2]
  const start = el.selectionStart - query.length - 1
  const end = el.selectionStart
  const slash = query.lastIndexOf('/')
  const relDir = slash >= 0 ? query.slice(0, slash) : ''
  const filter = (slash >= 0 ? query.slice(slash + 1) : query).toLowerCase()
  const entries = await listDirEntries(relDir)
  if (!entries && relDir) { hideMention(); return }
  let items
  let mode
  if (relDir) {
    // 进入子目录：单列文件浏览，顶部提供「..」返回上一层
    mode = 'dir'
    const parts = relDir.split('/')
    parts.pop()
    const rest = (entries || []).filter((e) => e.name.toLowerCase().includes(filter))
    mention.truncated = rest.length > MENTION_MAX
    items = [{ name: '..', path: parts.join('/'), dir: true, up: true }].concat(rest.slice(0, MENTION_MAX))
  } else {
    // 根级：左侧 Tab 切换「文件系统 / 智能体 / 共享 task」
    mode = 'root'
    const wasOpen = mention.open
    const all = (entries || []).filter((e) => e.name.toLowerCase().includes(filter))
    mention.truncated = all.length > MENTION_MAX
    const candidates = {
      files: all.slice(0, MENTION_MAX),
      agents: otherTaskItems(filter),
      shared: []
    }
    try {
      const shared = await invoke('shareRelay', 'sharedTasks')
      candidates.shared = sharedTaskItems(shared, filter)
    } catch {}
    mention.candidates = candidates
    mention.counts = { files: all.length, agents: candidates.agents.length, shared: candidates.shared.length }
    if (!candidates.files.length && !candidates.agents.length && !candidates.shared.length) { hideMention(); return }
    // 每次新打开 @ 默认文件系统；之后鼠标/左右键切换，不在输入时自动跳 Tab
    if (!wasOpen) { mention.tab = 'files'; mention.focus = 'list' }
    const tab = mention.tab || 'files'
    mention.tab = tab
    items = candidates[tab] || []
  }
  const prevKey = mention.currentKey
  mention.open = true
  mention.items = items
  mention.mode = mode
  mention.dir = relDir
  mention.start = start
  mention.end = end
  const found = items.findIndex((e) => (e.task ? 'task:' + e.id : e.path) === prevKey)
  mention.idx = found >= 0 ? found : 0
  renderMention()
}

// 可 @ 引用的其他任务（排除当前任务、看板短任务、笔记库/主动任务/对话/新手指引等内部任务）；
// 按名称/简介过滤；work 在前、code 在后。列表可滚动，不再只截前 12 个。
function otherTaskItems(filter) {
  const f = String(filter || '').toLowerCase()
  const list = (state.tasks || [])
    .filter((t) => t.id !== taskId
      && (t.scope || 'long') !== 'board'
      && t.scope !== 'proactive'
      && t.scope !== 'orchestrator'
      && t.scope !== 'onboard'
      && !isNotesVault(t))
    .filter((t) => !f || String(t.name || '').toLowerCase().includes(f) || String(t.brief || '').toLowerCase().includes(f))
    .slice(0, MENTION_MAX)
  const isCode = (t) => t.type === 'code'
  list.sort((a, b) => (isCode(a) ? 1 : 0) - (isCode(b) ? 1 : 0))
  return list.map((t) => ({
    name: t.name, task: true, id: t.id, insert: '@[' + t.name + ']',
    brief: t.brief || '', type: isCode(t) ? 'code' : 'work'
  }))
}

// 可 @ 的共享 task（vas-api：公开 + 指定给我）
function sharedTaskItems(list, filter) {
  const f = String(filter || '').toLowerCase()
  return (Array.isArray(list) ? list : [])
    .filter((x) => !f
      || String(x.task_name || '').toLowerCase().includes(f)
      || String(x.brief || '').toLowerCase().includes(f)
      || String(x.owner_name || '').toLowerCase().includes(f))
    .slice(0, 30)
    .map((x) => ({
      name: x.task_name || '共享任务',
      task: true,
      shared: true,
      shareId: x.share_id,
      ownerName: x.owner_name || '',
      online: !!x.online,
      taskAvailable: !!x.task_available,
      brief: x.brief || '',
      insert: '@[' + (x.task_name || '共享任务') + ']',
      type: 'shared'
    }))
}

// 单行渲染：目录/文件/任务/.. 共用（i 为在 mention.items 中的下标）
function mentionRow(e, i) {
  const on = i === mention.idx ? ' on' : ''
  if (e.up) {
    return `<div class="mi dir up${on}" data-act="up" data-i="${i}">
      <i data-lucide="corner-up-left" style="width:13px;height:13px;color:#dcb67a"></i>
      <span class="mn">..（上层）</span></div>`
  }
  if (e.shared) {
    const st = e.online ? (e.taskAvailable ? '在线' : '不可用') : '离线'
    return `<div class="mi task shared${on}" data-act="pick" data-i="${i}" title="${esc((e.ownerName ? '分享人：' + e.ownerName + ' · ' : '') + (e.brief || ''))}">
      <i data-lucide="globe" style="width:13px;height:13px;color:#60a5fa"></i>
      <span class="mn">${esc(e.name)}</span>
      <span class="mtag" style="color:${e.online && e.taskAvailable ? '#2dd4bf' : '#8b949e'}">共享 · ${esc(st)}</span></div>`
  }
  if (e.task) {
    return `<div class="mi task${on}" data-act="pick" data-i="${i}" title="${esc(e.brief || '')}">
      <i data-lucide="bot" style="width:13px;height:13px;color:#2dd4bf"></i>
      <span class="mn">${esc(e.name)}</span></div>`
  }
  if (e.dir) {
    return `<div class="mi dir${on}" data-act="enter" data-i="${i}">
      <i data-lucide="folder" style="width:13px;height:13px;color:#dcb67a"></i>
      <span class="mn">${esc(e.name)}</span>
      <span class="mref" data-act="ref" data-path="${esc(e.path)}">引用</span></div>`
  }
  return `<div class="mi${on}" data-act="pick" data-i="${i}">
    <i data-lucide="file" style="width:13px;height:13px"></i>
    <span class="mn">${esc(e.name)}</span></div>`
}

function renderMention() {
  const el = mentionEl()
  if (!el) return
  el.innerHTML = mention.mode === 'dir' ? renderDirMention() : renderRootMention()
  el.style.display = 'block'
  refreshIcons()
  el.onmousedown = (ev) => {
    // 阻止冒泡到 document：切 Tab 会重建面板，旧 target 脱离 DOM 后会被误判为点击外部
    ev.stopPropagation()
    const mtabEl = ev.target.closest('[data-mtab]')
    if (mtabEl) { ev.preventDefault(); setMentionTab(mtabEl.getAttribute('data-mtab'), false); return }
    const t = ev.target.closest('[data-act]')
    if (!t) return
    ev.preventDefault()
    const act = t.getAttribute('data-act')
    if (act === 'pick') confirmEntry(Number(t.getAttribute('data-i')))
    else if (act === 'enter') chooseEntry(Number(t.getAttribute('data-i')))
    else if (act === 'up') goUp()
    else if (act === 'ref' || act === 'refdir') insertRef(t.getAttribute('data-path') || '', true)
    else if (act === 'jump') jumpTo(t.getAttribute('data-path') || '')
  }
  const on = el.querySelector('.mi.on')
  if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest' })
}

// 根级：左侧 Tab 切换「文件系统 / 智能体 / 共享 task」，右侧显示当前列表
function renderRootMention() {
  const tab = mention.tab || 'files'
  const counts = mention.counts || { files: 0, agents: 0, shared: 0 }
  const tabs = [
    { key: 'files', label: '文件系统', icon: 'folder-tree' },
    { key: 'agents', label: '智能体', icon: 'bot' },
    { key: 'shared', label: '共享 task', icon: 'globe' }
  ]
  const rail = tabs.map((t) => `<button class="mtab ${tab === t.key ? 'on' : ''}" data-mtab="${t.key}">
      <span>${ic(t.icon, 12)} ${t.label}</span><span class="n">${counts[t.key] || 0}</span></button>`).join('')
  let body = ''
  if (tab === 'agents') {
    const workRows = []
    const codeRows = []
    mention.items.forEach((e, i) => {
      if (!e || !e.task || e.shared) return
      ;(e.type === 'code' ? codeRows : workRows).push(mentionRow(e, i))
    })
    const groups = []
    if (workRows.length) groups.push(`<div class="mgroup">work</div>${workRows.join('')}`)
    if (codeRows.length) groups.push(`<div class="mgroup">code</div>${codeRows.join('')}`)
    body = groups.length ? groups.join('') : '<div class="mempty">无匹配任务</div>'
  } else if (tab === 'shared') {
    body = mention.items.length
      ? mention.items.map((e, i) => mentionRow(e, i)).join('')
      : '<div class="mempty">暂无可用共享 task</div>'
  } else {
    const rows = mention.items.map((e, i) => mentionRow(e, i)).join('')
    body = (rows || '<div class="mempty">无匹配文件</div>') +
      (mention.truncated ? `<div class="mempty">已显示前 ${MENTION_MAX} 项，继续输入缩小范围</div>` : '')
  }
  return `<div class="mcols mtabbed">
    <div class="mtabrail${mention.focus === 'tabs' ? ' focus' : ''}">${rail}</div>
    <div class="mcol${mention.focus === 'list' ? ' focus' : ''}"><div class="mcollist">${body}</div></div>
  </div>`
}

// 切换 @ 面板的根级 Tab
function setMentionTab(key, keepFocus = false) {
  if (!['files', 'agents', 'shared'].includes(key)) return
  mention.tab = key
  mention.tabPinned = true
  mention.focus = keepFocus ? 'tabs' : 'list'
  mention.items = (mention.candidates && mention.candidates[key]) || []
  mention.idx = 0
  mention.currentKey = ''
  renderMention()
}

function moveMentionTab(dir) {
  const keys = ['files', 'agents', 'shared']
  const cur = keys.indexOf(mention.tab)
  setMentionTab(keys[(cur + dir + keys.length) % keys.length], true)
}

// 子目录：面包屑 + 返回上级 + 文件列表（单列）
function renderDirMention() {
  const crumbs = mention.dir ? mention.dir.split('/') : []
  let bc = `<div class="mbc"><a class="mcrumb" data-act="jump" data-path="">根目录</a>`
  crumbs.forEach((c, i) => {
    const p = crumbs.slice(0, i + 1).join('/')
    bc += `<span class="msep">/</span><a class="mcrumb" data-act="jump" data-path="${esc(p)}">${esc(c)}</a>`
  })
  if (mention.dir) {
    bc += `<span class="sp"></span><a class="mrefdir" data-act="refdir" data-path="${esc(mention.dir)}">引用此目录</a>`
  }
  bc += '</div>'
  const rows = mention.items.map((e, i) => mentionRow(e, i)).join('')
  const hint = mention.truncated ? `<div class="mempty">已显示前 ${MENTION_MAX} 项，继续输入缩小范围</div>` : ''
  return bc + rows + hint
}

function hideMention() {
  mention.open = false
  mention.tabPinned = false
  mention.items = []
  mention.idx = 0
  mention.currentKey = ''
  const el = document.getElementById('chatMention')
  if (el) el.style.display = 'none'
}

// 用 insert 替换输入框里的 @查询 片段，返回新光标位置
function replaceMention(insert) {
  const el = $('#chatInput')
  const val = el.value
  el.value = val.slice(0, mention.start) + insert + val.slice(mention.end)
  const caret = mention.start + insert.length
  el.setSelectionRange(caret, caret)
  autosize()
  return caret
}

// Tab/→：选择（文件夹进入、文件即引用、任务即引用）
function chooseEntry(i) {
  const e = mention.items[i]
  if (!e) return
  if (e.up) { goUp(); return }
  if (e.task) { insertTask(e.insert); return }
  if (e.dir) { mention.currentKey = ''; replaceMention('@' + e.path + '/'); updateMention(); return }
  insertRef(e.path, false)
}

// Enter：确认引用当前项（文件用路径，文件夹带结尾 /）
function confirmEntry(i) {
  const e = mention.items[i]
  if (!e) return
  if (e.up) { goUp(); return }
  if (e.task) { insertTask(e.insert); return }
  insertRef(e.path, e.dir)
}

// 引用其他任务：插入 @[任务名] 标记，发送时由主进程注入该任务只读上下文
function insertTask(token) {
  if (!token) return
  replaceMention(token + ' ')
  hideMention()
  $('#chatInput').focus()
}

// 引用目标（文件或文件夹）并收起选择器
function insertRef(path, folder) {
  if (!path) return
  replaceMention('@' + path + (folder ? '/' : '') + ' ')
  hideMention()
  $('#chatInput').focus()
}

function jumpTo(path) {
  mention.currentKey = ''
  replaceMention(path ? '@' + path + '/' : '@')
  updateMention()
}

function goUp() {
  if (!mention.dir) return
  const parts = mention.dir.split('/')
  parts.pop()
  jumpTo(parts.join('/'))
}

function mentionKey(e) {
  if (!mention.open) return false
  const n = Math.max(1, mention.items.length)
  if (e.key === 'Escape') { e.preventDefault(); hideMention(); return true }
  // 焦点在左侧 Tab 栏时，上下切换 tab（必须先于列表选择处理）
  if (mention.mode === 'root' && mention.focus === 'tabs') {
    if (e.key === 'ArrowUp') { e.preventDefault(); moveMentionTab(-1); return true }
    if (e.key === 'ArrowDown') { e.preventDefault(); moveMentionTab(1); return true }
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault(); mention.idx = (mention.idx + 1) % n; syncKey(); renderMention(); return true
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault(); mention.idx = (mention.idx - 1 + n) % n; syncKey(); renderMention(); return true
  }
  if (e.key === 'Tab' && e.shiftKey) {
    e.preventDefault(); mention.idx = (mention.idx - 1 + n) % n; syncKey(); renderMention(); return true
  }
  if (mention.mode === 'root') {
    // 左右在「Tab 栏」和「内容列表」之间移动焦点；上下在焦点内选择 tab 或条目
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      if (mention.focus !== 'tabs') { mention.focus = 'tabs'; renderMention() }
      return true
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      if (mention.focus === 'tabs') {
        mention.focus = 'list'; mention.idx = 0; mention.currentKey = ''; renderMention()
      } else if (mention.tab === 'files') {
        // 文件系统：右键继续打开选中的文件夹
        const it = mention.items[mention.idx]
        if (it && it.dir) chooseEntry(mention.idx)
      }
      return true
    }
    if (mention.focus === 'tabs') {
      if (e.key === 'ArrowUp') { e.preventDefault(); moveMentionTab(-1); return true }
      if (e.key === 'ArrowDown') { e.preventDefault(); moveMentionTab(1); return true }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); mention.focus = 'list'; mention.idx = 0; mention.currentKey = ''; renderMention(); return true }
    }
    if (e.key === 'Tab') { e.preventDefault(); chooseEntry(mention.idx); return true }
  } else {
    if (e.key === 'ArrowRight' || e.key === 'Tab') { e.preventDefault(); chooseEntry(mention.idx); return true }
    if (e.key === 'ArrowLeft') { e.preventDefault(); goUp(); return true }
  }
  if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); confirmEntry(mention.idx); return true }
  return false
}

function syncKey() {
  const e = mention.items[mention.idx]
  mention.currentKey = e ? (e.task ? 'task:' + e.id : e.path) : ''
}
