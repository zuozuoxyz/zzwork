// 笔记视图：左侧笔记列表（搜索/新建/重命名/删除），右侧所见即所得编辑器（自动保存为 .md）。
// 笔记库本身是一个隐藏内部任务（复用三面板与对话）；本模块只管笔记文件与编辑体验。
import { notes, store, fsapi, dialog } from '../lib/api.js'
import { state, emit, on, activeTask } from '../lib/state.js'
import { $, esc, ic, basename, fmtTime, debounce, refreshIcons } from '../lib/ui.js'
import { toast } from '../components/toast.js'
import { showContextMenu } from '../components/contextMenu.js'
import { promptText, openModal } from '../components/modal.js'
import { renderMarkdown } from '../components/markdown.js'
import { showPane } from '../workbench/tabs.js'
import { openFile } from '../workbench/editor.js'

let saveDebounce = null
let lastSaved = ''             // 最近一次落盘/载入的 Markdown 正文，避免无谓重写
let savedTimer = null

// 各类笔记在列表中的图标
function noteIcon(kind, ext) {
  if (kind === 'image') return 'image'
  if (kind === 'pdf') return 'file-type'
  if (kind === 'office') {
    if (ext === 'xlsx' || ext === 'ods') return 'file-spreadsheet'
    if (ext === 'pptx' || ext === 'odp') return 'presentation'
    return 'file-text'
  }
  if (kind === 'legacy') return 'file-warning'
  if (kind === 'markdown') return 'file-text'
  return 'file-code'
}

function noteNameFromPath(p) {
  const b = basename(String(p || ''))
  const i = b.lastIndexOf('.')
  return i > 0 ? b.slice(0, i) : b
}

const EDITABLE_KINDS = new Set(['markdown', 'text'])

const editorEl = () => $('#noteEditor')

export function initNotesView() {
  saveDebounce = debounce(() => { saveCurrent().catch((e) => toast('保存失败：' + e.message, 'err')) }, 500)

  const editor = editorEl()
  if (editor) {
    editor.addEventListener('input', () => { markDirty(); saveDebounce() })
    // 粘贴时保留纯文本，避免外部富文本样式污染笔记
    editor.addEventListener('paste', (e) => {
      const text = e.clipboardData && e.clipboardData.getData('text/plain')
      if (text == null) return
      e.preventDefault()
      document.execCommand('insertText', false, text)
    })
  }

  const tools = $('#noteTools')
  if (tools) tools.addEventListener('mousedown', (e) => e.preventDefault()) // 点工具条不丢选区
  if (tools) tools.addEventListener('click', (e) => {
    const btn = e.target.closest('.ntb[data-cmd]')
    if (!btn) return
    runCommand(btn.getAttribute('data-cmd')).catch(() => {})
  })

  const newBtn = $('#notesNewBtn')
  if (newBtn) newBtn.addEventListener('click', () => createNew().catch((e) => toast(e.message, 'err')))
  const newBookBtn = $('#notesNewBookBtn')
  if (newBookBtn) newBookBtn.addEventListener('click', () => createNewNotebook().catch((e) => toast(e.message, 'err')))
  const importBtn = $('#notesImportBtn')
  if (importBtn) importBtn.addEventListener('click', () => importFromDisk(importBtn).catch((e) => toast(e.message, 'err')))
  const bookBtn = $('#noteBookBtn')
  if (bookBtn) bookBtn.addEventListener('click', () => changeNoteNotebook(bookBtn).catch((e) => toast(e.message, 'err')))
  const expandBtn = $('#notesExpandAllBtn')
  if (expandBtn) expandBtn.addEventListener('click', () => expandAllBooks().catch(() => {}))
  const collapseBtn = $('#notesCollapseAllBtn')
  if (collapseBtn) collapseBtn.addEventListener('click', () => collapseAllBooks().catch(() => {}))
  const refreshBtn = $('#notesRefreshBtn')
  if (refreshBtn) refreshBtn.addEventListener('click', () => renderNotesPanel().catch(() => {}))

  const search = $('#notesSearch')
  if (search) {
    const run = debounce(() => renderNotesPanel(search.value).catch(() => {}), 180)
    search.addEventListener('input', run)
    search.addEventListener('keydown', (e) => { if (e.key === 'Escape') { search.value = ''; renderNotesPanel('') } })
  }

  // 笔记标签：点击切换、关闭按钮
  on('note-activate', (path) => { activateNote(path).catch((e) => toast(e.message, 'err')) })
  on('note-close', (path) => { closeNote(path).catch((e) => toast(e.message, 'err')) })
  // 任务信息里确认/撤销隐藏会话改动后，刷新左侧列表
  on('ainotes-changed', debounce(() => { renderNotesPanel().catch(() => {}) }, 150))

  refreshIcons()
  initTrashSplit()
  renderNotesPanel().catch(() => {})
  // 载入回收站的展开态与高度，随后重绘底部区
  ;(async () => {
    try {
      const oh = await store('settings.get', { key: 'notes:trashH' })
      const v = Number(oh)
      if (oh != null && oh !== '' && Number.isFinite(v)) trashH = Math.max(120, v)
      const oo = await store('settings.get', { key: 'notes:trashOpen' })
      if (oo === '1') trashOpen = true
    } catch {}
    renderTrash()
    if (trashOpen) renderNotesPanel().catch(() => {})
  })()
}

