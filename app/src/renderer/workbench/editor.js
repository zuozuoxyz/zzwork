// Monaco 编辑器（懒加载）+ 每个任务的文件 tab 记忆
import { fsapi, dialog, store, lspapi } from '../lib/api.js'
import { state, emit, activeTask } from '../lib/state.js'
import { $, esc, ic, basename, dirname, refreshIcons } from '../lib/ui.js'
import { toast } from '../components/toast.js'

let monaco = null
let editor = null
let ready = null
const models = new Map()   // path -> { model, saved, dirty }
const viewStates = new Map()      // path -> Monaco view state（光标、选区、滚动）
const previewScroll = new Map()   // path -> 预览滚动位置（Markdown/JSON/纯文本/HTML）

// HTML 预览是跨源 iframe：由注入的桥接脚本上报/恢复滚动位置
function onPreviewFrameMessage(e) {
  const frame = document.querySelector('#pvFrame')
  if (!frame || e.source !== frame.contentWindow) return
  const p = frame.getAttribute('data-path')
  const d = e.data
  if (!p || !d || d.__zzpv !== 1) return
  if (d.type === 'scroll') {
    previewScroll.set(p, Number(d.y) || 0)
  } else if (d.type === 'ready') {
    const y = previewScroll.get(p)
    if (!y) return
    try { frame.contentWindow.postMessage({ __zzpv: 1, type: 'restore', y }, '*') } catch {}
  }
}
try { window.addEventListener('message', onPreviewFrameMessage) } catch {}
let hostObserver = null

// 编辑器最左侧 git 行内改动装饰（VS Code 配色：新增绿 / 修改蓝 / 删除红）
let decoCollection = null
let decoTimer = 0
let decoGen = 0

function gitDecoStyle(kind) {
  if (kind === 'add') return { gutter: 'cdiff-add-gutter', line: 'cdiff-add-line', color: '#2ea043' }
  if (kind === 'mod') return { gutter: 'cdiff-mod-gutter', line: 'cdiff-mod-line', color: '#007acc' }
  return { gutter: 'cdiff-del-gutter', line: '', color: '#f14c4c' }
}

function clearGitDecorations() {
  if (decoTimer) { clearTimeout(decoTimer); decoTimer = 0 }
  if (decoCollection) { try { decoCollection.clear() } catch {} }
}

function buildGitDecorations(model, res) {
  const decos = []
  const maxLine = Math.max(1, model.getLineCount())
  const clamp = (n) => Math.min(Math.max(1, n | 0), maxLine)
  const pushRange = (kind, s, e) => {
    const st = clamp(s), en = clamp(e)
    if (en < st) return
    const o = gitDecoStyle(kind)
    decos.push({
      range: new monaco.Range(st, 1, en, 1),
      options: {
        isWholeLine: true,
        linesDecorationsClassName: o.gutter,
        className: o.line,
        overviewRuler: { color: o.color, position: monaco.editor.OverviewRulerLane.Left },
        stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges
      }
    })
  }
  if (res && res.wholeFile) { pushRange('add', 1, maxLine); return decos }
  for (const [s, e] of (res && res.added) || []) pushRange('add', s, e)
  for (const [s, e] of (res && res.modified) || []) pushRange('mod', s, e)
  for (const ln of (res && res.deleted) || []) {
    const o = gitDecoStyle('del')
    decos.push({
      range: new monaco.Range(clamp(ln), 1, clamp(ln), 1),
      options: {
        isWholeLine: false,
        linesDecorationsClassName: o.gutter,
        overviewRuler: { color: o.color, position: monaco.editor.OverviewRulerLane.Left }
      }
    })
  }
  return decos
}

async function refreshGitDecorations(path, model) {
  if (!editor || !monaco || !model) return
  const gen = ++decoGen
  const tab = state.fileTabs.find((t) => t.path === path)
  if (!tab || tab.virtual) { clearGitDecorations(); return }
  let res = null
  try {
    const t = activeTask()
    res = await fsapi('fileDiff', { taskId: (t && t.id) || state.cardActive || '', path, text: model.getValue() })
  } catch { res = null }
  // 期间已切换文件/再次刷新则丢弃这次结果
  if (gen !== decoGen || editor.getModel() !== model) return
  if (!res || !res.isGit || res.skipped) { if (decoCollection) { try { decoCollection.clear() } catch {} } return }
  if (!decoCollection) decoCollection = editor.createDecorationsCollection([])
  decoCollection.set(buildGitDecorations(model, res))
}

function scheduleGitDecorations(path, model) {
  if (decoTimer) clearTimeout(decoTimer)
  decoTimer = setTimeout(() => { decoTimer = 0; refreshGitDecorations(path, model).catch(() => {}) }, 450)
}

