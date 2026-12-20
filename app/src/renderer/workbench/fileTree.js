// 任务目录文件树（VS Code 风格：展开箭头、缩进参考线、类型图标、空白右键菜单）
import { fsapi, dialog, onFsEvent } from '../lib/api.js'
import { state, activeTask, on } from '../lib/state.js'
import { esc, ic, refreshIcons, joinPath, dirname, basename } from '../lib/ui.js'
import { openFile, closeFile, refreshActiveFromDisk, reloadTabFromDisk } from './editor.js'
import { promptText } from '../components/modal.js'
import { showContextMenu } from '../components/contextMenu.js'
import { toast } from '../components/toast.js'

const expanded = new Set()
// 远端目录列表缓存：SFTP readdir 有往返延迟，来回切任务时先复用短时间内的结果；
// 回合结束 / 磁盘事件 / 手动刷新都会清掉。
const remoteDirCache = new Map()
const REMOTE_DIR_TTL = 15000

async function readDirCached(dirPath, force) {
  const remote = !isLocalRoot(dirPath)
  if (remote && !force) {
    const hit = remoteDirCache.get(dirPath)
    if (hit && Date.now() - hit.at < REMOTE_DIR_TTL) return hit.list
  }
  const list = await fsapi('readDir', { path: dirPath })
  if (remote) remoteDirCache.set(dirPath, { at: Date.now(), list })
  return list
}
// 每个目录最近一次「展开」的代号：快速来回点目录时，若期间又被点击/收起，丢弃迟到的
// 并发 readDir 构建结果，避免同一目录的子项被插入多份而出现重复/错序。
const openSeq = new Map()
const CHEV = `<span class="chev">${ic('chevron-right', 12)}</span>`
// 元数据目录不展示（项目文件视图只关心任务内容）
const HIDDEN = new Set(['.zzwork'])
let lastTaskPath = ''
// 拖拽移动文件/文件夹：{ path, name, dir }
let dragFile = null

