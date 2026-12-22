// 新手指引向导：登录后从 vas-api 拉取引导配置，按「模型 → 智能体 → Skills」引导完成基础配置。
// 框架固定，具体内容（提供方/BaseURL/模型ID/代理/API Key 获取说明/智能体/Skills 安装命令）均来自 vas-api。
import { store, env as envApi, secrets, onboard as onboardApi, chat, onChatEvent } from '../lib/api.js'
import { state, on, emit } from '../lib/state.js'
import { $, esc, ic, refreshIcons } from '../lib/ui.js'
import { reloadProviders, reloadModels, reloadEnvs } from '../lib/data.js'
import { toast } from '../components/toast.js'
import { openModal } from '../components/modal.js'

const PROXY_KEY = 'net:proxy'
const PROVIDER_KEY = (pid) => 'zzwork.key.provider.' + pid
const doneKey = (v) => 'onboard:done:' + v

// vas-api 暂未返回时的兜底（与对接约定一致），保证框架可独立跑通
const FALLBACK_MODEL = {
  providerName: 'nio', baseUrl: 'https://model.nioint.com/token-x', modelId: 'DeepSeek-V4.1-Flash',
  type: 'anthropic', proxy: 'http://proxy.nioint.com:8080',
  apiKeyHelp: { text: '可从 NIO MaaS 平台获取 API Key', url: 'https://ai.nioint.com/maas/#/token-x' }
}
const FALLBACK_AGENTS = [
  { id: 'claude-code', name: 'Claude Code', default: true },
  { id: 'codex', name: 'OpenAI Codex', default: false },
  { id: 'opencode', name: 'opencode', default: false }
]
const FALLBACK_SKILLS = [
  { id: 'lark-auth-check', name: '飞书 Skill', command: '根据 https://magic-skills.nioint.com/api/skills/lark-auth-check/install-guide.md 的内容指导安装 lark-auth-check skill' },
  { id: 'meegle', name: '飞书项目 Skill', command: '根据 https://magic-skills.nioint.com/api/skills/meegle/install-guide.md 的内容指导安装 meegle skill' },
  { id: 'jira-cli', name: 'jira Skill', command: '根据 https://magic-skills.nioint.com/api/skills/jira-cli/install-guide.md 的内容指导安装 jira-cli skill' }
]

let host = null
let btn = null
let cur = null

const firstLoggedVendor = () => (state.vendors || []).find((v) => v.loggedIn) || null
const STEP_LABEL = { model: '模型', agents: '智能体', skills: 'Skills' }

function normalizedGuide(data) {
  const d = data || {}
  const model = { ...FALLBACK_MODEL, ...(d.model || {}) }
  model.apiKeyHelp = { ...FALLBACK_MODEL.apiKeyHelp, ...((d.model && d.model.apiKeyHelp) || {}) }
  return {
    model,
    agents: Array.isArray(d.agents) && d.agents.length ? d.agents : FALLBACK_AGENTS,
    skills: Array.isArray(d.skills) && d.skills.length ? d.skills : FALLBACK_SKILLS
  }
}

export function initOnboarding() {
  host = $('#onboard-host')
  btn = $('#onboardBtn')
  if (btn) btn.addEventListener('click', () => {
    if (!firstLoggedVendor()) return toast('请先在「账号」完成登录', 'err')
    openWizard({}).catch((e) => console.error('[onboard]', e))
  })
  on('logged-in', async ({ vendor } = {}) => {
    await refreshButton()
    if (vendor) await maybeAutoOpen(vendor)
  })
  on('logged-out', () => { closeWizard(); refreshButton() })
  on('open-onboarding', ({ vendor } = {}) => openWizard({ vendor, manual: true }).catch((e) => console.error('[onboard]', e)))
  on('data-scanned', () => refreshButton())
  refreshButton()
}

// 已登录，且「未完成」或「缺少可用的 Anthropic 模型」→ 显示「新手指引」按钮（红点）；否则隐藏。
// 仅看完成标记不够：用户可能在完成后又删掉全部模型，此时仍需重新引导配置模型。
async function needsOnboarding(vendor) {
  let done = false
  try { done = (await store('settings.get', { key: doneKey(vendor), dflt: '' })) === '1' } catch {}
  if (!done) return true
  try { await Promise.all([reloadProviders(), reloadModels()]) } catch {}
  return !(await hasUsableAnthropicModel())
}