// 图片 / HTML / Markdown / JSON 预览：复用 pane-file，用一个覆盖层呈现
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg'])
const HTML_EXT = new Set(['html', 'htm'])
const MD_EXT = new Set(['md', 'markdown'])
const JSON_EXT = new Set(['json'])
const PDF_EXT = new Set(['pdf'])
const OFFICE_EXT = new Set(['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'])
const LEGACY_EXT = new Set(['doc', 'xls', 'ppt'])
const SOURCE_TOGGLE_KINDS = new Set(['html', 'md', 'json'])
const WIN_PATH_RE = /^[a-zA-Z]:[\\/]/
const POSIX_PATH_RE = /^\/(?!\/)/          // macOS / Linux 本地绝对路径（排除 \\wsl$ 这类 UNC）
const WSL_PATH_RE = /^[\\/]{2}wsl/i
const SSH_PATH_RE = /^ssh:\/\//i
const previewFailed = new Set()   // 读取失败的图片退回源码，避免每次激活都重试
const viewMode = new Map()        // path -> 'preview' | 'source'（用户手动切换后覆盖默认）

// 「转到定义」：SSH / WSL 目标用 zzfile: 自定义 URI 承载（纯身份 + opener 路由）
let providersReady = false
const NAV_LANGS = ['python', 'c', 'cpp', 'go', 'rust']
const externalUriByPath = new Map()   // path -> id
const externalPathById = new Map()    // id -> path
let extSeq = 0
const noServerNotified = new Set()

function langOf(name) {
  const ext = String(name).split('.').pop().toLowerCase()
  const map = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', json: 'json', css: 'css', scss: 'scss',
    html: 'html', htm: 'html', md: 'markdown', py: 'python', go: 'go', rs: 'rust',
    java: 'java', c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cs: 'csharp', sh: 'shell',
    ps1: 'powershell', yml: 'yaml', yaml: 'yaml', xml: 'xml', sql: 'sql', toml: 'ini',
    diff: 'diff', patch: 'diff'
  }
  return map[ext] || 'plaintext'
}

// ---------- 图片 / HTML 预览 ----------
function extOf(name) {
  const s = String(name || '')
  return s.includes('.') ? s.split('.').pop().toLowerCase() : ''
}

// 返回可渲染类型：image / html / md / json / pdf / office / legacy / ''（不可渲染）
function viewKind(path, name) {
  const p = String(path)
  if (previewFailed.has(p)) return ''
  const ext = extOf(name || p)
  if (IMAGE_EXT.has(ext) && !SSH_PATH_RE.test(p)) return 'image'
  // HTML/PDF 用 iframe 走 zzwork-file 协议：本地盘（Windows/macOS/Linux）、WSL(UNC)、SSH 均支持。
  // 任务目录内直接预览；任务目录外的本地绝对路径（如 /tmp/report.html）先向主进程申请一次预览授权。
  const iframeOk = WIN_PATH_RE.test(p) || POSIX_PATH_RE.test(p) || WSL_PATH_RE.test(p) || SSH_PATH_RE.test(p)
  const underTask = isUnder(currentTaskPath(), p)
  const localAbs = WIN_PATH_RE.test(p) || POSIX_PATH_RE.test(p)
  if (HTML_EXT.has(ext) && iframeOk && (underTask || localAbs)) return 'html'
  if (PDF_EXT.has(ext) && iframeOk && (underTask || localAbs)) return 'pdf'
  if (OFFICE_EXT.has(ext) && WIN_PATH_RE.test(p)) return 'office'
  if (LEGACY_EXT.has(ext)) return 'legacy'
  if (MD_EXT.has(ext)) return 'md'
  if (JSON_EXT.has(ext)) return 'json'
  return ''
}

// 各类文件的默认视图：html/md 默认渲染，json 默认源码
function defaultMode(kind) {
  return kind === 'json' ? 'source' : 'preview'
}

function currentMode(tab, kind) {
  if (kind === 'image') return 'preview'
  return viewMode.get(tab.path) || defaultMode(kind)
}

// 在「预览/格式」与「源码」之间切换，并记住该文件的选择
function toggleView(tab) {
  const kind = viewKind(tab.path, tab.name)
  if (!SOURCE_TOGGLE_KINDS.has(kind)) return
  viewMode.set(tab.path, currentMode(tab, kind) === 'preview' ? 'source' : 'preview')
  activate(tab.path)
}

export function previewUrl(p) {
  const raw = String(p)
  let rel
  if (SSH_PATH_RE.test(raw)) {
    // ssh://<envId>/<path> → ssh/<envId>/<path>
    const m = /^ssh:\/\/([^/]+)(\/.*)$/i.exec(raw)
    rel = m ? 'ssh/' + m[1] + m[2] : raw
  } else {
    // 本地盘 C:/… 保持；WSL UNC \\wsl$\… → wsl$/…
    rel = raw.replace(/\\/g, '/').replace(/^\/+/, '')
  }
  return 'zzwork-file://local/' + rel.split('/').map(encodeURIComponent).join('/')
}