// 左侧列表：无搜索时渲染「笔记本（目录）/笔记（文件）」树；有搜索时渲染扁平结果
const collapsed = new Set()   // 折叠的笔记本相对路径（默认全部展开）

// 回收站：独立底部区，可与上方笔记列表拖动调整高度
let trashOpen = false
let trashH = 200
let noteTrash = []

export async function renderNotesPanel(q) {
  const host = $('#notesList')
  if (!host) return
  const query = q == null ? (($('#notesSearch') && $('#notesSearch').value) || '') : q
  await loadTrash()
  if (query) { await renderSearchResults(host, query); renderTrash(); return }
  let tree = null
  try { tree = await notes('tree') } catch (e) { host.innerHTML = `<div class="err">加载失败：${esc(e.message)}</div>`; renderTrash(); return }
  const treeHtml = renderTreeNodes(tree, 0)
  host.innerHTML = treeHtml || `<div class="hint">还没有笔记，点右上角新建</div>`
  refreshIcons()
  bindRows(host)
  renderTrash()
}

async function loadTrash() {
  try { noteTrash = (await notes('trash')) || [] } catch { noteTrash = [] }
}

// 回收站独立底部区：head 常驻；展开后为可滚动列表，上方显示可拖动分隔条调整高度
function renderTrash() {
  const el = $('#notesTrash')
  if (!el) return
  const n = noteTrash.length
  const chevron = trashOpen ? 'chevron-down' : 'chevron-right'
  let html = `<div class="ntrash-head" data-ntrash="1">
    ${ic(chevron, 12)}${ic('trash-2', 13)}<span class="nm">回收站</span><span class="ds">${n}</span>
    ${n ? `<button class="ib ntrash-empty" data-ntrash-act="empty" title="清空回收站">${ic('trash-2', 12)}</button>` : ''}</div>`
  if (trashOpen) {
    const items = n
      ? noteTrash.map((t) => {
        const when = t.at ? fmtTime(new Date(t.at).toISOString()) : ''
        const icon = t.isDir ? 'folder' : noteIcon(t.kind, t.ext)
        return `<div class="ntrash-item" data-tid="${esc(t.id)}" title="${esc(t.from || '')}">
          ${ic(icon, 13)}<span class="nm">${esc(t.name)}</span><span class="when">${esc(when)}</span>
          <span class="ntrash-acts">
            <button class="ib" data-ntrash-act="restore" title="恢复">${ic('rotate-ccw', 12)}</button>
            <button class="ib danger" data-ntrash-act="purge" title="彻底删除">${ic('x', 12)}</button>
          </span></div>`
      }).join('')
      : `<div class="hint" style="padding:8px 12px">回收站为空</div>`
    html += `<div class="ntrash-body" id="notesTrashBody">${items}</div>`
  }
  el.innerHTML = html
  refreshIcons()
  bindTrash(el)
  applyTrashHeight()
}

function applyTrashHeight() {
  const el = $('#notesTrash')
  const sp = $('#notesTrashSplit')
  if (!el || !sp) return
  el.classList.toggle('open', trashOpen)
  if (trashOpen) { el.style.height = Math.round(trashH) + 'px'; sp.hidden = false }
  else { el.style.height = ''; sp.hidden = true }
}

function persistTrashState() {
  try { store('settings.set', { key: 'notes:trashOpen', value: trashOpen ? '1' : '0' }).catch(() => {}) } catch {}
  try { store('settings.set', { key: 'notes:trashH', value: String(Math.round(trashH)) }).catch(() => {}) } catch {}
}

// 分隔条拖动调整回收站高度（回收站贴底，向上拖动变高）
function initTrashSplit() {
  const sp = $('#notesTrashSplit')
  const el = $('#notesTrash')
  if (!sp || !el) return
  sp.addEventListener('pointerdown', (e) => {
    if (sp.hidden) return
    e.preventDefault()
    const panel = $('#panel-notes')
    const startY = e.clientY
    const startH = el.offsetHeight || trashH
    sp.classList.add('dragging')
    const move = (ev) => {
      const maxH = (panel ? panel.clientHeight : 600) - 120
      let h = startH + (startY - ev.clientY)
      h = Math.max(120, Math.min(maxH, h))
      trashH = h
      el.style.height = h + 'px'
    }
    const up = () => {
      sp.classList.remove('dragging')
      document.removeEventListener('pointermove', move)
      document.removeEventListener('pointerup', up)
      persistTrashState()
    }
    document.addEventListener('pointermove', move)
    document.addEventListener('pointerup', up)
  })
}

