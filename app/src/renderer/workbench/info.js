// 任务信息 pane
import { store, fsapi, chat as chatApi, env as envApi, shareRelay as shareRelayApi, notes as notesApi } from '../lib/api.js'
import { state, activeTask, taskMeta, emit, on, isNotesVault, modelsForAgent } from '../lib/state.js'
import { $, esc, ic, refreshIcons, envLabelFromPath, joinPath, debounce, fmtTime } from '../lib/ui.js'
import { reloadTasks } from '../lib/data.js'
import { toast } from '../components/toast.js'
import { openModal } from '../components/modal.js'
import { showContextMenu } from '../components/contextMenu.js'

let shareSelectedUsers = []
let shareSelectedTaskId = ''
let shareSelectedDirty = false

// 任务信息页的关键信息：远端任务每次切换都 stat+read 一次太慢，短缓存 20 秒；
// 手动保存时直接更新缓存，回合结束后由 keyinfo-updated / 重新打开自然刷新。
const keyinfoCache = new Map()
async function readKeyinfoCached(task) {
  const key = task.id
  const hit = keyinfoCache.get(key)
  if (hit && Date.now() - hit.at < 20000) return hit.text
  const path = joinPath(task.path, '.zzwork/keyinfo.md')
  let text = ''
  try { text = await fsapi('readFile', { path }) } catch { text = '' }
  keyinfoCache.set(key, { at: Date.now(), text: String(text || '') })
  return text
}
try {
  window.zzwork.on('share:changed', ({ taskId } = {}) => {
    if (!taskId || taskId === state.taskId) renderInfo().catch(() => {})
  })
} catch {}

// 大模型回合结束后自动同步的简介 / 关键信息（无需手动刷新）
on('brief-updated', ({ taskId, brief }) => {
  if (state.taskId !== taskId) return
  const cell = document.querySelector('#infoBody .briefcell .v')
  if (cell) cell.textContent = brief || '（暂无简介，对话结束后会自动更新）'
})
on('keyinfo-updated', ({ taskId, content }) => {
  keyinfoCache.set(taskId, { at: Date.now(), text: String(content || '') })
  if (state.taskId !== taskId) return
  const box = document.getElementById('keyinfoBox')
  if (!box || document.activeElement === box || box.value === content) return
  box.value = content
})

let renderSeq = 0
const detecting = new Set()
const STATUS_OPTIONS = [['active', '进行中'], ['paused', '已暂停'], ['done', '已完成']]
const TYPE_OPTIONS = [['work', 'work'], ['code', 'code']]

// 每任务终端批处理：[{ id, name, cmd }]（cmd 可多行，逐行执行）
async function loadTermBatches(taskId) {
  try {
    const raw = await store('settings.get', { key: 'task:terms:' + taskId, dflt: '' })
    const list = raw ? JSON.parse(raw) : []
    return Array.isArray(list) ? list : []
  } catch { return [] }
}
function saveTermBatches(taskId, list) {
  return store('settings.set', { key: 'task:terms:' + taskId, value: JSON.stringify(list) }).catch(() => {})
}

// 任务路径 -> 所在环境（与主进程 resolveTaskEnv 对齐）
export function taskEnvDesc(task) {
  const p = String((task && task.path) || '')
  const wsl = p.match(/^\\\\wsl(?:\.localhost|\$)?\\([^\\]+)/i)
  if (wsl) {
    const distro = wsl[1]
    const e = state.envs.find((x) => x.kind === 'wsl' && ((x.config || {}).distro === distro || x.name === distro))
    if (e) return envDescOf(e)
    return { key: 'wsl:' + distro, kind: 'wsl', distro }
  }
  const ssh = p.match(/^ssh:\/\/([^/]+)/i)
  if (ssh) {
    const e = state.envs.find((x) => x.id === ssh[1])
    if (e) return envDescOf(e)
    return { key: ssh[1], id: ssh[1], kind: 'ssh' }
  }
  const meta = taskMeta(task)
  if (meta.envId) {
    const e = state.envs.find((x) => x.id === meta.envId)
    if (e) return envDescOf(e)
  }
  const local = state.envs.find((x) => x.kind === 'local')
  return { key: (local && local.id) || 'local', id: local && local.id, kind: 'local' }
}

function envDescOf(e) {
  const c = e.config || {}
  return {
    key: e.id, id: e.id, kind: e.kind,
    distro: c.distro, host: c.host, user: c.user, port: c.port
  }
}

// 按任务环境识别执行体（结果缓存），完成后重渲染该任务信息
async function ensureDetected(desc, taskId) {
  const hit = state.detected[desc.key]
  // 远端探测每条命令都要新开 SSH 连接：缓存久一点；本机保持原来的 1 分钟。
  const ttl = desc.kind === 'local' ? 60000 : 10 * 60 * 1000
  if ((hit && Date.now() - (hit.at || 0) < ttl) || detecting.has(desc.key)) return
  detecting.add(desc.key)
  try {
    const r = await envApi('detect', {
      id: desc.id, kind: desc.kind, distro: desc.distro, host: desc.host, user: desc.user, port: desc.port
    })
    state.detected[desc.key] = { list: (r && r.list) || [], at: Date.now() }
  } catch {} finally {
    detecting.delete(desc.key)
  }
  if (state.taskId === taskId) renderInfo()
}