export async function refreshButton() {
  if (!btn) return
  const v = firstLoggedVendor()
  if (!v) { btn.hidden = true; return }
  const need = await needsOnboarding(v.vendor)
  btn.hidden = !need
  const dot = $('#onboardDot')
  if (dot) dot.hidden = !need
}

async function maybeAutoOpen(vendor) {
  // 首次使用引导会明确提示用户自己点击「运行新手指引」，这里不要抢先弹出
  if (window.__zzworkFirstRunGuide) return
  if (await needsOnboarding(vendor)) await openWizard({ vendor, auto: true })
  else emit('onboarding-not-needed', { vendor })
}

export function closeWizard() {
  cur = null
  if (host) host.innerHTML = ''
}

// ---- 打开 / 加载 ----
async function openWizard({ vendor, manual } = {}) {
  const v = vendor || (firstLoggedVendor() && firstLoggedVendor().vendor)
  if (!v) { toast('请先完成登录', 'err'); return }
  closeWizard()
  cur = { vendor: v, guide: null, steps: [], idx: 0, agentSel: new Set(), skillSel: new Set(), busy: false, manual: !!manual, proxy: '' }
  renderOverlay(`<div class="onb-sec">正在从 vas-api 加载新手指引…</div><div class="onb-loading">加载中…</div>`, '')
  let data
  try { data = await onboardApi('guide', { vendor: v }) }
  catch (e) { if (!cur) return; return renderLoadError(e.message || String(e)) }
  if (!cur) return
  cur.guide = normalizedGuide(data)
  let existingProxy = ''
  try { existingProxy = (await store('settings.get', { key: PROXY_KEY, dflt: '' })) || '' } catch {}
  cur.proxy = existingProxy || (cur.guide.model && cur.guide.model.proxy) || ''
  try { await Promise.all([reloadProviders(), reloadModels()]) } catch {}
  if (!cur) return
  const hasModel = await hasUsableAnthropicModel()
  if (!cur) return
  cur.steps = []
  if (!hasModel) cur.steps.push('model')
  cur.steps.push('agents', 'skills')
  cur.idx = 0
  renderStep()
}

async function hasUsableAnthropicModel() {
  const providers = state.providers || []
  const models = state.models || []
  for (const p of providers) {
    if (p.type !== 'anthropic') continue
    if (!models.some((m) => m.provider_id === p.id)) continue
    let has = false
    try { has = await secrets('has', { key: PROVIDER_KEY(p.id) }) } catch {}
    if (has) return true
  }
  return false
}

function renderLoadError(msg) {
  host.innerHTML = `<div class="onb-mask"><div class="onb">
    <div class="onb-hd">${ic('graduation-cap', 16, '#2dd4bf')}<span class="onb-title">新手指引</span>
      <span class="sp"></span><button class="onb-x" data-act="close" title="稍后再说">✕</button></div>
    <div class="onb-body">
      <div class="onb-err big">引导配置加载失败：${esc(msg)}</div>
      <div class="onb-hint">引导内容由 vas-api 提供。请检查网络或服务地址后重试。</div>
    </div>
    <div class="onb-ft"><button class="btn" data-act="close">稍后再说</button>
      <button class="btn pri" id="onbRetry">重试</button></div>
  </div></div>`
  refreshIcons()
  bindChrome()
  const r = $('#onbRetry')
  if (r) r.addEventListener('click', () => openWizard({ vendor: cur && cur.vendor, manual: true }))
}

// ---- 通用外壳 ----
function bindChrome() {
  host.querySelectorAll('[data-act="close"]').forEach((b) => b.addEventListener('click', () => closeWizard()))
}

function renderOverlay(bodyHtml, footerHtml) {
  if (!host || !cur) return
  const steps = cur.steps.map((s, i) => {
    const st = i < cur.idx ? 'done' : (i === cur.idx ? 'cur' : '')
    return `<span class="onb-step ${st}"><b>${i + 1}</b>${esc(STEP_LABEL[s] || s)}</span>`
  }).join('')
  host.innerHTML = `<div class="onb-mask"><div class="onb">
    <div class="onb-hd">${ic('graduation-cap', 16, '#2dd4bf')}<span class="onb-title">新手指引</span>
      <span class="onb-desc">首次使用，按步骤完成基础配置</span><span class="sp"></span>
      <button class="onb-x" data-act="close" title="稍后再说">✕</button></div>
    <div class="onb-steps">${steps}</div>
    <div class="onb-body">${bodyHtml}</div>
    <div class="onb-ft">${footerHtml}</div>
  </div></div>`
  refreshIcons()
  bindChrome()
}