function bindTrash(el) {
  const head = el.querySelector('[data-ntrash]')
  if (head) head.addEventListener('click', (e) => {
    if (e.target.closest('[data-ntrash-act="empty"]')) { e.stopPropagation(); emptyNoteTrash().catch((err) => toast(err.message, 'err')); return }
    trashOpen = !trashOpen
    persistTrashState()
    renderTrash()
  })
  el.querySelectorAll('.ntrash-item').forEach((row) => {
    const t = noteTrash.find((x) => x.id === row.getAttribute('data-tid'))
    if (!t) return
    row.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ntrash-act]')
      if (!btn) return
      e.stopPropagation()
      const act = btn.getAttribute('data-ntrash-act')
      if (act === 'restore') restoreTrashEntry(t)
      else if (act === 'purge') purgeTrashEntry(t)
    })
  })
}

async function restoreTrashEntry(t) {
  let r
  try { r = await notes('restoreTrash', { id: t.id }) } catch (e) { toast('恢复失败：' + e.message, 'err'); return }
  toast('已恢复「' + ((r && r.name) || t.name) + '」')
  await renderNotesPanel()
}

async function purgeTrashEntry(t) {
  const what = t.isDir ? '笔记本' : '笔记'
  const ok = await dialog('confirm', { message: `彻底删除${what}「${t.name}」？`, detail: '将从回收站永久删除，无法恢复。' })
  if (!ok) return
  try { await notes('purgeTrash', { id: t.id }) } catch (e) { toast(e.message, 'err'); return }
  await renderNotesPanel()
}

async function emptyNoteTrash() {
  const n = noteTrash.length
  if (!n) return
  const ok = await dialog('confirm', { message: `清空回收站（${n} 项）？`, detail: '将永久删除回收站中的全部笔记与笔记本，无法恢复。' })
  if (!ok) return
  try { await notes('emptyTrash') } catch (e) { toast(e.message, 'err'); return }
  toast('回收站已清空')
  await renderNotesPanel()
}

// 搜索：调用 llmwiki 检索（wikiQuery），按相关度显示命中的笔记文件与相关片段
async function renderSearchResults(host, query) {
  let res = { results: [] }
  try { res = await notes('wikiQuery', { q: query, limit: 60 }) } catch (e) { host.innerHTML = `<div class="err">检索失败：${esc(e.message)}</div>`; return }
  const results = res.results || []
  if (!results.length) { host.innerHTML = `<div class="hint">没有匹配的笔记</div>`; return }
  host.innerHTML = results.map((n) => {
    const active = (n.path === state.notePath || n.path === state.activeFile) ? ' on' : ''
    const folder = n.folder ? `<span class="folder">${esc(n.folder)}</span>` : ''
    const exc = esc(String(n.excerpt || '').replace(/\s+/g, ' ').trim().slice(0, 160))
    return `<div class="searchres${active}" data-path="${esc(n.path)}" data-kind="${esc(n.kind || '')}" title="${esc(n.excerpt || n.name)}">
      <div class="sr-top">${ic(noteIcon(n.kind, n.ext), 13)}<span class="nm">${esc(n.name)}</span>${folder}</div>
      ${exc ? `<div class="sr-exc">${exc}</div>` : ''}
    </div>`
  }).join('')
  refreshIcons()
  host.querySelectorAll('.searchres').forEach(bindNoteRow)
}

function noteRowHtml(n, depth, label, parentRel) {
  const active = (n.path === state.notePath || n.path === state.activeFile) ? ' on' : ''
  const when = fmtTime(new Date(n.mtime).toISOString())
  return `<div class="noterow${active}" draggable="true" data-path="${esc(n.path)}" data-kind="${esc(n.kind || '')}" data-parent-rel="${esc(parentRel || '')}" data-key="${esc(basename(n.path))}" style="padding-left:${8 + depth * 14}px" title="${esc(n.snippet || n.name)}">
    ${ic(noteIcon(n.kind, n.ext), 13)}<span class="nm">${esc(label || n.name)}</span><span class="when">${esc(when)}</span></div>`
}

// 递归渲染：先子笔记本（目录），再笔记（文件）
function renderTreeNodes(node, depth) {
  const parts = []
  for (const d of node.dirs) {
    const isCollapsed = collapsed.has(d.rel)
    const chevron = isCollapsed ? 'chevron-right' : 'chevron-down'
    const folder = isCollapsed ? 'folder' : 'folder-open'
    parts.push(`<div class="bookrow${isCollapsed ? ' closed' : ''}" draggable="true" data-rel="${esc(d.rel)}" data-path="${esc(d.path)}" data-parent-rel="${esc(node.rel || '')}" data-key="${esc(d.name)}" style="padding-left:${8 + depth * 14}px" title="${esc(d.rel)}">
      <i data-lucide="${chevron}" class="chev" style="width:13px;height:13px"></i>${ic(folder, 13)}<span class="nm">${esc(d.name)}</span></div>`)
    if (!isCollapsed) parts.push(renderTreeNodes(d, depth + 1))
  }
  for (const n of node.notes) parts.push(noteRowHtml(n, depth, '', node.rel || ''))
  return parts.join('')
}