// 渲染栏右侧的「源码」按钮（预览 → 源码）
function pvSourceBtn() {
  return `<button class="btn sm" data-pv="toggle">${ic('file-code', 11)} 源码</button>`
}

function bindPvToggle(host, tab) {
  const b = host.querySelector('[data-pv="toggle"]')
  if (b) b.addEventListener('click', () => toggleView(tab))
}

async function readPreviewText(tab) {
  try { return await fsapi('readFile', { path: tab.path }) }
  catch { try { return await fsapi('readFileExternal', { path: tab.path }) } catch { return null } }
}

async function openPreview(tab, kind) {
  const host = $('#previewHost')
  const ed = $('#editorHost')
  if (!host || !ed) return false
  if (kind === 'image') {
    let d
    try { d = await fsapi('readBase64', { path: tab.path }) } catch (e) {
      previewFailed.add(tab.path)
      toast('无法预览图片：' + e.message, 'err', 4000)
      return false
    }
    host.innerHTML = `<div class="imgpane"><img src="${esc(d.dataUrl)}" alt="${esc(tab.name)}" title="点击放大"></div>`
    const img = host.querySelector('img')
    if (img) img.addEventListener('click', () => {
      import('../components/markdown.js').then((m) => m.openImageZoom(d.dataUrl, tab.name)).catch(() => {})
    })
  } else if (kind === 'html') {
    const url = previewUrl(tab.path)
    host.innerHTML = `<div class="pvbar"><span class="nm">${ic('globe', 11)} ${esc(tab.name)}</span>
      <button class="btn sm" data-pv="reload">${ic('refresh-cw', 11)} 刷新</button>
      ${pvSourceBtn()}</div>
      <iframe class="pvframe" id="pvFrame" data-path="${esc(tab.path)}" sandbox="allow-scripts allow-same-origin allow-forms allow-modals" src="${esc(url)}"></iframe>`
    const frame = host.querySelector('#pvFrame')
    if (frame) frame.addEventListener('load', () => { frame.dataset.loaded = '1' })
    const reload = host.querySelector('[data-pv="reload"]')
    if (reload) reload.addEventListener('click', () => {
      const f = host.querySelector('#pvFrame')
      if (f) f.src = url + (url.includes('?') ? '&' : '?') + '_t=' + Date.now()
    })
    bindPvToggle(host, tab)
  } else if (kind === 'pdf') {
    const url = previewUrl(tab.path)
    host.innerHTML = `<div class="pvbar"><span class="nm">${ic('file-type', 11)} ${esc(tab.name)}</span>
      <button class="btn sm" data-pv="sys">${ic('external-link', 11)} 系统打开</button></div>
      <iframe class="pvframe" id="pvFrame" src="${esc(url)}"></iframe>`
    const sys = host.querySelector('[data-pv="sys"]')
    if (sys) sys.addEventListener('click', () => fsapi('openPath', { path: tab.path }).catch(() => {}))
  } else if (kind === 'office' || kind === 'legacy') {
    if (kind === 'legacy') {
      host.innerHTML = `<div class="pvbar"><span class="nm">${ic('triangle-alert', 11)} ${esc(tab.name)}</span>
        <button class="btn sm" data-pv="sys">${ic('external-link', 11)} 系统打开</button></div>
        <div class="docview hint">旧版二进制文档（.${esc(extOf(tab.name))}）无法在应用内渲染，请用系统应用打开。</div>`
    } else {
      let extracted = null
      try { extracted = await fsapi('extractText', { path: tab.path }) } catch {}
      const text = extracted && extracted.text
      host.innerHTML = `<div class="pvbar"><span class="nm">${ic('file-text', 11)} ${esc(tab.name)}</span>
        <span class="pvhint">只读 · 抽取文本预览</span>
        <button class="btn sm" data-pv="sys">${ic('external-link', 11)} 系统打开</button></div>
        <pre class="docview">${esc(text || '（未能抽取正文，可点右上角用系统应用打开）')}</pre>`
    }
    const sys = host.querySelector('[data-pv="sys"]')
    if (sys) sys.addEventListener('click', () => fsapi('openPath', { path: tab.path }).catch(() => {}))
  } else if (kind === 'md' || kind === 'json') {
    const text = await readPreviewText(tab)
    if (text == null) { toast('无法打开文件', 'err', 4000); return false }
    if (kind === 'md') {
      const m = await import('../components/markdown.js')
      host.innerHTML = `<div class="pvbar"><span class="nm">${ic('file-text', 11)} ${esc(tab.name)}</span>${pvSourceBtn()}</div>
        <div class="mdview md" id="mdView">${m.renderMarkdown(text)}</div>`
      const mdv = host.querySelector('#mdView')
      if (mdv) { m.highlightIn(mdv); m.enhanceMarkdown(mdv, { root: dirname(tab.path) }); m.bindMarkdownClicks(mdv) }
    } else {
      let pretty = text
      try { pretty = JSON.stringify(JSON.parse(text), null, 2) } catch {}
      host.innerHTML = `<div class="pvbar"><span class="nm">${ic('braces', 11)} ${esc(tab.name)}</span>${pvSourceBtn()}</div>
        <pre class="jsonview" id="jsonView"></pre>`
      const pre = host.querySelector('#jsonView')
      if (pre) pre.textContent = pretty
    }
    bindPvToggle(host, tab)
  }
  host.style.display = 'flex'
  ed.style.display = 'none'
  restorePreviewScroll(tab.path)
  refreshIcons()
  return true
}