function navButtons(primaryId, primaryLabel, { prev = true, extra = '' } = {}) {
  const left = prev && cur.idx > 0 ? `<button class="btn" id="onbPrev">上一步</button>` : '<span></span>'
  return `${left}<span class="sp"></span>${extra}<button class="btn pri" id="${primaryId}">${esc(primaryLabel)}</button>`
}
function bindPrev() {
  const b = $('#onbPrev')
  if (b) b.addEventListener('click', () => { cur.idx = Math.max(0, cur.idx - 1); renderStep() })
}

function renderStep() {
  if (!cur) return
  const step = cur.steps[cur.idx]
  if (step === 'model') return renderModelStep()
  if (step === 'agents') return enterAgentsStep()
  if (step === 'skills') return enterSkillsStep()
}

// ---- 步骤 1：模型 ----
function renderModelStep() {
  const m = cur.guide.model
  const help = m.apiKeyHelp || {}
  const helpLine = (help.text ? `<span class="onb-hint">${esc(help.text)}</span>` : '')
    + (help.url ? ` <a href="${esc(help.url)}" target="_blank" rel="noopener">获取 API Key ↗</a>` : '')
  const body = `<div class="onb-sec">配置可用的大模型</div>
    <div class="onb-hint">未检测到可用的 Anthropic 模型。请按下表完成配置；「测试并继续」通过后才能进入下一步。</div>
    <div class="onb-grid">
      <label>提供方名称</label><input class="onb-in" id="onbProvName" value="${esc(m.providerName || 'nio')}">
      <label>Base URL</label><input class="onb-in" id="onbBaseUrl" value="${esc(m.baseUrl || '')}" placeholder="https://…">
      <label>模型 ID</label><input class="onb-in" id="onbModelId" value="${esc(m.modelId || '')}" placeholder="请求里的 model 字段">
      <label>接口类型</label><input class="onb-in" value="Anthropic" disabled>
      <label>代理</label><input class="onb-in" id="onbProxy" value="${esc(cur.proxy || '')}" placeholder="可留空；如 http://proxy.nioint.com:8080">
      <label>API Key</label><input class="onb-in" id="onbKey" type="password" placeholder="粘贴 API Key" autocomplete="off" spellcheck="false">
    </div>
    <div class="onb-line">${helpLine}</div>
    <div class="onb-err" id="onbModelErr" hidden></div>`
  renderOverlay(body, navButtons('onbModelNext', '测试并继续', { prev: false }))
  const next = $('#onbModelNext')
  if (next) next.addEventListener('click', submitModel)
}

function showModelError(msg) {
  const el = $('#onbModelErr')
  if (!el) return
  el.hidden = false
  el.textContent = msg
}

async function submitModel() {
  if (cur.busy) return
  const providerName = ($('#onbProvName') || {}).value.trim()
  const baseUrl = ($('#onbBaseUrl') || {}).value.trim()
  const modelId = ($('#onbModelId') || {}).value.trim()
  const proxy = ($('#onbProxy') || {}).value.trim()
  const apiKey = ($('#onbKey') || {}).value.trim()
  if (!providerName || !baseUrl || !modelId) return showModelError('请填写提供方名称、Base URL 与模型 ID')
  if (!apiKey) return showModelError('请填写 API Key')
  const next = $('#onbModelNext')
  cur.busy = true
  if (next) { next.disabled = true; next.textContent = '测试中…' }
  try {
    const r = await onboardApi('testModel', { baseUrl, apiKey, modelId, proxy })
    if (!r || !r.ok) {
      showModelError('测试未通过：' + ((r && r.message) || '未知错误') + '（请检查后重试）')
      return
    }
    // 通过 → 落库提供方/模型/Key/代理
    const existing = (state.providers || []).find((p) => p.type === 'anthropic' && p.name === providerName)
    const pid = await store('providers.upsert', {
      provider: existing
        ? { id: existing.id, name: providerName, type: 'anthropic', base_url: baseUrl }
        : { name: providerName, type: 'anthropic', base_url: baseUrl }
    })
    if (apiKey) await secrets('set', { key: PROVIDER_KEY(pid), value: apiKey })
    await store('settings.set', { key: PROXY_KEY, value: proxy || '' })
    cur.proxy = proxy
    await reloadProviders()
    await reloadModels()
    const found = (state.models || []).find((mm) => mm.provider_id === pid && mm.model_id === modelId)
    await store('models.upsert', {
      model: found
        ? { ...found, is_default: 1 }
        : { name: modelId, model_id: modelId, type: 'anthropic', base_url: baseUrl, provider_id: pid, is_default: 1 }
    })
    await reloadModels()
    cur.idx += 1
    renderStep()
  } catch (e) {
    showModelError('保存失败：' + (e.message || String(e)))
  } finally {
    cur.busy = false
    if (next && next.isConnected) { next.disabled = false; next.textContent = '测试并继续' }
  }
}