// ---------- 笔记库：隐藏会话对笔记的改动（查看 / 确认 / 撤销） ----------
const CHANGE_OP_LABEL = { create: '新建', append: '追加', overwrite: '覆盖' }

async function renderNoteChanges(task) {
  const host = document.getElementById('noteChanges')
  if (!host) return
  if (!isNotesVault(task || activeTask())) return
  let list = []
  try { list = await notesApi('changes') } catch (e) {
    host.innerHTML = `<div class="hint">读取失败：${esc(e.message)}</div>`
    return
  }
  if (!Array.isArray(list) || !list.length) {
    host.innerHTML = `<div class="hint">暂无隐藏会话对笔记的改动。</div>`
    return
  }
  host.innerHTML = `<div class="nchbar">
      <span>共 ${list.length} 条待处理</span><span class="sp"></span>
      <button class="btn sm" id="noteChangesConfirmAll">${ic('check-check', 11)} 一键全部确认</button>
    </div>` + list.map(changeRowHtml).join('')
  refreshIcons()
  bindNoteChanges(host, list)
}

function changeRowHtml(c) {
  const op = CHANGE_OP_LABEL[c.op] || c.op || '改动'
  const when = fmtTime(new Date(c.at || Date.now()).toISOString())
  const from = c.fromName ? `来自「${esc(c.fromName)}」` : '隐藏会话'
  return `<div class="nch" data-id="${esc(c.id)}">
    <div class="nch-head" data-act="toggle" title="点击查看改动内容">
      <span class="nch-op">${esc(op)}</span>
      <span class="nch-title">《${esc(c.name || '')}》</span>
      <span class="nch-from">${from}</span>
      <span class="nch-time">${esc(when)}</span>
      <span class="sp"></span>
      <button class="btn sm" data-act="undo">撤销</button>
      <button class="btn sm" data-act="confirm">确认</button>
    </div>
    <div class="nch-body" hidden></div>
  </div>`
}

function fillChangeBody(card, c) {
  const body = card.querySelector('.nch-body')
  if (!body || body.dataset.filled === '1') return
  body.dataset.filled = '1'
  const before = esc(String(c.before || '').slice(0, 4000))
  const after = esc(String(c.after || '').slice(0, 4000))
  body.innerHTML = `${c.existed ? `<div class="nch-sub">改动前</div><pre class="nch-pre">${before || '（空）'}</pre>` : ''}
    <div class="nch-sub">${c.existed ? '改动后' : '新增内容'}</div>
    <pre class="nch-pre">${after || '（空）'}</pre>`
}

function bindNoteChanges(host, list) {
  const all = document.getElementById('noteChangesConfirmAll')
  if (all) all.addEventListener('click', async () => {
    try {
      const r = await notesApi('confirmAllChanges')
      toast(`已确认 ${(r && r.count) || 0} 条改动`)
      emit('ainotes-changed')
      await renderNoteChanges(activeTask())
    } catch (e) { toast('确认失败：' + e.message, 'err') }
  })
  host.querySelectorAll('.nch').forEach((card) => {
    const id = card.getAttribute('data-id')
    const c = list.find((x) => x.id === id)
    if (!c) return
    card.querySelector('[data-act="toggle"]').addEventListener('click', (e) => {
      if (e.target.closest('button[data-act="undo"],button[data-act="confirm"]')) return
      const body = card.querySelector('.nch-body')
      if (!body) return
      if (body.hidden) { fillChangeBody(card, c); body.hidden = false } else body.hidden = true
    })
    card.querySelector('[data-act="confirm"]').addEventListener('click', async (e) => {
      e.stopPropagation()
      try {
        const r = await notesApi('confirmChange', { id })
        if (r && r.ok === false) { toast(r.error || '确认失败', 'err'); return }
        emit('ainotes-changed')
        await renderNoteChanges(activeTask())
      } catch (err) { toast('确认失败：' + err.message, 'err') }
    })
    card.querySelector('[data-act="undo"]').addEventListener('click', async (e) => {
      e.stopPropagation()
      try {
        const r = await notesApi('undoChange', { id })
        if (r && r.ok === false) { toast(r.error || '撤销失败', 'err'); return }
        toast('已撤销该改动')
        emit('ainotes-changed')
        await renderNoteChanges(activeTask())
      } catch (err) { toast('撤销失败：' + err.message, 'err') }
    })
  })
}

on('pane-changed', (name) => {
  if (name === 'info' && isNotesVault(activeTask())) renderNoteChanges(activeTask()).catch(() => {})
})