// 仅本机目录可监听（WSL/SSH 路径由远端环境处理，不走本地 watcher）
const isLocalRoot = (p) => !!p && !/^ssh:\/\//i.test(p) && !/^\\\\wsl/i.test(p)
  && (/^\//.test(p) || /^[A-Za-z]:[\\/]/.test(p))

const normSlash = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
// child 是否等于 parent 或位于 parent 之下
function isUnderPath(parent, child) {
  const p = normSlash(parent)
  const c = normSlash(child)
  return !!p && (c === p || c.startsWith(p + '/'))
}
// destDir 能否接收当前拖拽项；copy=true 时允许拖回原目录（生成副本）
function validDrop(destDir, copy = false) {
  const src = dragFile
  if (!src || !destDir) return false
  if (!copy && normSlash(dirname(src.path)) === normSlash(destDir)) return false // 原地移动无意义
  if (src.dir && isUnderPath(src.path, destDir)) return false // 不能移入自身/后代
  return true
}

// 系统拖入：按住 Alt/Ctrl/Cmd 表示复制（与文件管理器习惯一致）
const isCopyDrag = (e) => !!(e && (e.altKey || e.ctrlKey || e.metaKey))
const hasExternalFiles = (dt) => !!dt && (Array.from(dt.types || []).includes('Files') || (dt.files && dt.files.length > 0))

// 从系统拖入的文件 → 本机真实路径（Electron 32+ 需经 webUtils）
function externalPaths(dt) {
  const out = []
  for (const f of Array.from((dt && dt.files) || [])) {
    let p = ''
    try { p = (window.zzwork && window.zzwork.pathForFile) ? window.zzwork.pathForFile(f) : (f.path || '') } catch {}
    if (p) out.push(p)
  }
  return out
}

// 移动后修正展开状态（原路径前缀整体替换为新路径）
function remapExpanded(from, to) {
  for (const p of [...expanded]) {
    if (!isUnderPath(from, p)) continue
    expanded.delete(p)
    expanded.add(to + String(p).slice(String(from).length))
  }
}

// 关闭受移动影响的已打开文件（其磁盘路径已失效）
async function closeTabsUnder(from) {
  for (const t of state.fileTabs.filter((tab) => isUnderPath(from, tab.path))) {
    try { await closeFile(t.path) } catch {}
  }
}

async function moveEntry(destDir, container) {
  const src = dragFile
  dragFile = null
  if (!src || !destDir) return
  if (normSlash(dirname(src.path)) === normSlash(destDir)) return
  if (src.dir && isUnderPath(src.path, destDir)) return
  const target = joinPath(destDir, src.name)
  try { await fsapi('rename', { from: src.path, to: target }) } catch (e) { toast('移动失败：' + e.message, 'err', 4000); return }
  remoteDirCache.clear()
  remapExpanded(src.path, target)
  await closeTabsUnder(src.path)
  await renderFileTree(container, container.__ftOpts)
}

// 任务内的拖拽复制（Alt/Ctrl/Cmd + 拖拽，或拖回原目录）：源保留，目标生成副本
async function copyEntry(destDir, container) {
  const src = dragFile
  dragFile = null
  if (!src || !destDir) return
  if (src.dir && isUnderPath(src.path, destDir)) return
  try {
    const r = await fsapi('copyInto', { destDir, paths: [src.path] })
    if (r && r.failed && r.failed.length) throw new Error(r.failed[0].error)
    remoteDirCache.clear()
    toast(`已复制 ${src.name}`)
  } catch (e) { toast('复制失败：' + (e.message || String(e)), 'err', 4000); return }
  await renderFileTree(container, container.__ftOpts)
}

// 从系统（Finder/资源管理器）拖入：复制文件/文件夹到目标目录
async function importExternal(dt, destDir) {
  if (!isLocalRoot(destDir)) { toast('远程任务暂不支持从系统拖入文件', 'err', 4000); return }
  const paths = externalPaths(dt)
  if (!paths.length) { toast('无法读取拖入文件的路径', 'err', 4000); return }
  try {
    const r = await fsapi('copyInto', { destDir, paths })
    const n = (r && r.copied) || 0
    if (n) toast(`已复制 ${n} 项到 ${basename(destDir)}`)
    if (r && r.failed && r.failed.length) toast('部分复制失败：' + r.failed.map((f) => f.error).join('；'), 'err', 5000)
  } catch (e) { toast('复制失败：' + (e.message || String(e)), 'err', 4000) }
  // 本机任务由 watcher 自动刷新；这里再主动刷新一次兜底
  for (const c of document.querySelectorAll('#filesTree, #boardSideFiles')) {
    if (c.__ftRoot && c.offsetParent) renderFileTree(c, c.__ftOpts).catch(() => {})
  }
}

export async function renderFileTree(container, opts = {}) {
  // 记住本次渲染选项，供内部新建/重命名/删除/移动后的重渲染复用（侧栏树不带 opts，回退到 activeTask）
  container.__ftOpts = opts
  const force = !!container.__forceRefresh
  const forceGit = !!container.__forceGit
  container.__forceRefresh = false
  container.__forceGit = false
  const task = opts.task || activeTask()
  const root = opts.root || (task && task.path)
  container.__ftRoot = root || ''
  if (isLocalRoot(root)) fsapi('watch', { root }).catch(() => {})
  if (!root) {
    lastTaskPath = ''
    container.__builtRoot = ''
    container.__git = null
    container.__gitRoot = ''
    container.innerHTML = `<div class="empty" style="padding:10px 8px;font-size:11px">选择任务后显示文件</div>`
    return
  }
  // 同一根目录且树已建好时复用外层（工具条 + 事件），只原子替换树体：避免移出/重命名后出现「空窗」导致后续操作点不到行
  const canReuse = container.__builtRoot === root && !!container.querySelector('#ftreeBody')
  const prevScroll = canReuse ? (container.querySelector('#ftreeBody')?.scrollTop || 0) : 0
  if (!canReuse) {
    lastTaskPath = root
    container.innerHTML = `
      <div class="treebar">
        <button class="ib" id="ftNewFile" title="新建文件"><i data-lucide="file-plus" style="width:13px;height:13px"></i></button>
        <button class="ib" id="ftNewDir" title="新建文件夹"><i data-lucide="folder-plus" style="width:13px;height:13px"></i></button>
        <button class="ib" id="ftRefresh" title="刷新"><i data-lucide="rotate-cw" style="width:12px;height:12px"></i></button>
        <button class="ib" id="ftReveal" title="在资源管理器中显示"><i data-lucide="external-link" style="width:12px;height:12px"></i></button>
        <span class="root">${esc(basename(root))}</span>
      </div>
      <div class="ftree" id="ftreeBody"></div>`
    refreshIcons()

    container.querySelector('#ftNewFile').addEventListener('click', () => newEntry(root, false, container))
    container.querySelector('#ftNewDir').addEventListener('click', () => newEntry(root, true, container))
    container.querySelector('#ftRefresh').addEventListener('click', () => {
      container.__forceRefresh = true
      container.__forceGit = true
      renderFileTree(container, container.__ftOpts)
    })
    container.querySelector('#ftReveal').addEventListener('click', () => fsapi('reveal', { path: root }).catch((e) => toast(e.message, 'err')))

    const body = container.querySelector('#ftreeBody')
    body.addEventListener('contextmenu', (e) => {
      if (e.target.closest('.fr')) return
      e.preventDefault()
      e.stopPropagation()
      showContextMenu(e.clientX, e.clientY, [
        { label: '新建文件', icon: 'file-plus', action: () => newEntry(root, false, container) },
        { label: '新建文件夹', icon: 'folder-plus', action: () => newEntry(root, true, container) },
        { sep: true },
        { label: '刷新', icon: 'rotate-cw', action: () => { container.__forceRefresh = true; container.__forceGit = true; renderFileTree(container, container.__ftOpts) } },
        { label: '在资源管理器中显示', icon: 'external-link', action: () => fsapi('reveal', { path: root }).catch((err) => toast(err.message, 'err')) }
      ])
    })

    // 拖到树空白处 = 移入/复制到任务根目录；也接受从系统拖入的文件
    body.addEventListener('dragover', (e) => {
      if (e.target.closest('.fr')) return
      const external = hasExternalFiles(e.dataTransfer)
      if (!external && !validDrop(root, isCopyDrag(e))) return
      e.preventDefault()
      try { e.dataTransfer.dropEffect = external || isCopyDrag(e) ? 'copy' : 'move' } catch {}
      body.classList.add('drop-root')
    })
    body.addEventListener('dragleave', (e) => {
      if (e.target === body) body.classList.remove('drop-root')
    })
    body.addEventListener('drop', async (e) => {
      if (e.target.closest('.fr')) return
      const external = hasExternalFiles(e.dataTransfer)
      if (!external && !validDrop(root, isCopyDrag(e))) return
      e.preventDefault()
      body.classList.remove('drop-root')
      if (external) await importExternal(e.dataTransfer, root)
      else if (isCopyDrag(e)) await copyEntry(root, container)
      else await moveEntry(root, container)
    })

    container.__builtRoot = root
    container.__git = null
    container.__gitRoot = ''
  }

  // 先出树（不阻塞），git 改动状态随后异步加载并原子重绘装饰
  await rebuild(container, root, force)
  const nb = container.querySelector('#ftreeBody')
  if (nb && prevScroll) nb.scrollTop = prevScroll
  loadGitStatus(container, root, task, forceGit)
    .then(() => {
      if (container.__ftRoot !== root || !container.isConnected || !container.querySelector('#ftreeBody')) return
      return rebuild(container, root, false)
    })
    .catch(() => {})
}

async function rebuild(container, root, force) {
  const body = container.querySelector('#ftreeBody')
  if (!body) return
  const scroll = body.scrollTop
  // 在脱离文档的临时容器里建好再一次性替换，避免出现空树窗口
  const fresh = document.createElement('div')
  await buildTree(fresh, container, root, 0, null, !!force)
  body.replaceChildren(...fresh.childNodes)
  body.scrollTop = scroll
  refreshIcons()
  markActive(container)
}

function markActive(container) {
  for (const row of container.querySelectorAll('#ftreeBody .fr')) {
    row.classList.toggle('sel', row.dataset.path === state.activeFile)
  }
}

// active 相对 root 需要展开的中间目录（不含 root 自身）
function ancestorDirs(root, file) {
  const out = []
  const nr = normSlash(root)
  let d = dirname(file)
  let guard = 0
  while (d && isUnderPath(root, d) && normSlash(d) !== nr && guard++ < 100) {
    out.unshift(d)
    const parent = dirname(d)
    if (parent === d) break
    d = parent
  }
  return out
}

function scrollActiveIntoView(container) {
  const body = container.querySelector('#ftreeBody')
  if (!body) return
  const row = [...body.querySelectorAll('.fr')].find((r) => r.dataset.path === state.activeFile)
  if (row) { try { row.scrollIntoView({ block: 'nearest' }) } catch {} }
}

// 选中文件变化时：展开其所在的折叠目录并高亮、滚入可视区
export function revealActiveFile() {
  const active = state.activeFile
  for (const c of document.querySelectorAll('#filesTree, #boardSideFiles')) {
    if (!active || !c.__ftRoot || !isUnderPath(c.__ftRoot, active) || !c.offsetParent) {
      markActive(c)
      continue
    }
    let changed = false
    for (const d of ancestorDirs(c.__ftRoot, active)) {
      if (!expanded.has(d)) { expanded.add(d); changed = true }
    }
    if (changed) renderFileTree(c, c.__ftOpts).then(() => { markActive(c); scrollActiveIntoView(c) })
    else { markActive(c); scrollActiveIntoView(c) }
  }
}

// 仅同步高亮，不变更展开状态
export function markActiveFile() {
  for (const c of document.querySelectorAll('#filesTree, #boardSideFiles')) markActive(c)
}

// 切到另一个文件时才自动展开，避免用户手动折叠后被后续事件反复撑开
let lastRevealed = ''
on('tabs-changed', () => {
  if (state.activeFile !== lastRevealed) { lastRevealed = state.activeFile; revealActiveFile() }
  else markActiveFile()
})
on('pane-changed', markActiveFile)

// 任务改动（对话回合结束 / 存盘）后刷新文件树上的 Git 状态装饰（防抖，避免一轮多次触发时反复读盘）
let gitRefreshTimer = null
on('changes-updated', () => {
  clearTimeout(gitRefreshTimer)
  gitRefreshTimer = setTimeout(() => {
    for (const c of document.querySelectorAll('#filesTree, #boardSideFiles')) {
      if (c.__ftRoot && c.offsetParent) {
        c.__forceGit = true
        renderFileTree(c, c.__ftOpts).catch(() => {})
      }
    }
  }, 400)
})

// 磁盘改动（外部编辑 / 终端 / 执行体写入）后：刷新文件树，并重读受影响的已打开文件。
// 本机任务由主进程 fs.watch 推送；远程任务靠回合结束的 files-changed 兜底。
let fsRefreshTimer = null
let fsReloadAll = false
const fsChanged = new Set()

function scheduleFsRefresh(paths) {
  remoteDirCache.clear()
  if (paths === null) fsReloadAll = true
  else for (const p of paths) if (p) fsChanged.add(p)
  clearTimeout(fsRefreshTimer)
  fsRefreshTimer = setTimeout(() => {
    const list = fsReloadAll ? null : [...fsChanged]
    fsReloadAll = false
    fsChanged.clear()
    refreshFileViews(list).catch(() => {})
  }, 250)
}

async function refreshFileViews(changed) {
  // 树结构/新增/删除：整棵重渲染（保留展开与滚动位置）
  for (const c of document.querySelectorAll('#filesTree, #boardSideFiles')) {
    if (c.__ftRoot && c.offsetParent) {
      c.__forceGit = true
      renderFileTree(c, c.__ftOpts).catch(() => {})
    }
  }
  // 已打开文件：未修改的 tab 直接与磁盘对齐
  for (const tab of [...state.fileTabs]) {
    if (!tab || tab.virtual || tab.dirty) continue
    if (changed && !changed.some((p) => isUnderPath(p, tab.path) || isUnderPath(tab.path, p))) continue
    try {
      if (state.activeFile === tab.path) await refreshActiveFromDisk()
      else await reloadTabFromDisk(tab.path)
    } catch {}
  }
}

onFsEvent(({ root, paths } = {}) => {
  const abs = (paths || []).map((p) => joinPath(root, p)).filter(Boolean)
  scheduleFsRefresh(abs.length ? abs : null)
})
// 执行体回合结束 / 存盘等已知改动：无视平台，统一刷新
on('files-changed', () => scheduleFsRefresh(null))

async function buildTree(body, host, dirPath, depth, after, force) {
  let list = []
  try { list = await readDirCached(dirPath, force) } catch (e) {
    const div = document.createElement('div')
    div.className = 'empty'
    div.textContent = `无法读取目录：${e.message}`
    if (after) after.insertAdjacentElement('afterend', div)
    else body.appendChild(div)
    return after || null
  }
  list = list.filter((it) => !HIDDEN.has(it.name))
  if (!list.length) {
    if (depth === 0) body.innerHTML = `<div class="empty">目录为空。右键或点击上方按钮新建文件。</div>`
    return after || null
  }
  let last = after || null
  for (const it of list) {
    const isOpen = expanded.has(it.path)
    const row = document.createElement('div')
    row.className = 'fr' + (it.dir ? ' dir' : '') + (isOpen ? ' open' : '')
    row.dataset.path = it.path
    row.title = it.name
    if (state.activeFile === it.path) row.classList.add('sel')
    const [icon, color] = it.dir ? [(isOpen ? 'folder-open' : 'folder'), '#dcb67a'] : fileIcon(it.name)
    // Git 状态装饰：文件显示状态字母（M/A/D/U/R…）并按状态着色；含改动的目录显示小圆点
    const g = host.__git
    const np = normSlash(it.path)
    const fileG = !it.dir && g ? g.files.get(np) : null
    const dirHas = it.dir && g ? g.dirs.has(np) : false
    const nameStyle = fileG ? ` style="color:${fileG.color}"` : ''
    const badge = fileG
      ? `<span class="gitst" title="${fileG.title}" style="color:${fileG.color}">${fileG.letter}</span>`
      : (dirHas ? `<span class="gitdot" title="含改动"></span>` : '')
    row.innerHTML = `${'<span class="ind"></span>'.repeat(depth)}${it.dir ? CHEV : '<span class="chev"></span>'}<span class="fi" style="color:${color}">${ic(icon, 13)}</span><span class="nm"${nameStyle}>${esc(it.name)}</span>${badge}`
    if (last) last.insertAdjacentElement('afterend', row)
    else body.appendChild(row)
    last = row

    // 拖拽源
    row.draggable = true
    row.addEventListener('dragstart', (e) => {
      dragFile = { path: it.path, name: it.name, dir: !!it.dir }
      try { e.dataTransfer.effectAllowed = 'copyMove' } catch {}
      try { e.dataTransfer.setData('text/plain', it.path) } catch {}
      row.classList.add('dragging')
    })
    row.addEventListener('dragend', () => { row.classList.remove('dragging'); dragFile = null })
    // 文件夹作为放置目标：移入该文件夹；Alt/Ctrl/Cmd 拖拽或从系统拖入则为复制
    if (it.dir) {
      row.addEventListener('dragover', (e) => {
        const external = hasExternalFiles(e.dataTransfer)
        if (!external && !validDrop(it.path, isCopyDrag(e))) return
        if (e.relatedTarget && row.contains(e.relatedTarget)) return
        e.preventDefault()
        e.stopPropagation()
        try { e.dataTransfer.dropEffect = external || isCopyDrag(e) ? 'copy' : 'move' } catch {}
        row.classList.add('drop-into')
      })
      row.addEventListener('dragleave', (e) => {
        if (e.relatedTarget && row.contains(e.relatedTarget)) return
        row.classList.remove('drop-into')
      })
      row.addEventListener('drop', async (e) => {
        const external = hasExternalFiles(e.dataTransfer)
        if (!external && !validDrop(it.path, isCopyDrag(e))) return
        e.preventDefault()
        e.stopPropagation()
        row.classList.remove('drop-into')
        if (external) await importExternal(e.dataTransfer, it.path)
        else if (isCopyDrag(e)) await copyEntry(it.path, host)
        else await moveEntry(it.path, host)
      })
    }

    row.addEventListener('click', async () => {
      if (it.dir) {
        // 只增删该目录的子节点，避免整树重建导致的闪烁与滚动跳动
        const open = !expanded.has(it.path)
        if (open) expanded.add(it.path)
        else expanded.delete(it.path)
        row.classList.toggle('open', open)
        const fi = row.querySelector('.fi')
        if (fi) fi.innerHTML = ic(open ? 'folder-open' : 'folder', 13)
        refreshIcons()
        // 展开/收起都作用于「实时」树体：首次渲染是在脱离文档的临时容器里构建行，点击闭包里的
        // body 并非当前 #ftreeBody；若对空容器做清理会残留子项，来回点就会越叠越多。锚定本行真实父节点。
        const treeBody = row.parentNode || body
        if (!open) { removeDescendants(treeBody, it.path); return }
        // 展开：先清掉残留后代，再在脱离文档的容器里建好、一次性插到本行之后；用代号守住迟到的并发构建。
        const seq = (openSeq.get(it.path) || 0) + 1
        openSeq.set(it.path, seq)
        removeDescendants(treeBody, it.path)
        const fresh = document.createElement('div')
        await buildTree(fresh, host, it.path, depth + 1, null)
        if (openSeq.get(it.path) !== seq || !expanded.has(it.path) || !row.isConnected) return
        row.after(...[...fresh.childNodes])
        refreshIcons()
      } else {
        const ftOpts = host.__ftOpts || {}
        if (ftOpts.onOpenFile) await ftOpts.onOpenFile(it.path, it.name)
        else { await openFile(it.path, it.name); markActive(host) }
      }
    })
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const items = []
      if (it.dir) items.push({ label: '新建文件', icon: 'file-plus', action: () => newEntry(it.path, false, host) })
      items.push({ label: '重命名…', icon: 'pencil', action: () => renameEntry(it, host) })
      items.push({ label: '删除', icon: 'trash-2', danger: true, action: () => deleteEntry(it, host) })
      items.push({ sep: true })
      items.push({ label: '在资源管理器中显示', icon: 'external-link', action: () => fsapi('reveal', { path: it.path }).catch((err) => toast(err.message, 'err')) })
      showContextMenu(e.clientX, e.clientY, items)
    })

    if (it.dir && isOpen) last = (await buildTree(body, host, it.path, depth + 1, last)) || last
  }
  return last
}