// ---- 步骤 2：智能体 ----
async function enterAgentsStep() {
  renderOverlay(`<div class="onb-sec">安装智能体</div>
    <div class="onb-hint">正在检测本机已安装的执行体…（Claude Code 首次启动可能较慢，最多等待 5 分钟）</div><div class="onb-loading">检测中…</div>`, '')
  let det = { list: [] }
  try { det = await envApi('detect', { kind: 'local', force: true }) } catch {}
  if (!cur) return
  cur.detect = det
  const known = det.list || []
  const defs = cur.guide.agents.length ? cur.guide.agents : known.map((a) => ({ id: a.id, name: a.name, default: a.id === 'claude-code' }))
  cur.agentDefs = defs
  cur.agentSel = new Set()
  for (const d of defs) {
    if (d.id !== 'claude-code') continue
    const inst = known.find((k) => k.id === d.id)
    if ((inst && inst.ok) || d.default) cur.agentSel.add(d.id)
  }
  renderAgentsList()
}

function renderAgentsList() {
  const known = (cur.detect && cur.detect.list) || []
  const rows = (cur.agentDefs || []).map((d) => {
    const inst = known.find((k) => k.id === d.id)
    const ok = !!(inst && inst.ok)
    const only = d.id === 'claude-code'
    const checked = only && cur.agentSel.has(d.id)
    return `<label class="onb-row"${only ? '' : ' style="opacity:.55"'}>
      <input type="checkbox" data-agent="${esc(d.id)}" ${checked ? 'checked' : ''} ${only ? '' : 'disabled'}>
      <span class="nm">${esc(d.name || d.id)}</span>
      <span class="onb-tag ${ok ? 'ok' : ''}">${ok ? '已安装' : (only ? '未安装' : '暂不支持')}</span></label>`
  }).join('')
  const body = `<div class="onb-sec">安装智能体</div>
    <div class="onb-hint">新手指引只支持安装 Claude Code；其他执行体已置灰，可在「环境」中手动配置。安装完成后会把 Claude Code 设为默认执行体。</div>
    <div class="onb-list" id="onbAgentList">${rows || '<div class="onb-loading">未发现可选执行体</div>'}</div>
    <div class="onb-status" id="onbAgentStatus"></div>
    <div class="onb-err" id="onbAgentErr" hidden></div>
    <div class="frow" style="margin-top:8px"><button class="btn sm" id="onbEnvDiag">环境诊断</button></div>`
  renderOverlay(body, navButtons('onbAgentsNext', '安装并继续'))
  bindPrev()
  const diag = $('#onbEnvDiag')
  if (diag) diag.addEventListener('click', async () => {
    diag.disabled = true
    diag.textContent = '诊断中…'
    let d = null
    try { d = await envApi('diagnose') } catch (e) { toast('诊断失败：' + (e.message || String(e)), 'err', 5000) }
    diag.disabled = false
    diag.textContent = '环境诊断'
    if (!d) return
    const out = await openModal({
      title: '环境诊断',
      wide: true,
      fields: [{ name: 'diag', type: 'textarea', rows: 18, value: JSON.stringify(d, null, 2), readonly: true }],
      okText: '复制', cancelText: '关闭'
    })
    if (out && out.diag) {
      try { await navigator.clipboard.writeText(out.diag); toast('诊断信息已复制') } catch { toast('复制失败，可手动选择文本复制', 'err') }
    }
  })
  host.querySelectorAll('[data-agent]').forEach((cb) => cb.addEventListener('change', () => {
    if (cb.checked) cur.agentSel.add(cb.getAttribute('data-agent'))
    else cur.agentSel.delete(cb.getAttribute('data-agent'))
  }))
  const next = $('#onbAgentsNext')
  if (next) next.addEventListener('click', submitAgents)
}