function hidePreview() {
  const host = $('#previewHost')
  if (!host) return
  host.style.display = 'none'
  host.innerHTML = ''
  const ed = $('#editorHost')
  if (ed) ed.style.display = ''
}

// 源码模式下右上角的「预览/格式化」切换按钮
function showSourceBar(tab, kind) {
  const bar = $('#fileBar')
  if (!bar) return
  if (!SOURCE_TOGGLE_KINDS.has(kind)) { hideFileBar(); return }
  const label = kind === 'json' ? '格式化' : '预览'
  const icon = kind === 'json' ? 'braces' : (kind === 'md' ? 'eye' : 'globe')
  bar.innerHTML = `<button class="btn sm" data-pv="toggle">${ic(icon, 11)} ${label}</button>`
  bar.style.display = 'flex'
  const b = bar.querySelector('[data-pv="toggle"]')
  if (b) b.addEventListener('click', () => toggleView(tab))
  refreshIcons()
}

function hideFileBar() {
  const bar = $('#fileBar')
  if (!bar) return
  bar.style.display = 'none'
  bar.innerHTML = ''
}

function showFilePane() {
  state.pane = 'file'
  const pane = document.getElementById('pane-file')
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('on', p === pane))
  emit('pane-changed', 'file')
  emit('tabs-changed')
}

// ---------- 转到定义 ----------
function makeUri(path) {
  const p = String(path || '')
  if (/^\\\\wsl/i.test(p) || /^ssh:\/\//i.test(p)) {
    let id = externalUriByPath.get(p)
    if (!id) { id = 'x' + (++extSeq); externalUriByPath.set(p, id); externalPathById.set(id, p) }
    return monaco.Uri.parse('zzfile:///' + id)
  }
  return monaco.Uri.file(p)
}