// 打开一条笔记：markdown 进笔记 pane（所见即所得）；其他格式进文件 tab（text 可编辑，其余只读预览）
export async function openRow(path, kind) {
  if (!path) return
  if (kind === 'markdown' || (!kind && /\.(md|markdown)$/i.test(path))) return openNote(path)
  await saveCurrent().catch(() => {})   // 切换前先落盘正在编辑的 markdown
  return openFile(path, undefined, { readOnly: !EDITABLE_KINDS.has(kind) })
}

function bindNoteRow(el) {
  const p = el.getAttribute('data-path')
  const kind = el.getAttribute('data-kind') || ''
  // 单击：像文件一样在 tab 中打开（markdown 富文本 / 其它格式对应预览）
  el.addEventListener('click', () => {
    openRow(p, kind).catch((e) => toast(e.message, 'err'))
  })
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    showContextMenu(e.clientX, e.clientY, [
      { label: '在编辑区打开', action: () => openRow(p, kind).catch((err) => toast(err.message, 'err')) },
      { sep: true },
      { label: '重命名', action: () => renameNote(p).catch((err) => toast(err.message, 'err')) },
      { label: '移动到…', action: () => moveNoteTo(p).catch((err) => toast(err.message, 'err')) },
      { label: '在文件夹中显示', action: () => { fsapi('reveal', { path: p }).catch(() => {}) } },
      { sep: true },
      { label: '删除', danger: true, action: () => deleteNote(p).catch((err) => toast(err.message, 'err')) }
    ])
  })
}

function bindRows(host) {
  host.querySelectorAll('.bookrow').forEach((el) => {
    const rel = el.getAttribute('data-rel')
    const path = el.getAttribute('data-path')
    el.addEventListener('click', () => {
      if (collapsed.has(rel)) collapsed.delete(rel); else collapsed.add(rel)
      renderNotesPanel().catch(() => {})
    })
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      showContextMenu(e.clientX, e.clientY, [
        { label: '在此新建笔记', action: () => createNew(path).catch((err) => toast(err.message, 'err')) },
        { label: '新建子笔记本', action: () => createNewNotebook(path).catch((err) => toast(err.message, 'err')) },
        { sep: true },
        { label: '重命名', action: () => renameNotebook(path).catch((err) => toast(err.message, 'err')) },
        { label: '在文件夹中显示', action: () => { fsapi('reveal', { path }).catch(() => {}) } },
        { sep: true },
        { label: '删除笔记本', danger: true, action: () => deleteNotebook(path).catch((err) => toast(err.message, 'err')) }
      ])
    })
    bindDrag(el, 'dir')
  })
  host.querySelectorAll('.noterow').forEach((el) => { bindNoteRow(el); bindDrag(el, 'note') })
}

// ---------- 拖动排序（同一笔记本内的笔记/笔记本之间） ----------
let dragState = null   // { kind, parentRel, key }

function clearDropMark() {
  document.querySelectorAll('.drop-before,.drop-after').forEach((n) => n.classList.remove('drop-before', 'drop-after'))
}

function bindDrag(el, kind) {
  const parentRel = el.getAttribute('data-parent-rel') || ''
  const key = el.getAttribute('data-key') || ''
  el.addEventListener('dragstart', (e) => {
    dragState = { kind, parentRel, key }
    el.classList.add('dragging')
    try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', key) } catch {}
  })
  el.addEventListener('dragend', () => {
    dragState = null
    el.classList.remove('dragging')
    clearDropMark()
  })
  el.addEventListener('dragover', (e) => {
    if (!dragState || dragState.kind !== kind || dragState.parentRel !== parentRel || dragState.key === key) return
    e.preventDefault()
    try { e.dataTransfer.dropEffect = 'move' } catch {}
    const rect = el.getBoundingClientRect()
    const after = e.clientY > rect.top + rect.height / 2
    clearDropMark()
    el.classList.add(after ? 'drop-after' : 'drop-before')
  })
  el.addEventListener('dragleave', () => el.classList.remove('drop-before', 'drop-after'))
  el.addEventListener('drop', (e) => {
    if (!dragState || dragState.kind !== kind || dragState.parentRel !== parentRel || dragState.key === key) return
    e.preventDefault()
    const rect = el.getBoundingClientRect()
    const after = e.clientY > rect.top + rect.height / 2
    const fromKey = dragState.key
    clearDropMark()
    applyReorder(kind, parentRel, fromKey, key, after).catch((err) => toast(err.message, 'err'))
  })
}

async function applyReorder(kind, parentRel, fromKey, toKey, after) {
  const sel = kind === 'dir' ? '.bookrow' : '.noterow'
  const rows = [...document.querySelectorAll(`${sel}[data-parent-rel="${cssEsc(parentRel)}"]`)]
  const keys = rows.map((r) => r.getAttribute('data-key'))
  const from = keys.indexOf(fromKey)
  if (from < 0) return
  keys.splice(from, 1)
  const to = keys.indexOf(toKey)
  if (to < 0) return
  keys.splice(after ? to + 1 : to, 0, fromKey)
  await notes('reorder', { parentRel, kind, tokens: keys })
  await renderNotesPanel()
}