function removeDescendants(body, dirPath) {
  const prefixes = [dirPath + '\\', dirPath + '/']
  for (const row of [...body.querySelectorAll('.fr')]) {
    const p = row.dataset.path || ''
    if (prefixes.some((pre) => p.startsWith(pre))) row.remove()
  }
}

function fileIcon(name) {
  const ext = String(name).split('.').pop().toLowerCase()
  if (ext === 'md' || ext === 'markdown') return ['file-text', '#519aba']
  if (ext === 'json') return ['braces', '#cbcb41']
  if (['js', 'mjs', 'cjs'].includes(ext)) return ['file-code', '#cbcb41']
  if (['ts', 'tsx', 'jsx'].includes(ext)) return ['file-code', '#519aba']
  if (['css', 'scss', 'less'].includes(ext)) return ['file-code', '#519aba']
  if (['html', 'htm', 'xml'].includes(ext)) return ['file-code', '#e37933']
  if (['yml', 'yaml', 'toml', 'ini', 'env'].includes(ext)) return ['file-code', '#a074c4']
  if (['sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd'].includes(ext)) return ['terminal', '#89e051']
  if (['py', 'go', 'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'rb', 'lua'].includes(ext)) return ['file-code', '#519aba']
  if (ext === 'rs') return ['file-code', '#dea584']
  if (['java', 'kt'].includes(ext)) return ['file-code', '#cc3e44']
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'bmp'].includes(ext)) return ['image', '#a074c4']
  if (['zip', 'tar', 'gz', '7z', 'rar'].includes(ext)) return ['file-archive', '#dad8d8']
  if (ext === 'pdf') return ['file-text', '#e37933']
  return ['file', 'inherit']
}