function pathFromUri(uri) {
  if (!uri) return ''
  if (uri.scheme === 'zzfile') return externalPathById.get(String(uri.path || '').replace(/^\//, '')) || ''
  try { return uri.fsPath || '' } catch { return '' }
}

function isUnder(root, p) {
  if (!root) return true
  const r = String(root).replace(/[/\\]+$/, '').toLowerCase()
  const t = String(p).toLowerCase()
  return t === r || t.startsWith(r + '\\') || t.startsWith(r + '/')
}

function currentTaskPath() {
  // 看板卡片的工作目录即其任务目录：卡片激活时以其路径为根，html 预览等按此判定归属
  if (state.mode === 'card' && state.cardActive) {
    const c = state.boardCards.find((x) => x.id === state.cardActive) || state.tasks.find((x) => x.id === state.cardActive)
    if (c && c.path) return c.path
  }
  const t = activeTask()
  return (t && t.path) || ''
}

function findModelPath(model) {
  for (const [p, e] of models) if (e.model === model) return p
  try { return model.uri && model.uri.scheme === 'file' ? model.uri.fsPath : '' } catch { return '' }
}

function posFromSelectionOrPosition(x) {
  if (!x) return {}
  if (x.startLineNumber) return { line: x.startLineNumber - 1, character: x.startColumn - 1 }
  if (x.selectionStartLineNumber) return { line: x.selectionStartLineNumber - 1, character: x.selectionStartColumn - 1 }
  if (x.lineNumber) return { line: x.lineNumber - 1, character: x.column - 1 }
  return {}
}

async function provideDefinition(model, position) {
  const taskPath = currentTaskPath()
  const filePath = findModelPath(model)
  if (!taskPath || !filePath) return null
  let res
  try {
    res = await lspapi('definition', {
      taskPath,
      filePath,
      languageId: model.getLanguageId(),
      position: { line: position.lineNumber - 1, character: position.column - 1 },
      content: model.getValue()
    })
  } catch { return null }
  if (!res || !res.locations || !res.locations.length) {
    if (res && res.reason === 'no-server') {
      const key = taskPath + '::' + model.getLanguageId()
      if (!noServerNotified.has(key)) {
        noServerNotified.add(key)
        const cands = (res.candidates || []).join(' / ') || 'clangd'
        toast('本环境未找到 ' + model.getLanguageId() + ' 语言服务器（需 ' + cands + '）', 'err', 5000)
      }
    }
    return null
  }
  return res.locations.map((loc) => {
    const ln = Math.max(1, (loc.line | 0) + 1)
    const col = Math.max(1, (loc.character | 0) + 1)
    return { uri: makeUri(loc.path), range: { startLineNumber: ln, startColumn: col, endLineNumber: ln, endColumn: col + 1 } }
  })
}

async function gotoAtCursor() {
  if (!editor) return
  const model = editor.getModel()
  const position = editor.getPosition()
  if (!model || !position) return
  const locs = await provideDefinition(model, position)
  if (!locs || !locs.length) { toast('未找到定义', 'info', 2000); return }
  const first = locs[0]
  const path = pathFromUri(first.uri)
  if (!path) return
  const external = !isUnder(currentTaskPath(), path)
  await openFile(path, undefined, { external })
  await revealInEditor(path, { line: first.range.startLineNumber - 1, character: first.range.startColumn - 1 })
}

export async function revealInEditor(path, pos = {}) {
  const line = Math.max(0, pos.line | 0)
  const character = Math.max(0, pos.character | 0)
  await activate(path)
  if (!editor) return
  try {
    editor.revealLineInCenter(line + 1)
    editor.setPosition({ lineNumber: line + 1, column: character + 1 })
    editor.focus()
  } catch {}
}

function registerNavigation() {
  if (providersReady) return
  providersReady = true
  for (const lang of NAV_LANGS) {
    monaco.languages.registerDefinitionProvider(lang, { provideDefinition })
  }
  // 跳转目标统一走自有 tab 体系打开（库文件只读）；返回 true 拦截默认打开
  monaco.editor.registerEditorOpener({
    openCodeEditor(_source, resource, selectionOrPosition) {
      const path = pathFromUri(resource)
      if (!path) return false
      const pos = posFromSelectionOrPosition(selectionOrPosition)
      const external = !isUnder(currentTaskPath(), path)
      openFile(path, undefined, { external })
        .then(() => revealInEditor(path, pos))
        .catch(() => {})
      return true
    }
  })
}

async function ensureMonaco() {
  if (ready) return ready
  ready = (async () => {
    const [EditorWorker, JsonWorker, CssWorker, HtmlWorker, TsWorker, mon] = await Promise.all([
      import('monaco-editor/editor/editor.worker.js?worker'),
      import('monaco-editor/language/json/json.worker.js?worker'),
      import('monaco-editor/language/css/css.worker.js?worker'),
      import('monaco-editor/language/html/html.worker.js?worker'),
      import('monaco-editor/language/typescript/ts.worker.js?worker'),
      import('monaco-editor')
    ])
    globalThis.MonacoEnvironment = {
      getWorker(_id, label) {
        if (label === 'json') return new JsonWorker.default()
        if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker.default()
        if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker.default()
        if (label === 'typescript' || label === 'javascript') return new TsWorker.default()
        return new EditorWorker.default()
      }
    }
    monaco = mon
    if (!monaco.languages.getLanguages().some((l) => l.id === 'diff')) {
      monaco.languages.register({ id: 'diff' })
      monaco.languages.setMonarchTokensProvider('diff', {
        tokenizer: {
          root: [
            [/^(diff --git|index ).*/, 'diff.meta'],
            [/^(\+\+\+|---)( .*)?$/, 'diff.meta'],
            [/^@@.*@@.*/, 'diff.hunk'],
            [/^\+.*/, 'diff.inserted'],
            [/^-.*/, 'diff.deleted']
          ]
        }
      })
    }
    monaco.editor.defineTheme('zzwork-dark', {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'diff.inserted', foreground: '4ade80' },
        { token: 'diff.deleted', foreground: 'f87171' },
        { token: 'diff.hunk', foreground: '7dd3fc' },
        { token: 'diff.meta', foreground: '6f7275' }
      ],
      colors: {
        'editor.background': '#171717',
        'editor.lineHighlightBackground': '#ffffff08',
        'editorLineNumber.foreground': '#6f7275',
        'editorIndentGuide.background1': '#ffffff10'
      }
    })
    editor = monaco.editor.create($('#editorHost'), {
      theme: 'zzwork-dark',
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 13,
      lineHeight: 20,
      renderWhitespace: 'selection',
      scrollBeyondLastLine: false,
      tabSize: 2
    })
    registerNavigation()
    editor.addCommand(monaco.KeyCode.F12, () => { gotoAtCursor() })
    // 编辑内容变化后（去抖）重算最左侧改动竖条
    editor.onDidChangeModelContent(() => {
      const model = editor.getModel()
      if (model && state.activeFile) scheduleGitDecorations(state.activeFile, model)
    })
    window.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
      if (e.key.toLowerCase() !== 's') return
      if (!state.activeFile) return
      e.preventDefault()
      saveActive()
    }, true)
    hostObserver = new ResizeObserver(() => editor && editor.layout())
    hostObserver.observe($('#editorHost'))
  })()
  return ready
}