// 一键展开 / 收起全部笔记本
async function expandAllBooks() { collapsed.clear(); await renderNotesPanel() }
async function collapseAllBooks() {
  let tree = null
  try { tree = await notes('tree') } catch { return }
  const walk = (node) => { for (const d of node.dirs) { collapsed.add(d.rel); walk(d) } }
  walk(tree)
  await renderNotesPanel()
}

// 打开笔记（像文件一样作为 tab）：markdown 载入富文本编辑区；其它格式走文件预览
export async function openNote(path) {
  if (!path) return
  if (!state.noteTabs.some((t) => t.path === path)) {
    state.noteTabs.push({ path, name: noteNameFromPath(path), dirty: false })
  }
  if (state.notePath === path) { showPane('note'); persistNoteTabs(); emit('tabs-changed'); return }
  if (state.notePath) await saveCurrent() // 切走前先落盘当前笔记
  await loadNoteIntoEditor(path)
  showPane('note')
  persistNoteTabs()
  emit('tabs-changed')
  renderNotesPanel().catch(() => {})
}

// 点击其它笔记 tab：先保存当前，再载入目标
export async function activateNote(path) {
  if (!path) return
  if (!state.noteTabs.some((t) => t.path === path)) { await openNote(path); return }
  if (state.notePath === path) { showPane('note'); emit('tabs-changed'); return }
  await saveCurrent()
  await loadNoteIntoEditor(path)
  showPane('note')
  persistNoteTabs()
  emit('tabs-changed')
}

// 关闭笔记 tab：关闭前自动保存；若关闭的是当前，切到相邻笔记或退回任务信息
export async function closeNote(path) {
  const idx = state.noteTabs.findIndex((t) => t.path === path)
  if (idx < 0) return
  const wasActive = state.notePath === path
  if (wasActive) await saveCurrent()
  state.noteTabs.splice(idx, 1)
  if (wasActive) {
    state.notePath = null; state.noteName = ''; lastSaved = ''
    const next = state.noteTabs[idx] || state.noteTabs[idx - 1] || null
    if (next) { await loadNoteIntoEditor(next.path); showPane('note') }
    else {
      const editor = editorEl(); if (editor) editor.innerHTML = ''
      const title = $('#noteTitle'); if (title) title.textContent = '笔记'
      updateNoteBookButton()
      showPane('ai')
    }
  }
  persistNoteTabs()
  emit('tabs-changed')
}

async function loadNoteIntoEditor(path) {
  let content = ''
  try { content = await notes('read', { path }) } catch (e) { toast('读取失败：' + e.message, 'err'); return }
  state.notePath = path
  state.noteName = noteNameFromPath(path)
  lastSaved = String(content || '')
  const editor = editorEl()
  if (editor) editor.innerHTML = lastSaved ? renderMarkdown(lastSaved) : ''
  const title = $('#noteTitle'); if (title) title.textContent = state.noteName || '笔记'
  updateNoteBookButton()
  markSaved(true)
}

// 进入笔记库时恢复上次打开的多个笔记 tab
export async function restoreNoteTabs(tabState) {
  const s = (tabState && typeof tabState === 'object') ? tabState : {}
  const paths = Array.isArray(s.paths) ? s.paths.filter(Boolean) : []
  state.noteTabs = paths.map((p) => ({ path: p, name: noteNameFromPath(p), dirty: false }))
  state.notePath = null; state.noteName = ''; lastSaved = ''
  const target = (s.active && paths.includes(s.active)) ? s.active : (paths[paths.length - 1] || '')
  if (target) { await openNote(target); return }
  const editor = editorEl(); if (editor) editor.innerHTML = ''
  const title = $('#noteTitle'); if (title) title.textContent = '笔记'
  updateNoteBookButton()
  // 未选择任何笔记时，编辑区显示 AI 对话而不是空白的新建笔记页
  showPane('ai')
}

function persistNoteTabs() {
  try {
    store('settings.set', {
      key: 'notes:tabs',
      value: JSON.stringify({ paths: state.noteTabs.map((t) => t.path), active: state.notePath || '' })
    }).catch(() => {})
  } catch {}
}

function setNoteDirty(path, dirty) {
  if (!path) return
  const t = state.noteTabs.find((t) => t.path === path)
  if (!t || t.dirty === dirty) return
  t.dirty = dirty
  emit('tabs-changed')
}

// 笔记本/笔记改名或移动后，同步打开的 tab 路径
function syncNoteTabPath(oldPath, newPath) {
  if (!oldPath || !newPath || oldPath === newPath) return
  const t = state.noteTabs.find((t) => t.path === oldPath)
  if (t) { t.path = newPath; t.name = noteNameFromPath(newPath) }
  persistNoteTabs()
}
function syncNoteTabPrefix(fromPrefix, toPrefix) {
  if (!fromPrefix) return
  for (const t of state.noteTabs) {
    if (t.path === fromPrefix || t.path.startsWith(fromPrefix + '/')) {
      t.path = toPrefix + t.path.slice(fromPrefix.length)
      t.name = noteNameFromPath(t.path)
    }
  }
  persistNoteTabs()
}
function dropNoteTabs(pred) {
  const before = state.noteTabs.length
  state.noteTabs = state.noteTabs.filter((t) => !pred(t.path))
  if (state.noteTabs.length !== before) persistNoteTabs()
}