async function submitAgents() {
  if (cur.busy) return
  const known = (cur.detect && cur.detect.list) || []
  const toInstall = [...cur.agentSel].filter((id) => id === 'claude-code').filter((id) => !(known.find((k) => k.id === id) || {}).ok)
  const status = $('#onbAgentStatus')
  const errEl = $('#onbAgentErr')
  const next = $('#onbAgentsNext')
  const nameOf = (id) => ((cur.agentDefs || []).find((d) => d.id === id) || {}).name || id
  cur.busy = true
  if (next) { next.disabled = true; next.textContent = '安装中…' }
  if (errEl) errEl.hidden = true
  try {
    if (toInstall.length) {
      // 先确认本机有 Node/npm；缺失时询问用户是否自动安装，装好后会加入应用 PATH
      let ns = null
      try { ns = await envApi('nodeStatus') } catch {}
      if (!ns || !ns.ok) {
        const ok = await openModal({
          title: '需要先安装 Node.js',
          note: '安装执行体需要 Node.js 22+，当前没有检测到可用的 Node/npm。是否由 zzwork 自动下载并安装 Node.js？安装到应用数据目录，不会修改系统环境。也可以稍后手动从 https://nodejs.org/ 安装。',
          okText: '自动安装 Node.js',
          cancelText: '取消'
        })
        if (!ok) {
          if (errEl) {
            errEl.hidden = false
            errEl.textContent = '已取消：需要 Node.js 22+ 才能安装执行体。可手动安装后重试，或再次点击「安装并继续」。'
          }
          return
        }
        if (status) status.textContent = '正在下载并安装 Node.js…'
        let off = null
        try {
          off = window.zzwork.on('env:nodeProgress', (p) => {
            if (p && p.message && status) status.textContent = p.message
          })
        } catch {}
        let ir
        try { ir = await envApi('installNode', { proxy: cur.proxy || '' }) }
        catch (e) { ir = { ok: false, output: e.message || String(e) } }
        finally { try { off && off() } catch {} }
        if (!ir || !ir.ok) {
          if (status) status.textContent = ''
          if (errEl) {
            errEl.hidden = false
            errEl.textContent = '安装 Node.js 失败：' + String((ir && ir.output) || '未知错误').split('\n').slice(-8).join('\n')
          }
          return
        }
        if (status) status.textContent = 'Node.js 已安装，开始安装执行体…'
      }
    }
    for (let i = 0; i < toInstall.length; i++) {
      const id = toInstall[i]
      if (status) status.textContent = `正在安装 ${nameOf(id)}…（${i + 1}/${toInstall.length}）`
      let r
      try { r = await envApi('install', { kind: 'local', agentId: id, proxy: cur.proxy || '' }) }
      catch (e) { r = { ok: false, output: e.message || String(e) } }
      if (!r || !r.ok) {
        if (status) status.textContent = ''
        if (errEl) {
          errEl.hidden = false
          errEl.textContent = `安装 ${nameOf(id)} 失败：` + String((r && r.output) || '未知错误').split('\n').slice(-6).join('\n')
        }
        return
      }
    }
    if (status) status.textContent = '安装完成，正在检测执行体…'
    // 安装后立刻强制重探一次：清掉安装前「未安装」的探测缓存，确保下一步 Skills
    // 能马上用刚装好的执行体运行，不需要重启应用。
    let det2 = null
    try { det2 = await envApi('detect', { kind: 'local', force: true }) } catch {}
    if (det2 && Array.isArray(det2.list)) cur.detect = det2
    const missing = det2 && Array.isArray(det2.ids)
      ? toInstall.filter((id) => !det2.ids.includes(id))
      : []
    if (missing.length) {
      if (status) status.textContent = ''
      if (errEl) {
        errEl.hidden = false
        errEl.textContent = `安装命令已完成，但没有检测到可用的 ${missing.map(nameOf).join('、')}。`
          + '请确认 Node.js 22+ 已安装、npm 全局 bin 在 PATH 中，然后再次点击「安装并继续」重试。'
      }
      return
    }
    if (status) status.textContent = '安装完成，正在保存默认执行体…'
    const def = cur.agentSel.has('claude-code') ? 'claude-code' : ([...cur.agentSel][0] || '')
    await setDefaultAgent(def)
    await reloadEnvs()
    cur.idx += 1
    renderStep()
  } finally {
    cur.busy = false
    if (next && next.isConnected) { next.disabled = false; next.textContent = '安装并继续' }
  }
}