async function loadEntry(path, name, virtual, content, external, readOnly) {
  if (models.has(path)) return models.get(path)
  await ensureMonaco()
  let text = ''
  if (virtual) {
    text = String(content || '')
  } else {
    try { text = await fsapi('readFile', { path }) }
    catch {
      try { text = await fsapi('readFileExternal', { path }) }
      catch (e) { toast('无法打开文件：' + e.message, 'err', 4000); return null }
    }
  }
  const uri = virtual ? monaco.Uri.parse(path) : monaco.Uri.file(path)
  const old = monaco.editor.getModel(uri)
  const model = old || monaco.editor.createModel(text, langOf(name), uri)
  const ro = !!(external || readOnly)
  const entry = { model, saved: text, dirty: false, virtual: !!virtual, readOnly: ro }
  if (!virtual) { try { const st = await fsapi('stat', { path }); entry.mtime = st.mtime; entry.size = st.size } catch {} }
  models.set(path, entry)
  if (!virtual && !ro) {
    model.onDidChangeContent(() => {
      if (entry.suppress) return
      const dirty = model.getValue() !== entry.saved
      if (dirty === entry.dirty) return
      entry.dirty = dirty
      const tab = state.fileTabs.find((t) => t.path === path)
      if (tab) tab.dirty = dirty
      if (dirty && !state.changes.some((c) => c.path === path)) {
        state.changes.push({ path, name })
        emit('changes-updated')
      }
      emit('tabs-changed')
    })
  }
  return entry
}

// 从磁盘重新读取一个未修改的已打开文件：内容有变化时静默更新 Monaco 模型与保存基线，
// 避免切回旧 tab 时仍显示改动前的内容。
async function refreshEntryFromDisk(path, entry, force = false) {
  if (!entry || entry.virtual || entry.dirty) return false
  let st = null
  try { st = await fsapi('stat', { path }) } catch { return false }
  if (st.dir) return false
  if (!force && entry.mtime != null && st.mtime === entry.mtime && st.size === entry.size) return false
  let text
  try { text = await fsapi('readFile', { path }) } catch { return false }
  entry.mtime = st.mtime
  entry.size = st.size
  if (text === entry.saved) return false
  entry.saved = text
  entry.suppress = true
  try { entry.model.setValue(text) } finally { entry.suppress = false }
  entry.dirty = false
  const tab = state.fileTabs.find((t) => t.path === path)
  if (tab) tab.dirty = false
  emit('tabs-changed')
  return true
}

// 供文件监听使用：强制重读（同一毫秒内的写入可能 mtime/size 不变）
export async function reloadTabFromDisk(path) {
  return refreshEntryFromDisk(path, models.get(path), true)
}

// 刷新当前打开的文件但不抢焦点：源码视图静默更新 model；预览类（md/json/图片…）重新渲染
export async function refreshActiveFromDisk() {
  const path = state.activeFile
  if (!path) return false
  const tab = state.fileTabs.find((t) => t.path === path)
  if (!tab || tab.virtual || tab.dirty) return false
  if (models.has(path)) return refreshEntryFromDisk(path, models.get(path), true)
  // 预览类文件（md/html/pdf/图片…）没有 Monaco model。只有文件面板正开着时才原地重渲染；
  // 用户正在 AI 对话里时不要在后台把面板切回文件，等用户自己切回 tab 时再加载。
  if (state.pane !== 'file') return false
  const kind = viewKind(path, tab.name)
  if (!kind) return false
  return openPreview(tab, kind)
}

function persistMemory(taskId) {
  if (!taskId || state.mode === 'card') return
  const paths = state.fileTabs.filter((t) => !t.virtual).map((t) => t.path)
  store('settings.set', { key: 'workbench:files:' + taskId, value: JSON.stringify(paths) }).catch(() => {})
}