async function saveCurrent() {
  if (!state.notePath) return
  const editor = editorEl(); if (!editor) return
  const content = editorToMarkdown(editor)
  if (content === lastSaved) { markSaved(true); return }
  await notes('write', { path: state.notePath, content })
  lastSaved = content
  markSaved(true)
  renderNotesPanel().catch(() => {})
}

function markDirty() {
  setNoteDirty(state.notePath, true)
  const el = $('#noteSaved')
  if (!el) return
  el.textContent = '编辑中…'
  el.classList.add('dirty')
}

function markSaved(quiet) {
  setNoteDirty(state.notePath, false)
  const el = $('#noteSaved')
  if (!el) return
  el.classList.remove('dirty')
  el.textContent = '已保存'
  if (quiet) return
  if (savedTimer) clearTimeout(savedTimer)
  savedTimer = setTimeout(() => { const x = $('#noteSaved'); if (x) x.textContent = '已保存' }, 1200)
}

// ---------- 富文本工具栏 ----------

function currentBlockTag() {
  const sel = window.getSelection()
  if (!sel || !sel.rangeCount) return ''
  let n = sel.getRangeAt(0).startContainer
  if (n.nodeType !== 1) n = n.parentElement
  const b = n && n.closest('h1,h2,h3,blockquote,pre,p')
  return b ? b.tagName.toLowerCase() : ''
}

function toggleBlock(tag) {
  const cur = currentBlockTag()
  document.execCommand('formatBlock', false, cur === tag ? 'P' : tag.toUpperCase())
}

async function runCommand(cmd) {
  const editor = editorEl(); if (!editor) return
  editor.focus()
  switch (cmd) {
    case 'bold': document.execCommand('bold'); break
    case 'italic': document.execCommand('italic'); break
    case 'strike': document.execCommand('strikeThrough'); break
    case 'h1': toggleBlock('h1'); break
    case 'h2': toggleBlock('h2'); break
    case 'ul': document.execCommand('insertUnorderedList'); break
    case 'ol': document.execCommand('insertOrderedList'); break
    case 'quote': toggleBlock('blockquote'); break
    case 'code': toggleBlock('pre'); break
    case 'link': {
      const sel = window.getSelection()
      const has = sel && !sel.isCollapsed
      if (!has) { toast('先选中要加链接的文字', 'err'); return }
      const url = await promptText('插入链接', '链接地址', 'https://')
      if (!url) return
      document.execCommand('createLink', false, url)
      break
    }
    default: return
  }
  markDirty()
  saveDebounce()
}

// ---------- HTML → Markdown（保存时）----------

function inlineMd(node) {
  let out = ''
  node.childNodes.forEach((c) => { out += nodeToMd(c, true) })
  return out
}