export async function renderInfo() {
  const seq = ++renderSeq
  const current = activeTask()
  const body = $('#infoBody')
  if (!current) {
    body.innerHTML = `<div class="empty" style="padding:40px 24px">
      <div style="font-size:15px;margin-bottom:6px;color:var(--fg)">zzwork 任务工作台</div>
      <div>选择左侧任务，或新建 / 导入一个任务开始。每个任务对应磁盘上的一个目录。</div></div>`
    body.dataset.renderId = String(seq)
    return
  }
  let task = current
  try { task = (await store('tasks.get', { id: current.id })) || current } catch {}

  const [exSkills, exMcp, sessions, groups] = await Promise.all([
    store('taskSkills.excluded', { taskId: task.id }).catch(() => []),
    store('taskMcp.excluded', { taskId: task.id }).catch(() => []),
    store('sessions.list', { taskId: task.id }).catch(() => []),
    store('groups.list').catch(() => state.groups)
  ])
  const shareInfo = await shareRelayApi('task.get', { taskId: task.id }).catch(() => null)
  const savedShareUsers = ((shareInfo && shareInfo.userIds) || []).map((id, i) => ({ id, name: ((shareInfo && shareInfo.userNames) || [])[i] || id }))
  if (shareSelectedTaskId !== task.id) {
    shareSelectedTaskId = task.id
    shareSelectedUsers = savedShareUsers
    shareSelectedDirty = false
  } else if (!shareSelectedDirty) {
    shareSelectedUsers = savedShareUsers
  }
  const termBatches = await loadTermBatches(task.id)
  const groupList = groups || state.groups
  const groupById = new Map((groupList || []).map((g) => [g.id, g]))
  const groupLabel = (g) => { const parts = []; let c = g, n = 0; while (c && n++ < 50) { parts.unshift(c.name); c = c.parent_id ? groupById.get(c.parent_id) : null } return parts.join(' / ') }
  if (seq !== renderSeq) return
  const keyinfoPath = joinPath(task.path, '.zzwork/keyinfo.md')
  const keyinfo = await readKeyinfoCached(task)

  const topSessions = sessions.filter((s) => s.kind !== 'subagent' && s.kind !== 'ask')
  const sessionRows = topSessions.length ? topSessions.map((s) => `<div class="sessrow" data-session="${esc(s.id)}" title="点击打开，右键更多操作">
      ${ic(s.kind === 'subagent' ? 'bot' : 'messages-square', 12)}
      <span class="sn">${esc(s.title || '会话')}${s.summary ? ' · <span style="color:var(--faint)">' + esc(s.summary.slice(0, 48)) + '</span>' : ''}</span>
      <span class="sd">${esc(fmtTime(s.updated_at))}</span></div>`).join('')
    : `<div class="hint">还没有会话，去 AI 对话发送第一条消息。</div>`

  const meta = taskMeta(task)
  const status = task.status || 'active'
  const statusOpts = STATUS_OPTIONS.some(([v]) => v === status)
    ? STATUS_OPTIONS
    : STATUS_OPTIONS.concat([[status, status]])
  const type = task.type || 'work'
  const typeOpts = TYPE_OPTIONS.some(([v]) => v === type) ? TYPE_OPTIONS : TYPE_OPTIONS.concat([[type, type]])
  const envLabel = meta.envLabel || envLabelFromPath(task.path)
  const group = state.groups.find((g) => g.id === task.group_id)
  const envDesc = taskEnvDesc(task)
  const det = state.detected[envDesc.key]
  if (!det) ensureDetected(envDesc, task.id)
  const detectedIds = det ? det.list.filter((a) => a.ok).map((a) => a.id) : null
  const allAgents = state.agents.length ? state.agents : [{ id: 'claude-code', name: 'Claude Code', kind: 'cli' }]
  const visibleAgents = allAgents.filter((a) => a.kind === 'external' || !detectedIds || detectedIds.includes(a.id))
  const curAgent = allAgents.find((a) => a.id === task.agent_id) || null
  const agentMissing = !!(detectedIds && curAgent && !visibleAgents.includes(curAgent))
  if (agentMissing) visibleAgents.push(curAgent)
  const agent = curAgent || visibleAgents[0] || {}
  const shareSection = buildShareSection(shareInfo)
  const allowedModels = modelsForAgent(agent.id)
  const dflt = allowedModels.find((m) => m.is_default) || allowedModels[0] || null
  const cur = task.model_id ? state.models.find((m) => m.id === task.model_id) : null
  const curAllowed = !!cur && allowedModels.some((m) => m.id === cur.id)
  const modelGroups = (() => {
    const groups = []
    const used = new Set()
    for (const p of state.providers) {
      const ms = allowedModels.filter((m) => m.provider_id === p.id)
      if (!ms.length) continue
      ms.forEach((m) => used.add(m.id))
      groups.push(`<optgroup label="${esc(p.name)}">${ms.map((m) => `<option value="${esc(m.id)}" ${cur && m.id === cur.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</optgroup>`)
    }
    const rest = allowedModels.filter((m) => !used.has(m.id))
    if (rest.length) groups.push(`<optgroup label="未分组">${rest.map((m) => `<option value="${esc(m.id)}" ${cur && m.id === cur.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</optgroup>`)
    // 当前模型不属于该执行体的协议类型：仍保留可见，提示用户换选
    if (cur && !curAllowed) {
      const p = state.providers.find((x) => x.id === cur.provider_id)
      groups.push(`<optgroup label="${esc(p ? p.name : '当前模型')}（与执行体不匹配）"><option value="${esc(cur.id)}" selected>${esc(cur.name)}</option></optgroup>`)
    }
    return groups.join('')
  })()

  // 只列出任务所在环境的 Skills / MCP（本机 skills 入库在 global 名下）
  const skillEnvId = envDesc.kind === 'local' ? 'global' : envDesc.id
  const skills = state.skills.filter((s) => s.env_id === skillEnvId)
  const mcps = state.mcp.filter((m) => m.env_id === 'global' || (envDesc.kind !== 'local' && m.env_id === envDesc.id))
  const skillRows = skills.length ? skills.map((s) => `<label class="chkchip${exSkills.includes(s.id) ? ' off' : ''}" title="${esc(s.description || s.name)}">
      <input type="checkbox" data-skill="${esc(s.id)}" ${exSkills.includes(s.id) ? '' : 'checked'}>
      <span>${esc(s.name)}</span></label>`).join('')
    : `<div class="hint">未发现 Skills，可在 Skills 视图扫描</div>`
  const mcpRows = mcps.length ? mcps.map((m) => `<label class="chkrow">
      <input type="checkbox" data-mcp="${esc(m.id)}" ${exMcp.includes(m.id) ? '' : 'checked'}>
      <span class="nm">${esc(m.name)}</span>
      <span class="ds">${esc(m.type || 'stdio')}</span></label>`).join('')
    : `<div class="hint">未发现 MCP 服务</div>`
  const batchRows = termBatches.length ? termBatches.map((b, i) => `<div class="termbatch" data-bi="${i}">
      <div class="tb-head">
        <input class="ftxt tb-name" data-f="name" placeholder="名称（如：启动开发）" value="${esc(b.name || '')}">
        <button class="btn sm tb-del" data-bi="${i}" title="删除批处理">${ic('trash-2', 11)}</button>
      </div>
      <textarea class="tb-cmd" data-f="cmd" spellcheck="false" placeholder="要执行的命令，每行一条，例如：npm run dev">${esc(b.cmd || '')}</textarea>
    </div>`).join('')
    : `<div class="hint">还没有批处理。点「新增」填写名称与命令，之后悬停终端「+」即可一键新开终端执行。</div>`

  // 笔记库：任务信息只保留执行体 / 模型 / Skills 配置，其余（分组、类型状态、路径、简介、关键信息、会话、MCP、终端批处理、分享）都不需要
  if (isNotesVault(task)) {
    body.innerHTML = `
      <div class="hd"><h2>${esc(task.name)}</h2></div>
      <div class="grid">
        <div class="cell"><div class="k">执行体</div><div class="v">
          <select class="sel2" id="agentSel">
            ${visibleAgents.map((a) => `<option value="${esc(a.id)}" ${a.id === agent.id ? 'selected' : ''}>${esc(a.name)}${agentMissing && a.id === task.agent_id ? '（未识别）' : ''}</option>`).join('')}
          </select>
        </div></div>
        <div class="cell"><div class="k">模型</div><div class="v">
          <select class="sel2" id="modelSel">
            <option value="" ${cur ? '' : 'selected'}>（默认：${dflt ? esc(dflt.name) : '未配置'}）</option>
            ${modelGroups}
          </select></div></div>
      </div>
      <div class="sec">Skills</div>
      <div class="chklist chips" id="skillToggles">${skillRows}</div>
      <div class="sec">隐藏会话对笔记的改动</div>
      <div id="noteChanges" class="nchlist"><div class="hint">加载中…</div></div>`
    body.dataset.renderId = String(seq)
    refreshIcons()
    $('#agentSel').addEventListener('change', async (e) => {
      await store('tasks.update', { id: task.id, patch: { agent_id: e.target.value } })
      await reloadTasks()
      emit('task-updated', task.id)
    })
    $('#modelSel').addEventListener('change', async (e) => {
      await store('tasks.update', { id: task.id, patch: { model_id: e.target.value } })
      await reloadTasks()
      emit('task-updated', task.id)
    })
    $('#skillToggles').addEventListener('change', async (e) => {
      const id = e.target.getAttribute('data-skill')
      if (!id) return
      await store('taskSkills.setExcluded', { taskId: task.id, skillId: id, excluded: !e.target.checked })
      await renderInfo()
    })
    renderNoteChanges(task).catch(() => {})
    updateStatus(task, envLabel)
    return
  }

  body.innerHTML = `
    <div class="hd"><h2>${esc(task.name)}</h2>
      <select class="pill-sel ty-${esc(type)}" id="typeSel" title="任务类型：work 通用 / code 代码仓库">
        ${typeOpts.map(([v, label]) => `<option value="${esc(v)}" ${v === type ? 'selected' : ''}>${esc(label)}</option>`).join('')}
      </select>
      <select class="pill-sel st-${esc(status)}" id="statusSel" title="任务状态">
        ${statusOpts.map(([v, label]) => `<option value="${esc(v)}" ${v === status ? 'selected' : ''}>${esc(label)}</option>`).join('')}
      </select>
      <span class="pill">${esc(envLabel)}</span>
      <span style="margin-left:auto;display:flex;gap:6px">
        <button class="btn sm" id="openTaskDir">${ic('folder-open', 11)} 打开目录</button>
      </span></div>
    <div class="pth">${esc(task.path)}</div>
    <div class="grid">
      <div class="cell"><div class="k">所属组</div><div class="v">
        <select class="sel2" id="groupSel">
          <option value="">（不分组）</option>
          ${groupList.map((g) => `<option value="${esc(g.id)}" ${g.id === task.group_id ? 'selected' : ''}>${esc(groupLabel(g))}</option>`).join('')}
        </select></div></div>
      <div class="cell"><div class="k">执行体</div><div class="v">
        <select class="sel2" id="agentSel">
          ${visibleAgents.map((a) => `<option value="${esc(a.id)}" ${a.id === agent.id ? 'selected' : ''}>${esc(a.name)}${agentMissing && a.id === task.agent_id ? '（未识别）' : ''}</option>`).join('')}
        </select>
        ${detectedIds ? `<span style="color:var(--faint);font-size:10px">按环境识别 ${visibleAgents.length - (agentMissing ? 1 : 0)} 个可用执行体</span>`
          : `<span style="color:var(--faint);font-size:10px">正在识别环境执行体…</span>`}
        ${agentMissing ? `<span style="color:var(--warn);font-size:10px">当前执行体未在该环境识别到，请切换</span>` : ''}
        </div></div>
      <div class="cell"><div class="k">模型</div><div class="v">
        <select class="sel2" id="modelSel">
          <option value="" ${cur ? '' : 'selected'}>（默认：${dflt ? esc(dflt.name) : '未配置'}）</option>
          ${modelGroups}
        </select></div></div>
      <div class="cell"><div class="k">启用 Skills / MCP</div><div class="v">${skills.length - exSkills.length} / ${mcps.length - exMcp.length}
        <span style="color:var(--faint);font-size:10.5px">按任务裁剪，默认全选</span></div></div>
    </div>
    ${shareSection}
    <div class="sec">任务简介
      <span style="text-transform:none;letter-spacing:0;color:var(--faint)">所有会话汇总，供多代理共享</span>
      <button class="btn sm" id="refreshBriefBtn" style="margin-left:auto">${ic('refresh-cw', 11)} 刷新</button></div>
    <div class="briefcell"><div class="v">${task.brief ? esc(task.brief) : '（暂无简介，对话结束后会自动更新）'}</div></div>
    <div class="sec">关键信息 <span style="text-transform:none;letter-spacing:0;color:var(--faint)">账号、密钥、Key、关键人名等，随请求注入</span></div>
    <textarea class="membox" id="keyinfoBox" spellcheck="false" placeholder="每行一条，如：API Key：xxx / 测试账号：admin / 联系负责人：张三">${esc(keyinfo)}</textarea>
    <div class="sec">会话 <span style="text-transform:none;letter-spacing:0;color:var(--faint)">${topSessions.length}</span></div>
    <div id="sessionsList">${sessionRows}</div>
    <div class="sec">Skills</div>
    <div class="chklist chips" id="skillToggles">${skillRows}</div>
    <div class="sec">MCP</div>
    <div class="chklist" id="mcpToggles">${mcpRows}</div>
    <div class="sec">终端批处理
      <span style="text-transform:none;letter-spacing:0;color:var(--faint)">悬停终端「+」选择即新开终端执行</span>
      <button class="btn sm" id="addTermBatch" style="margin-left:auto">${ic('plus', 11)} 新增</button></div>
    <div id="termBatches">${batchRows}</div>`
  body.dataset.renderId = String(seq)
  refreshIcons()

  $('#openTaskDir').addEventListener('click', () => fsapi('openPath', { path: task.path }).catch((e) => toast(e.message, 'err')))

  $('#refreshBriefBtn').addEventListener('click', () => refreshBrief(task.id))

  const saveKeyinfo = debounce(async (value) => {
    keyinfoCache.set(task.id, { at: Date.now(), text: String(value || '') })
    try { await fsapi('writeFile', { path: keyinfoPath, content: value }) } catch (e) { toast('关键信息保存失败：' + e.message, 'err') }
  }, 700)
  $('#keyinfoBox').addEventListener('input', (e) => saveKeyinfo(e.target.value))

  $('#sessionsList').addEventListener('click', (e) => {
    const row = e.target.closest('[data-session]')
    if (!row) return
    emit('open-session', { taskId: task.id, sessionId: row.getAttribute('data-session') })
  })
  $('#sessionsList').addEventListener('contextmenu', (e) => {
    const row = e.target.closest('[data-session]')
    if (!row) return
    e.preventDefault()
    const sid = row.getAttribute('data-session')
    const session = topSessions.find((s) => s.id === sid) || { id: sid }
    const mainId = (topSessions[0] || {}).id // 首个非 ask 会话即主会话；隐藏会话不在列表
    const items = [
      { label: '打开会话', icon: 'messages-square', action: () => emit('open-session', { taskId: task.id, sessionId: sid }) },
      { sep: true },
      { label: '重命名会话…', icon: 'pencil-line', action: () => renameSession(session) },
      { label: '生成会话摘要', icon: 'scroll-text', action: () => summarizeSession(task.id, session) },
      { label: '刷新任务简介', icon: 'book-open', action: () => refreshBrief(task.id) }
    ]
    if (sid !== mainId) items.push({ sep: true }, { label: '删除会话', icon: 'trash-2', danger: true, action: () => deleteSession(session) })
    showContextMenu(e.clientX, e.clientY, items)
  })

  $('#typeSel').addEventListener('change', async (e) => {
    await store('tasks.update', { id: task.id, patch: { type: e.target.value } })
    await reloadTasks()
    emit('tasks-changed')
    await renderInfo()
  })
  $('#statusSel').addEventListener('change', async (e) => {
    await store('tasks.update', { id: task.id, patch: { status: e.target.value } })
    await reloadTasks()
    emit('tasks-changed')
    await renderInfo()
  })
  $('#groupSel').addEventListener('change', async (e) => {
    await store('tasks.update', { id: task.id, patch: { group_id: e.target.value || null } })
    await reloadTasks()
    emit('tasks-changed')
  })
  $('#agentSel').addEventListener('change', async (e) => {
    await store('tasks.update', { id: task.id, patch: { agent_id: e.target.value } })
    await reloadTasks()
    emit('task-updated', task.id)
  })
  $('#modelSel').addEventListener('change', async (e) => {
    await store('tasks.update', { id: task.id, patch: { model_id: e.target.value } })
    await reloadTasks()
    emit('task-updated', task.id)
  })

  $('#skillToggles').addEventListener('change', async (e) => {
    const id = e.target.getAttribute('data-skill')
    if (!id) return
    await store('taskSkills.setExcluded', { taskId: task.id, skillId: id, excluded: !e.target.checked })
    await renderInfo()
  })
  $('#mcpToggles').addEventListener('change', async (e) => {
    const id = e.target.getAttribute('data-mcp')
    if (!id) return
    await store('taskMcp.setExcluded', { taskId: task.id, mcpId: id, excluded: !e.target.checked })
    await renderInfo()
  })

  const saveBatchesLazy = debounce(() => saveTermBatches(task.id, termBatches), 500)
  const termBatchesEl = $('#termBatches')
  if (termBatchesEl) {
    termBatchesEl.addEventListener('input', (e) => {
      const row = e.target.closest('.termbatch')
      if (!row) return
      const i = Number(row.getAttribute('data-bi'))
      const f = e.target.getAttribute('data-f')
      if (!f || !termBatches[i]) return
      termBatches[i][f] = e.target.value
      saveBatchesLazy()
    })
    termBatchesEl.addEventListener('click', async (e) => {
      const del = e.target.closest('.tb-del')
      if (!del) return
      const i = Number(del.getAttribute('data-bi'))
      if (!termBatches[i]) return
      termBatches.splice(i, 1)
      await saveTermBatches(task.id, termBatches)
      renderInfo()
    })
  }
  const addBatchBtn = $('#addTermBatch')
  if (addBatchBtn) addBatchBtn.addEventListener('click', async () => {
    termBatches.push({ id: 'tb-' + Math.random().toString(36).slice(2, 9), name: '', cmd: '' })
    await saveTermBatches(task.id, termBatches)
    await renderInfo()
    const rows = document.querySelectorAll('#termBatches .termbatch')
    const last = rows[rows.length - 1]
    const inp = last && last.querySelector('.tb-name')
    if (inp) inp.focus()
  })

  const shareEl = (id) => document.getElementById(id)
  const shareForm = () => ({
    taskId: task.id,
    visibility: (shareEl('shareVisibility') || {}).value || 'users',
    allowFs: !!(shareEl('shareAllowFs') || {}).checked,
    userIds: shareSelectedUsers.map((u) => u.id),
    userNames: shareSelectedUsers.map((u) => u.name || u.id)
  })
  if (shareEl('shareVisibility')) shareEl('shareVisibility').addEventListener('change', () => {
    const row = shareEl('shareUsersRow')
    if (row) row.style.display = shareEl('shareVisibility').value === 'public' ? 'none' : ''
  })
  if (shareEl('sharePickUsers')) shareEl('sharePickUsers').addEventListener('click', async () => {
    const list = await pickShareUsers(shareSelectedUsers)
    if (!Array.isArray(list)) return
    shareSelectedUsers = list
    shareSelectedDirty = true
    // 已开启分享时，点「确定」即把用户写回分享，不需要再点一次保存
    if (shareInfo && shareInfo.enabled) {
      try {
        await shareRelayApi('task.update', shareForm())
        shareSelectedDirty = false
        toast('已更新可访问用户')
      } catch (e) {
        toast('保存用户失败：' + (e.message || e), 'err', 4000)
      }
    }
    await renderInfo()
  })
  document.querySelectorAll('[data-rmu]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.getAttribute('data-rmu')
    shareSelectedUsers = shareSelectedUsers.filter((u) => u.id !== id)
    shareSelectedDirty = true
    if (shareInfo && shareInfo.enabled) {
      try {
        await shareRelayApi('task.update', shareForm())
        shareSelectedDirty = false
        toast('已更新可访问用户')
      } catch (e) {
        toast('保存用户失败：' + (e.message || e), 'err', 4000)
      }
    }
    await renderInfo()
  }))
  if (shareEl('shareEnable')) shareEl('shareEnable').addEventListener('click', async () => {
    try {
      const r = await shareRelayApi('task.enable', shareForm())
      if (r && r.error) throw new Error(r.error)
      shareSelectedDirty = false
      toast('已开启分享'); await renderInfo()
    } catch (e) { toast('开启分享失败：' + (e.message || e), 'err') }
  })
  if (shareEl('shareSave')) shareEl('shareSave').addEventListener('click', async () => {
    try { await shareRelayApi('task.update', shareForm()); shareSelectedDirty = false; toast('分享设置已保存'); await renderInfo() }
    catch (e) { toast('保存失败：' + (e.message || e), 'err') }
  })
  if (shareEl('sharePause')) shareEl('sharePause').addEventListener('click', async () => {
    try {
      const paused = (shareInfo && shareInfo.status) === 'paused'
      await shareRelayApi('task.update', { taskId: task.id, status: paused ? 'active' : 'paused' })
      toast(paused ? '分享已恢复' : '分享已暂停', 'info'); await renderInfo()
    } catch (e) { toast(e.message || String(e), 'err') }
  })
  if (shareEl('shareDisable')) shareEl('shareDisable').addEventListener('click', async () => {
    try { await shareRelayApi('task.disable', { taskId: task.id }); shareSelectedDirty = false; toast('已关闭分享'); await renderInfo() }
    catch (e) { toast(e.message, 'err') }
  })

  updateStatus(task, envLabel)
}

function updateStatus(task, envLabel) {
  // 顶部标题由 main.js 的 syncTopTitle 统一维护（随视图同步），此处只更新右下环境
  const stRight = $('#stRight')
  if (stRight) stRight.textContent = '环境：' + envLabel
}

async function refreshBrief(taskId) {
  toast('正在生成任务简介…')
  try {
    const r = await chatApi('brief', { taskId })
    if (r && r.ok) { toast('任务简介已更新'); await renderInfo() }
    else toast('简介生成失败：' + (r && r.error || '未知错误'), 'err')
  } catch (e) { toast('简介生成失败：' + e.message, 'err') }
}

async function renameSession(session) {
  const r = await openModal({
    title: '重命名会话',
    fields: [{ name: 'title', label: '会话名称', type: 'text', required: true, value: session.title || '' }],
    okText: '保存'
  })
  if (!r) return
  try {
    await store('sessions.update', { id: session.id, patch: { title: r.title.trim() } })
    await renderInfo()
  } catch (e) { toast('重命名失败：' + e.message, 'err') }
}

async function summarizeSession(taskId, session) {
  toast('正在生成会话摘要…')
  try {
    const r = await chatApi('summarize', { taskId, sessionId: session.id })
    if (r && r.summary) { toast('摘要已更新'); await renderInfo() }
    else toast('暂无可摘要的内容')
  } catch (e) { toast('摘要失败：' + e.message, 'err') }
}

async function deleteSession(session) {
  const isSub = session.kind === 'subagent'
  const r = await openModal({
    title: '删除会话',
    note: isSub ? '将同时删除其派生的下级子会话。' : '将删除该会话的全部消息与运行记录。',
    fields: [{ name: 'ok', type: 'checkbox', label: '确认删除「' + (session.title || '会话') + '」', value: false }],
    okText: '删除'
  })
  if (!r || !r.ok) return
  try {
    await store('sessions.delete', { id: session.id })
    toast('已删除会话')
    await renderInfo()
  } catch (e) { toast('删除失败：' + e.message, 'err') }
}

// 远程与分享：vas-api 中转分享（公开/指定用户），以及把他人链接添加为外部执行体
function buildShareSection(info) {
  const loggedIn = !!(info && info.loggedIn)
  const exists = !!(info && info.enabled)
  const paused = info && info.status === 'paused'
  const online = !!(info && info.online)
  const available = !!(info && info.taskAvailable)
  const visibility = (info && info.visibility) || 'users'
  const allowFs = !info || info.allowFs !== false
  const userNames = (info && info.userNames) || []
  const userIds = (info && info.userIds) || []
  const usersTxt = shareSelectedUsers.length ? `已选择 ${shareSelectedUsers.length} 位用户` : (userNames.length ? `已选择 ${userNames.length} 位用户` : (userIds.length ? `已选择 ${userIds.length} 位用户` : (exists ? '未选择用户' : '开启分享后可设置')))
  let status
  if (!loggedIn) status = '请先在「账号」登录 NIO 账号，才能创建分享'
  else if (!exists) status = '未开启分享'
  else if (paused) status = '分享已暂停 · 其他人暂不可访问'
  else if (!online) status = '分享已开启 · 分享者离线（zzwork 未运行或网络中断）'
  else if (!available) status = '分享已开启 · task 暂不可用'
  else status = '分享中 · 在线可用'

  const manageRow = exists
    ? `<div class="sharerow">
        <button class="btn sm" id="shareSave">保存设置</button>
        <button class="btn sm" id="sharePause">${paused ? '恢复分享' : '暂停分享'}</button>
        <button class="btn sm" id="shareDisable">关闭分享</button>
      </div>`
    : `<div class="sharerow"><button class="btn sm pri" id="shareEnable" ${loggedIn ? '' : 'disabled'}>开启分享</button>
        <span class="sharehint">参与者会在自己的 AI 会话里通过 @ 引用这个共享 task</span></div>`

  const canEdit = !!exists
  const form = loggedIn
    ? `<div class="sharerow">
        <select class="ftxt" id="shareVisibility" style="max-width:130px" ${canEdit ? '' : 'disabled'}>
          <option value="users" ${visibility === 'users' ? 'selected' : ''}>指定用户</option>
          <option value="public" ${visibility === 'public' ? 'selected' : ''}>公开</option>
        </select>
        <label class="sharehint" style="display:flex;align-items:center;gap:5px"><input type="checkbox" id="shareAllowFs" ${allowFs ? 'checked' : ''} ${canEdit ? '' : 'disabled'}> 允许读取任务文件</label>
      </div>
      <div class="sharerow" id="shareUsersRow" style="${visibility === 'public' ? 'display:none' : ''}">
        <button class="btn sm" id="sharePickUsers" ${canEdit ? '' : 'disabled'}>选择用户</button>
        <span class="sharehint" id="shareUsersLabel">${esc(usersTxt)}</span>
      </div>
      ${canEdit && shareSelectedUsers.length ? `<div class="shareuserchips">${shareSelectedUsers.map((u) => `<span class="shareuchip" title="${esc(u.name || u.username || u.id)}"><span class="un">${esc(u.name || u.username || u.id)}</span><button type="button" data-rmu="${esc(u.id)}" title="移除">×</button></span>`).join('')}</div>` : ''}`
    : '<div class="sharehint">登录后可在「账号」页刷新登录状态。</div>'

  return `<div class="sec">远程与分享</div>
    <div class="sharecell">
      <div class="sharehint">${esc(status)}</div>
      ${form}
      ${manageRow}
    </div>`
}

function pickShareUsers(initial) {
  return new Promise((resolve) => {
    const host = document.getElementById('modal-host')
    if (!host) return resolve(null)
    const chosen = new Map()
    for (const u of initial || []) chosen.set(u.id, u)
    const mask = document.createElement('div')
    mask.className = 'zz-modal-mask'
    mask.innerHTML = `<div class="zz-modal" style="width:540px">
      <div class="mt">选择可访问的用户</div>
      <div class="mn">输入用户名、姓名、邮箱或首字母实时搜索；只能选择已登录过 vas-api 的 NIO 用户。</div>
      <div class="sharerow"><input class="ftxt" id="shareUserQ" placeholder="例如 f、feng、张三、feng@example.com" autocomplete="off"><button class="btn sm" id="shareUserSearch">搜索</button></div>
      <div class="sharepickchosen" id="shareUserChosen"></div>
      <div id="shareUserResults" style="max-height:220px;overflow:auto;margin-top:4px"></div>
      <div class="mbtns"><button class="btn" data-act="cancel">取消</button><button class="btn pri" data-act="ok">确定</button></div>
    </div>`
    const close = (v) => {
      document.removeEventListener('keydown', onKey, true)
      clearTimeout(searchTimer)
      try { mask.remove() } catch {}
      resolve(v)
    }
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(null) } }
    const results = () => mask.querySelector('#shareUserResults')
    const chosenEl = () => mask.querySelector('#shareUserChosen')
    let currentResults = []
    let currentQuery = ''
    let searchSeq = 0
    let searchTimer = null

    const renderChosen = () => {
      const el = chosenEl()
      if (!el) return
      const arr = [...chosen.values()]
      el.innerHTML = arr.length
        ? arr.map((u) => `<span class="shareuchip" title="${esc(u.name || u.username || u.id)}"><span class="un">${esc(u.name || u.username || u.id)}</span><button type="button" data-rm="${esc(u.id)}" title="移除">×</button></span>`).join('')
        : '<span class="sharehint">尚未选择用户</span>'
      el.querySelectorAll('[data-rm]').forEach((btn) => btn.addEventListener('click', () => {
        chosen.delete(btn.getAttribute('data-rm'))
        renderChosen()
        renderResults(currentResults, currentQuery)
      }))
    }

    const renderResults = (list, q) => {
      currentResults = Array.isArray(list) ? list : []
      currentQuery = q || ''
      const el = results()
      if (!el) return
      if (!q) { el.innerHTML = '<div class="sharehint">输入关键词开始搜索</div>'; return }
      if (!currentResults.length) { el.innerHTML = '<div class="sharehint">没有匹配用户</div>'; return }
      el.innerHTML = currentResults.map((u) => {
        const label = [u.full_name, u.username, u.email].filter(Boolean).join(' · ')
        return `<label class="sharehint sharepickrow">
          <input type="checkbox" data-uid="${esc(u.id)}" ${chosen.has(u.id) ? 'checked' : ''}>
          <span>${esc(label || u.id)}</span></label>`
      }).join('')
      el.querySelectorAll('input[data-uid]').forEach((cb) => cb.addEventListener('change', () => {
        const uid = cb.getAttribute('data-uid')
        const u = currentResults.find((x) => x.id === uid)
        if (cb.checked && u) chosen.set(uid, { id: u.id, name: u.full_name || u.username || u.email || u.id })
        else chosen.delete(uid)
        renderChosen()
      }))
    }

    const search = async () => {
      const q = String((mask.querySelector('#shareUserQ') || {}).value || '').trim()
      if (!q) { renderResults([], ''); return }
      const seq = ++searchSeq
      try {
        const list = await shareRelayApi('users.search', { q })
        if (seq !== searchSeq) return
        renderResults(Array.isArray(list) ? list : [], q)
      } catch (e) {
        if (seq !== searchSeq) return
        const el = results(); if (el) el.innerHTML = '<div class="sharehint">搜索失败：' + esc(e.message || e) + '</div>'
      }
    }

    const qEl = mask.querySelector('#shareUserQ')
    qEl.addEventListener('input', () => {
      clearTimeout(searchTimer)
      searchTimer = setTimeout(search, 250)
    })
    mask.querySelector('#shareUserSearch').addEventListener('click', search)
    qEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); clearTimeout(searchTimer); search() }
    })
    mask.querySelector('[data-act=cancel]').addEventListener('click', () => close(null))
    mask.querySelector('[data-act=ok]').addEventListener('click', () => close([...chosen.values()]))
    mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(null) })
    document.addEventListener('keydown', onKey, true)
    host.appendChild(mask)
    renderChosen()
    renderResults([], '')
    setTimeout(() => { const q = mask.querySelector('#shareUserQ'); if (q) q.focus() }, 20)
  })
}