export async function openFile(path, name, opts = {}) {
  const existing = state.fileTabs.find((t) => t.path === path)
    || state.fileTabs.find((t) => String(t.path).toLowerCase() === String(path).toLowerCase())
  const tabPath = existing ? existing.path : path
  const fname = name || basename(tabPath)
  const wantReadOnly = !!(opts.external || opts.readOnly)
  if (!existing) {
    state.fileTabs.push({ path: tabPath, name: fname, dirty: false, external: !!opts.external, readOnly: wantReadOnly })
  } else if (wantReadOnly && !existing.readOnly) {
    existing.readOnly = true
    if (opts.external) existing.external = true
  }
  persistMemory(state.taskId)
  if (opts.activate === false) { emit('tabs-changed'); return tabPath }
  await activate(tabPath)
  return tabPath
}

function buildDiffText(files) {
  return files.map((f) => {
    const p = (f && f.path) || ''
    const head = `diff --git a/${p} b/${p}`
    const body = f && f.binary ? '（二进制文件）' : String((f && f.patch) || '').replace(/\s+$/, '')
    if (/^diff --git /.test(body)) return body
    return body ? `${head}\n${body}` : `${head}\n（无文本差异）`
  }).join('\n\n')
}

let diffSeq = 0
export async function openDiffTab(files, title) {
  const list = Array.isArray(files) ? files : []
  if (!list.length) return
  await ensureMonaco()
  const content = buildDiffText(list)
  const path = `zzdiff://doc/${Date.now().toString(36)}-${(diffSeq++).toString(36)}`
  const name = (title ? String(title) : 'diff') + '.diff'
  state.fileTabs.push({ path, name, dirty: false, virtual: true, content })
  await activate(path)
}

// 切换文件前记住当前文件的光标/滚动；切回来时恢复，避免每次都回到开头。
function saveActiveView() {
  const p = state.activeFile
  if (!p) return
  try {
    if (editor) {
      const entry = models.get(p)
      if (entry && editor.getModel() === entry.model) {
        const vs = editor.saveViewState()
        if (vs) viewStates.set(p, vs)
      }
    }
    const host = document.querySelector('#previewHost')
    if (host && host.style.display !== 'none') {
      const sc = host.querySelector('#mdView, #jsonView, .docview, .imgpane')
      if (sc) previewScroll.set(p, sc.scrollTop || 0)
    }
  } catch {}
}

function restorePreviewScroll(path) {
  const y = previewScroll.get(path)
  if (!y) return
  const apply = () => {
    const host = document.querySelector('#previewHost')
    const sc = host && host.querySelector('#mdView, #jsonView, .docview, .imgpane')
    if (sc) sc.scrollTop = y
  }
  requestAnimationFrame(apply)
  // Markdown 里的图片/高亮可能在首帧之后才撑开高度，延迟再校正一次
  setTimeout(apply, 120)
}

export async function activate(path) {
  saveActiveView()
  const tab = state.fileTabs.find((t) => t.path === path)
  if (!tab) return
  const kind = tab.virtual ? '' : viewKind(tab.path, tab.name)
  const mode = kind ? currentMode(tab, kind) : 'source'
  if (kind && mode === 'preview') {
    // 任务目录外的 HTML/PDF：先让主进程登记该文件所在目录，协议层才允许读取
    let allowed = true
    const root = currentTaskPath()
    const underTask = !!root && isUnder(root, tab.path)
    const localAbs = WIN_PATH_RE.test(tab.path) || POSIX_PATH_RE.test(tab.path)
    if ((kind === 'html' || kind === 'pdf') && !underTask && localAbs) {
      allowed = await fsapi('allowPreview', { path: tab.path }).then(() => true).catch(() => false)
    }
    if (allowed && await openPreview(tab, kind)) {
      state.activeFile = path
      showFilePane()
      hideFileBar()
      return
    }
    // 无源码视图的格式预览失败时不再退回 Monaco（避免二进制乱码）
    if (!SOURCE_TOGGLE_KINDS.has(kind) && kind !== 'image') {
      state.fileTabs = state.fileTabs.filter((t) => t.path !== path)
      emit('tabs-changed')
      return
    }
  }
  const entry = await loadEntry(path, tab.name, tab.virtual, tab.content, tab.external, tab.readOnly)
  if (!entry) {
    state.fileTabs = state.fileTabs.filter((t) => t.path !== path)
    emit('tabs-changed')
    return
  }
  // 切回已打开的文件时先与磁盘对齐：未修改的 tab 直接刷新为最新内容
  if (!tab.virtual && !entry.dirty) await refreshEntryFromDisk(path, entry)
  state.activeFile = path
  if (editor) {
    hidePreview()
    clearGitDecorations()
    editor.updateOptions({ readOnly: !!(tab.virtual || tab.readOnly) })
    editor.setModel(entry.model)
    editor.layout()
    editor.focus()
    const vs = viewStates.get(path)
    if (vs) { try { editor.restoreViewState(vs) } catch {} }
    if (!tab.virtual) refreshGitDecorations(path, entry.model).catch(() => {})
  }
  showFilePane()
  showSourceBar(tab, kind)
}