async function setDefaultAgent(agentId) {
  if (!agentId) return
  const local = (state.envs || []).find((e) => e.kind === 'local')
  if (!local) return
  const cfg = { ...(local.config || {}), defaultAgent: agentId }
  try { await store('envs.upsert', { env: { id: local.id, name: local.name, kind: 'local', config: cfg } }) } catch {}
}

// ---- 步骤 3：Skills ----
async function enterSkillsStep() {
  renderOverlay(`<div class="onb-sec">安装默认 Skills</div>
    <div class="onb-hint">正在检测 ~/.agents/skills …</div><div class="onb-loading">检测中…</div>`, '')
  const defs = cur.guide.skills
  const ids = defs.map((s) => s.id)
  let det = { installed: {} }
  try { det = await onboardApi('detectSkills', { ids }) } catch {}
  if (!cur) return
  cur.skillDet = det.installed || {}
  cur.skillDefs = defs
  cur.skillSel = new Set()
  for (const s of defs) if (!cur.skillDet[s.id]) cur.skillSel.add(s.id)
  renderSkillsList()
}

function renderSkillsList() {
  const rows = (cur.skillDefs || []).map((s) => {
    const ok = !!cur.skillDet[s.id]
    const checked = ok || cur.skillSel.has(s.id)
    return `<div class="onb-skill" data-skill-item="${esc(s.id)}">
      <label class="onb-row"><input type="checkbox" data-skill="${esc(s.id)}" ${checked ? 'checked' : ''} ${ok ? 'disabled' : ''}>
        <span class="nm">${esc(s.name || s.id)}</span>
        <span class="onb-tag ${ok ? 'ok' : ''}">${ok ? '已安装' : '未安装'}</span></label>
      <div class="onb-skill-log" data-skill-log="${esc(s.id)}" hidden></div>
    </div>`
  }).join('')
  const body = `<div class="onb-sec">安装默认 Skills</div>
    <div class="onb-hint">安装将由大模型按 vas-api 提供的命令执行，并自行处理环境问题；过程中会实时显示在对应 Skill 下方，完成后检查 ~/.agents/skills 下是否出现对应目录。</div>
    <div class="onb-list" id="onbSkillList">${rows || '<div class="onb-loading">暂无默认 Skills</div>'}</div>
    <div class="onb-status" id="onbSkillStatus"></div>
    <div class="onb-err" id="onbSkillErr" hidden></div>`
  renderOverlay(body, `<button class="btn" id="onbSkillsSkip">跳过</button><span class="sp"></span><button class="btn" id="onbPrev">上一步</button><button class="btn pri" id="onbFinish">完成</button>`)
  bindPrev()
  host.querySelectorAll('[data-skill]').forEach((cb) => cb.addEventListener('change', () => {
    const id = cb.getAttribute('data-skill')
    if (cb.checked) cur.skillSel.add(id); else cur.skillSel.delete(id)
  }))
  const skip = $('#onbSkillsSkip'); if (skip) skip.addEventListener('click', finishOnboarding)
  const fin = $('#onbFinish'); if (fin) fin.addEventListener('click', submitSkills)
}

function skillLogEl(id) {
  if (!host) return null
  return [...host.querySelectorAll('[data-skill-log]')].find((el) => el.getAttribute('data-skill-log') === id) || null
}

const LOG_LIMIT = 20000
function appendSkillLog(el, text) {
  if (!el || !text) return
  el.hidden = false
  const next = (el.textContent || '') + text
  el.textContent = next.length > LOG_LIMIT ? next.slice(next.length - LOG_LIMIT) : next
  el.scrollTop = el.scrollHeight
}