// git 状态码 → 字母/颜色/说明（对齐 VS Code：修改黄、新增/未跟踪绿、删除红、重命名蓝）
function statusInfo(code) {
  const c = String(code || '')
  if (c.includes('?')) return { letter: 'U', color: '#73c991', title: '未跟踪' }
  if (/^(UU|AA|DD|AU|UA|DU|UD)/.test(c)) return { letter: '!', color: '#e2c08d', title: '存在冲突' }
  if (c.includes('R')) return { letter: 'R', color: '#4fc1ff', title: '重命名' }
  if (c.includes('C')) return { letter: 'C', color: '#4fc1ff', title: '复制' }
  if (c.startsWith('A') || c[1] === 'A') return { letter: 'A', color: '#73c991', title: '新增' }
  if (c.startsWith('D') || c[1] === 'D') return { letter: 'D', color: '#f14c4c', title: '已删除' }
  return { letter: 'M', color: '#e2c08d', title: '已修改' }
}

// 拉取任务目录（root）内（含子目录仓库）的 git 状态，构建「绝对路径 → 状态」与「含改动的目录集合」存到 container.__git
async function loadGitStatus(container, root, task, force) {
  let res = { isGit: false, entries: [] }
  try { res = await fsapi('gitStatusTree', { path: root, taskId: task && task.id, force: !!force }) } catch {}
  const files = new Map()
  const dirs = new Set()
  const nr = normSlash(root)
  if (res && res.isGit && Array.isArray(res.entries)) {
    for (const en of res.entries) {
      const abs = normSlash(root + '/' + en.rel)
      files.set(abs, statusInfo(en.code))
      let d = abs
      for (let guard = 0; guard < 200; guard++) {
        const slash = d.lastIndexOf('/')
        if (slash < 0) break
        d = d.slice(0, slash)
        if (d.length < nr.length) break
        dirs.add(d)
        if (d === nr) break
      }
    }
  }
  if (container.__ftRoot !== root) return   // 期间已切到别的任务/根目录，丢弃这次结果
  container.__git = { files, dirs }
  container.__gitRoot = root
}