function nodeToMd(n, inline) {
  if (n.nodeType === 3) return String(n.nodeValue || '').split(String.fromCharCode(160)).join(' ')
  if (n.nodeType !== 1) return ''
  const tag = n.tagName.toLowerCase()
  const inner = () => [...n.childNodes].map((c) => nodeToMd(c, true)).join('')
  const block = (s) => '\n\n' + s + '\n\n'
  switch (tag) {
    case 'br': return '\n'
    case 'strong': case 'b': { const t = inner(); return t.trim() ? `**${t}**` : t }
    case 'em': case 'i': { const t = inner(); return t.trim() ? `*${t}*` : t }
    case 'del': case 's': case 'strike': { const t = inner(); return t.trim() ? `~~${t}~~` : t }
    case 'code': return '`' + String(n.textContent || '') + '`'
    case 'pre': {
      const codeEl = n.querySelector('code')
      const m = codeEl && String(codeEl.className || '').match(/language-([\w+#.-]+)/)
      const text = String((codeEl || n).textContent || '').replace(/\n+$/, '')
      return block('```' + (m ? m[1] : '') + '\n' + text + '\n```')
    }
    case 'a': {
      const href = n.getAttribute('href') || ''
      const t = inner() || href
      return href ? `[${t}](${href})` : t
    }
    case 'img': {
      const src = n.getAttribute('src') || ''
      return src ? `![${n.getAttribute('alt') || ''}](${src})` : ''
    }
    case 'hr': return block('---')
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      const lv = Number(tag[1])
      return block('#'.repeat(lv) + ' ' + inner().trim())
    }
    case 'blockquote': return block(inlineMd(n).trim().split('\n').map((l) => '> ' + l).join('\n'))
    case 'ul': case 'ol': {
      const items = [...n.children].filter((c) => c.tagName && c.tagName.toLowerCase() === 'li')
      const lines = items.map((li, i) => {
        const prefix = tag === 'ol' ? (i + 1) + '. ' : '- '
        const content = [...li.childNodes]
          .filter((c) => !(c.nodeType === 1 && ['ul', 'ol'].includes(c.tagName.toLowerCase())))
          .map((c) => nodeToMd(c, true)).join('').trim()
        return prefix + content
      })
      return block(lines.join('\n'))
    }
    case 'p': case 'div': return block(inlineMd(n).trim())
    default: return inner()
  }
}

function editorToMarkdown(root) {
  let md = [...root.childNodes].map((n) => nodeToMd(n, false)).join('')
  return md
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// ---------- 新建 / 重命名 / 删除 ----------

// 选择目标笔记本（根目录或任一笔记本）。锚点用于定位菜单；取消则 Promise 不 resolve。
function chooseNotebook(anchorEl) {
  return notes('tree').then((tree) => new Promise((resolve) => {
    const items = [{ label: '笔记库（根目录）', icon: 'notebook', action: () => resolve({ dir: null }) }]
    const walk = (node, depth) => {
      for (const d of node.dirs) {
        items.push({ label: '　'.repeat(depth) + d.name, icon: 'folder', action: () => resolve({ dir: d.path }) })
        walk(d, depth + 1)
      }
    }
    walk(tree || { dirs: [], notes: [] }, 0)
    const r = anchorEl && anchorEl.getBoundingClientRect ? anchorEl.getBoundingClientRect() : { left: 200, bottom: 200 }
    showContextMenu(Math.round(r.left), Math.round(r.bottom), items)
  }))
}

// 当前笔记所属笔记本的展示名（相对笔记库根）
function noteFolderLabel(p) {
  const t = activeTask()
  const root = t && t.path ? String(t.path) : ''
  if (!p || !root) return '根目录'
  const norm = (s) => String(s).replace(/\\/g, '/')
  const pp = norm(p)
  const rr = norm(root).replace(/\/+$/, '')
  if (pp === rr || !pp.startsWith(rr + '/')) return '根目录'
  return pp.slice(rr.length + 1).split('/').slice(0, -1).join('/') || '根目录'
}

function updateNoteBookButton() {
  const el = $('#noteBookName')
  if (el) el.textContent = state.notePath ? noteFolderLabel(state.notePath) : '根目录'
  const btn = $('#noteBookBtn')
  if (btn) btn.style.display = state.notePath ? '' : 'none'
}

async function changeNoteNotebook(anchorEl) {
  if (!state.notePath) return
  const pick = await chooseNotebook(anchorEl)
  await doMove(state.notePath, pick.dir || null)
}

// 新建弹框：在同一弹窗里同时选择归属笔记本与名称
async function promptNoteDialog(title, nameLabel, defaultName) {
  let tree = null
  try { tree = await notes('tree') } catch (e) { toast(e.message, 'err'); return null }
  const options = [{ value: '', label: '笔记库（根目录）' }]
  const walk = (node, depth) => {
    for (const d of node.dirs) {
      options.push({ value: d.path, label: '　'.repeat(depth) + d.name })
      walk(d, depth + 1)
    }
  }
  walk(tree || { dirs: [], notes: [] }, 0)
  const r = await openModal({
    title,
    fields: [
      { name: 'name', label: nameLabel, type: 'text', value: defaultName, required: true },
      { name: 'dir', label: '归属笔记本', type: 'select', options, value: '' }
    ]
  })
  if (!r) return null
  const name = String(r.name || '').trim()
  if (!name) return null
  return { name, dir: r.dir || null }
}

async function createNew(parentDir) {
  let name, dir
  if (parentDir !== undefined) {
    name = await promptText('新建笔记', '笔记名称', '新笔记')
    if (name == null) return
    dir = parentDir
  } else {
    const dlg = await promptNoteDialog('新建笔记', '笔记名称', '新笔记')
    if (!dlg) return
    name = dlg.name; dir = dlg.dir
  }
  let created
  try { created = await notes('create', { name, dir: dir || undefined }) } catch (e) { toast('新建失败：' + e.message, 'err'); return }
  await renderNotesPanel()
  await openNote(created.path)
  const editor = editorEl(); if (editor) editor.focus()
}

async function createNewNotebook(parentDir) {
  let name, parent
  if (parentDir !== undefined) {
    name = await promptText('新建笔记本', '笔记本名称', '新笔记本')
    if (name == null) return
    parent = parentDir
  } else {
    const dlg = await promptNoteDialog('新建笔记本', '笔记本名称', '新笔记本')
    if (!dlg) return
    name = dlg.name; parent = dlg.dir
  }
  try { await notes('createNotebook', { name, dir: parent || undefined }) } catch (e) { toast('新建失败：' + e.message, 'err'); return }
  await renderNotesPanel()
}

async function importFromDisk(anchorEl) {
  const pick = await chooseNotebook(anchorEl)
  const r = await notes('import', { dir: pick.dir || undefined })
  const n = (r && r.imported && r.imported.length) || 0
  if (!n) return
  toast(`已导入 ${n} 个文件到笔记库`)
  await renderNotesPanel()
}

async function renameNotebook(path) {
  const cur = basename(String(path || ''))
  const name = await promptText('重命名笔记本', '笔记本名称', cur)
  if (name == null || name === cur) return
  let r
  try { r = await notes('renameNotebook', { path, name }) } catch (e) { toast(e.message, 'err'); return }
  // 当前笔记若在本笔记本内，路径前缀会变化
  if (state.notePath && (state.notePath === path || state.notePath.startsWith(path + '/'))) {
    state.notePath = r.path + state.notePath.slice(path.length)
    try { await store('settings.set', { key: 'notes:last', value: state.notePath }) } catch {}
  }
  syncNoteTabPrefix(path, r.path)
  await renderNotesPanel()
}

async function deleteNotebook(path) {
  const ok = await dialog('confirm', { message: '将笔记本「' + basename(String(path || '')) + '」移到回收站？', detail: '笔记本内的笔记会一并移入回收站，可在左侧「回收站」中恢复。' })
  if (!ok) return
  try { await notes('deleteNotebook', { path }) } catch (e) { toast('删除失败：' + e.message, 'err'); return }
  const removedActive = state.notePath && (state.notePath === path || state.notePath.startsWith(path + '/'))
  dropNoteTabs((p) => p === path || p.startsWith(path + '/'))
  if (removedActive) {
    state.notePath = null; state.noteName = ''; lastSaved = ''
    const next = state.noteTabs[state.noteTabs.length - 1]
    if (next) { await loadNoteIntoEditor(next.path); showPane('note') }
    else {
      const editor = editorEl(); if (editor) editor.innerHTML = ''
      const title = $('#noteTitle'); if (title) title.textContent = '笔记'
      updateNoteBookButton()
      showPane('ai')
    }
    emit('tabs-changed')
  }
  await renderNotesPanel()
}

// 移动到…：列出全部笔记本（含根）供选择
async function moveNoteTo(path) {
  let tree = null
  try { tree = await notes('tree') } catch (e) { toast(e.message, 'err'); return }
  const items = [{ label: '笔记库（根目录）', action: () => doMove(path, null) }]
  const walk = (node, depth) => {
    for (const d of node.dirs) {
      items.push({ label: '　'.repeat(depth) + d.name, action: () => doMove(path, d.path) })
      walk(d, depth + 1)
    }
  }
  walk(tree, 0)
  items.push({ sep: true })
  items.push({ label: '新建笔记本并移入…', action: () => moveToNewBook(path) })
  const rect = document.querySelector(`.noterow[data-path="${cssEsc(path)}"]`)
  const r = rect ? rect.getBoundingClientRect() : { left: 200, bottom: 200 }
  showContextMenu(r.left + 12, r.bottom, items)
}

function cssEsc(s) { return String(s).replace(/["\\]/g, '\\$&') }

async function moveToNewBook(path) {
  const name = await promptText('新建笔记本并移入', '笔记本名称', '新笔记本')
  if (name == null) return
  let book
  try { book = await notes('createNotebook', { name }) } catch (e) { toast(e.message, 'err'); return }
  await doMove(path, book.path)
}

async function doMove(path, dir) {
  let r
  try { r = await notes('move', { path, dir: dir || undefined }) } catch (e) { toast('移动失败：' + e.message, 'err'); return }
  if (state.notePath === path) {
    state.notePath = r.path
    try { await store('settings.set', { key: 'notes:last', value: r.path }) } catch {}
  }
  if (r.path && r.path !== path) syncNoteTabPath(path, r.path)
  updateNoteBookButton()
  await renderNotesPanel()
}

async function renameNote(path) {
  const cur = noteNameFromPath(path)
  const name = await promptText('重命名笔记', '笔记名称', cur)
  if (name == null || name === cur) return
  let r
  try { r = await notes('rename', { path, name }) } catch (e) { toast(e.message, 'err'); return }
  if (state.notePath === path) {
    state.notePath = r.path
    state.noteName = r.name
    const title = $('#noteTitle'); if (title) title.textContent = r.name
    try { await store('settings.set', { key: 'notes:last', value: r.path }) } catch {}
    emit('tabs-changed')
  }
  syncNoteTabPath(path, r.path)
  await renderNotesPanel()
}

async function deleteNote(path) {
  const ok = await dialog('confirm', { message: '将笔记「' + noteNameFromPath(path) + '」移到回收站？', detail: '可在左侧「回收站」中恢复。' })
  if (!ok) return
  try { await notes('delete', { path }) } catch (e) { toast('删除失败：' + e.message, 'err'); return }
  const wasActive = state.notePath === path
  dropNoteTabs((p) => p === path)
  if (wasActive) {
    state.notePath = null
    state.noteName = ''
    lastSaved = ''
    const next = state.noteTabs[state.noteTabs.length - 1]
    if (next) { await loadNoteIntoEditor(next.path); showPane('note') }
    else {
      const editor = editorEl(); if (editor) editor.innerHTML = ''
      const title = $('#noteTitle'); if (title) title.textContent = '笔记'
      updateNoteBookButton()
      showPane('ai')
    }
    emit('tabs-changed')
  }
  await renderNotesPanel()
}