export async function closeFile(path) {
  const entry = models.get(path)
  if (entry && entry.dirty) {
    const ok = await dialog('confirm', { message: '文件有未保存的改动，仍要关闭吗？', detail: '关闭后本次改动将丢失。' })
    if (!ok) return
  }
  if (entry) {
    try { entry.model.dispose() } catch {}
    models.delete(path)
  }
  viewStates.delete(path)
  previewScroll.delete(path)
  state.fileTabs = state.fileTabs.filter((t) => t.path !== path)
  persistMemory(state.taskId)
  if (state.activeFile === path) {
    state.activeFile = null
    const next = state.fileTabs[state.fileTabs.length - 1]
    if (next) await activate(next.path)
    else {
      state.pane = 'info'
      hidePreview()
      hideFileBar()
      document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('on', p.id === 'pane-info'))
      emit('tabs-changed')
    }
  } else {
    emit('tabs-changed')
  }
}

// 批量关闭文件 tab（关闭右侧 / 左侧 / 全部）；有未保存改动时统一确认一次
export async function closeFiles(paths) {
  const set = new Set((Array.isArray(paths) ? paths : []).filter(Boolean))
  if (!set.size) return
  const targets = state.fileTabs.filter((t) => set.has(t.path))
  if (!targets.length) return
  const dirty = targets.filter((t) => {
    const e = models.get(t.path)
    return (e && e.dirty) || t.dirty
  })
  if (dirty.length) {
    const names = dirty.map((t) => t.name)
    const ok = await dialog('confirm', {
      message: `有 ${names.length} 个文件未保存，仍要关闭吗？`,
      detail: names.slice(0, 8).join('、') + (names.length > 8 ? ' 等' : '') + '\n关闭后本次改动将丢失。'
    })
    if (!ok) return
  }
  for (const t of targets) {
    const entry = models.get(t.path)
    if (entry) { try { entry.model.dispose() } catch {}; models.delete(t.path) }
  }
  state.fileTabs = state.fileTabs.filter((t) => !set.has(t.path))
  persistMemory(state.taskId)
  const activeClosed = set.has(state.activeFile)
  if (activeClosed) {
    state.activeFile = null
    const next = state.fileTabs[state.fileTabs.length - 1]
    if (next) await activate(next.path)
    else {
      state.pane = 'info'
      hidePreview()
      hideFileBar()
      document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('on', p.id === 'pane-info'))
    }
  }
  emit('tabs-changed')
}

export async function saveActive() {
  const path = state.activeFile
  const tab = path && state.fileTabs.find((t) => t.path === path)
  if (tab && (tab.virtual || tab.readOnly)) return
  const entry = path && models.get(path)
  if (!entry) return
  try {
    await fsapi('writeFile', { path, content: entry.model.getValue() })
    entry.saved = entry.model.getValue()
    entry.dirty = false
    try { const st = await fsapi('stat', { path }); entry.mtime = st.mtime; entry.size = st.size } catch {}
    const tab = state.fileTabs.find((t) => t.path === path)
    if (tab) tab.dirty = false
    emit('tabs-changed')
    toast('已保存 ' + basename(path))
  } catch (e) { toast('保存失败：' + e.message, 'err', 4000) }
}

export function closeAllFiles(taskId) {
  clearGitDecorations()
  for (const [, entry] of models) { try { entry.model.dispose() } catch {} }
  models.clear()
  viewStates.clear()
  previewScroll.clear()
  hidePreview()
  hideFileBar()
  if (taskId) persistMemory(taskId)
  state.fileTabs = []
  state.activeFile = null
}

export async function restoreForTask(taskId) {
  if (!taskId) return
  let paths = []
  try {
    const raw = await store('settings.get', { key: 'workbench:files:' + taskId, dflt: '[]' })
    paths = JSON.parse(raw)
  } catch { paths = [] }
  if (!Array.isArray(paths) || !paths.length) return
  // 远端任务的 exists 是一次 SFTP 往返：并行确认，避免多个标签串行等待
  const known = new Set(state.fileTabs.map((t) => t.path))
  const restored = await Promise.all(paths.map(async (p) => {
    if (known.has(p)) return null
    try { return (await fsapi('exists', { path: p })) ? p : null } catch { return null }
  }))
  for (const p of restored) {
    if (p && !state.fileTabs.some((t) => t.path === p)) state.fileTabs.push({ path: p, name: basename(p), dirty: false })
  }
  emit('tabs-changed')
}