// 把一次运行的实时事件写进对应 Skill 下方的日志：正文增量 + 工具/命令步骤
function onSkillEvent(log, ev) {
  if (!log || !ev) return
  if (ev.type === 'delta' && ev.text) { appendSkillLog(log, ev.text); return }
  // 运行失败（执行体报错/未安装/会话失效等）也要写进该项日志：
  // 否则界面只剩「未检测到安装结果」，用户看不出到底为什么没装上。
  if (ev.type === 'done' && ev.error) { appendSkillLog(log, '\n✗ 执行失败：' + ev.error + '\n'); return }
  if (ev.type === 'step' && ev.step) {
    const st = ev.step
    const name = String(st.name || st.title || '步骤').trim()
    const detail = st.detail ? String(st.detail).trim() : ''
    const line = detail ? `\n› ${name}：${detail}` : `\n› ${name}`
    appendSkillLog(log, line.slice(0, 400) + '\n')
  }
}

async function submitSkills() {
  if (!cur || cur.busy) return
  const toInstall = (cur.skillDefs || []).filter((s) => cur.skillSel.has(s.id) && !cur.skillDet[s.id])
  const status = $('#onbSkillStatus')
  const errEl = $('#onbSkillErr')
  const fin = $('#onbFinish')
  if (!toInstall.length) return finishOnboarding()
  let taskId = ''
  try { taskId = (await onboardApi('runnerTask')).taskId } catch (e) {
    if (errEl) { errEl.hidden = false; errEl.textContent = '无法准备执行环境：' + (e.message || String(e)) }
    return
  }
  if (!cur) return
  cur.busy = true
  if (fin) { fin.disabled = true; fin.textContent = '安装中…' }
  host.querySelectorAll('input[data-skill]').forEach((cb) => { cb.disabled = true })
  try {
    for (let i = 0; i < toInstall.length; i++) {
      if (!cur) return
      const s = toInstall[i]
      const log = skillLogEl(s.id)
      if (log) { log.hidden = false; log.textContent = '' }
      appendSkillLog(log, `开始安装 ${s.name || s.id}…\n`)
      if (status) status.textContent = `正在安装 ${s.name || s.id}…（${i + 1}/${toInstall.length}，由大模型执行，可能耗时）`
      try {
        const sent = await chat('send', { taskId, text: s.command })
        const runId = sent && sent.runId
        if (runId) await waitRunDone(taskId, runId, (ev) => onSkillEvent(log, ev))
      } catch (e) {
        appendSkillLog(log, '\n' + (e.message || String(e)))
      }
      if (!cur) return
      let d2 = { installed: {} }
      try { d2 = await onboardApi('detectSkills', { ids: [s.id] }) } catch {}
      if (d2.installed && d2.installed[s.id]) {
        cur.skillDet[s.id] = true
        appendSkillLog(log, '\n✓ 已安装')
      } else {
        appendSkillLog(log, '\n✗ 未检测到安装结果')
        if (errEl) {
          errEl.hidden = false
          errEl.textContent = `未能确认 ${s.name || s.id} 安装成功（~/.agents/skills 下未找到 ${s.id}）。可重试或点「跳过」稍后再装。`
        }
        if (status) status.textContent = ''
        return
      }
    }
    if (status) status.textContent = '全部完成'
    await finishOnboarding()
  } finally {
    if (cur) {
      cur.busy = false
      if (fin && fin.isConnected) { fin.disabled = false; fin.textContent = '完成' }
      host.querySelectorAll('input[data-skill]').forEach((cb) => {
        if (cur && !cur.skillDet[cb.getAttribute('data-skill')]) cb.disabled = false
      })
    }
  }
}

function waitRunDone(taskId, runId, onEv, timeout = 10 * 60 * 1000) {
  return new Promise((resolve) => {
    let off = null
    let t = null
    // 以最近一次进度重新计时：长安装不会因总时长被误判超时（旧实现从开始计时 10 分钟即放弃）
    const arm = (ms) => {
      if (t) clearTimeout(t)
      t = setTimeout(() => { try { off && off() } catch {} ; resolve({ timeout: true }) }, ms)
    }
    off = onChatEvent((ev) => {
      if (!ev || ev.taskId !== taskId || ev.runId !== runId) return
      arm(timeout)
      if (onEv) { try { onEv(ev) } catch {} }
      if (ev.type === 'done') { if (t) clearTimeout(t); try { off() } catch {} ; resolve(ev) }
    })
    arm(timeout)
  })
}

async function finishOnboarding() {
  const vendor = cur && cur.vendor
  try { await onboardApi('done', { vendor, done: true }) } catch {}
  closeWizard()
  await refreshButton()
  toast('新手指引已完成')
  try { emit('onboarding-done', { vendor }) } catch {}
}