async function newEntry(dirPath, isDir, container) {
  const name = await promptText(isDir ? '新建文件夹' : '新建文件', '名称', '', { placeholder: isDir ? '例如 src' : '例如 notes.md' })
  if (!name) return
  const target = joinPath(dirPath, name)
  try {
    if (isDir) await fsapi('mkdir', { path: target })
    else await fsapi('writeFile', { path: target, content: '' })
  } catch (e) { toast('创建失败：' + e.message, 'err', 4000); return }
  remoteDirCache.clear()
  if (dirPath) expanded.add(dirPath)
  await renderFileTree(container, container.__ftOpts)
  if (!isDir) {
    const ftOpts = container.__ftOpts || {}
    if (ftOpts.onOpenFile) ftOpts.onOpenFile(target, name)
    else openFile(target, name)
  }
}

async function renameEntry(it, container) {
  const name = await promptText('重命名', it.dir ? '文件夹名称' : '文件名', it.name)
  if (!name || name === it.name) return
  const target = joinPath(dirname(it.path), name)
  try { await fsapi('rename', { from: it.path, to: target }) } catch (e) { toast('重命名失败：' + e.message, 'err', 4000); return }
  remoteDirCache.clear()
  if (expanded.has(it.path)) { expanded.delete(it.path); expanded.add(target) }
  if (state.activeFile === it.path) { try { await closeFile(it.path) } catch {} }
  await renderFileTree(container, container.__ftOpts)
}

async function deleteEntry(it, container) {
  const ok = await dialog('confirm', {
    message: `删除「${it.name}」？`,
    detail: it.dir ? '文件夹及其内容会被永久删除。' : '文件会被永久删除。'
  })
  if (!ok) return
  if (state.activeFile === it.path) { try { await closeFile(it.path) } catch {} }
  try { await fsapi('delete', { path: it.path }) } catch (e) { toast('删除失败：' + e.message, 'err', 4000); return }
  remoteDirCache.clear()
  await renderFileTree(container, container.__ftOpts)
  toast('已删除 ' + it.name)
}

export function resetFileTreeState() {
  expanded.clear()
}
