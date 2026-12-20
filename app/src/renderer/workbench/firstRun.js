// 首次安装使用引导：蒙版 + 步骤指引，带用户亲自点按钮完成
// 第 1 步登录 → 第 2 步运行新手指引 → 第 3 步在「对话」发第一条消息 → 完成。
// 只在没有任务数据、没有完成标记时出现；测试环境禁用，避免干扰回归。
import { store, onChatEvent } from '../lib/api.js'
import { state, emit, on } from '../lib/state.js'
import { toast } from '../components/toast.js'

const DONE_KEY = 'ui:firstRunGuideDone'
const STEP_KEY = 'ui:firstRunGuideStep'
let active = false
let step = 1
let initialized = false
let overlay = null
let spot = null
let card = null
let lastKey = ''
let pollTimer = null
let lastOnboardingVisible = false
let curTarget = null
let openingOrch = false
let newChatClicked = false

function guardClick(e) {
  if (!active) return
  if (document.querySelector('.onb-mask')) return
  if (card && card.contains(e.target)) return
  if (step === 3) {
    // 输入框和发送按钮都属于第 3 步的操作区，不能在输入文字后把发送按钮挡住
    for (const sel of ['#chatInput', '#chatSend']) {
      const el = document.querySelector(sel)
      if (el && (el === e.target || el.contains(e.target))) return
    }
  }
  const onTarget = !!(curTarget && (curTarget === e.target || curTarget.contains(e.target)))
  if (onTarget) {
    // 只在真正的 click 上推进状态；pointerdown 提前设置会挡住随后的 click
    if (e.type === 'click' && step === 3) {
      if (curTarget.id === 'abiOrch') {
        openingOrch = true
        lastKey = ''
        setTimeout(refresh, 0)
        // 兜底：按钮自身的 click 若被其他逻辑吞掉，1.5 秒后仍未进入对话就主动打开
        setTimeout(() => {
          if (!active || step !== 3) return
          if (document.querySelector('#abiOrch.on') || document.querySelector('#zzv.orch')) return
          try { emit('open-orchestrator') } catch {}
        }, 1500)
      }
      if (curTarget.id === 'orchNewSession') {
        newChatClicked = true
        lastKey = ''
        setTimeout(refresh, 0)
      }
    }
    return
  }
  // 打开中或非目标区域：拦截
  try { e.preventDefault(); e.stopPropagation() } catch {}
}

const STEPS = ['登录账号', '运行新手指引', '开始对话', '完成']

function firstLogged() { return (state.vendors || []).find((v) => v.loggedIn) || null }
function visible(sel) {
  const el = document.querySelector(sel)
  return el && el.offsetParent && el.getClientRects().length ? el : null
}
function isOrchTask(id) {
  const t = (state.tasks || []).find((x) => x.id === id)
  return !!(t && t.scope === 'orchestrator')
}
function markDone() {
  try { store('settings.set', { key: DONE_KEY, value: '1' }).catch(() => {}) } catch {}
  try { store('settings.set', { key: STEP_KEY, value: '' }).catch(() => {}) } catch {}
}

function buildOverlay() {
  if (overlay) return
  overlay = document.createElement('div')
  overlay.className = 'frg-mask'
  spot = document.createElement('div')
  spot.className = 'frg-spot'
  card = document.createElement('div')
  card.className = 'frg-card'
  overlay.append(spot, card)
  document.body.appendChild(overlay)
}
function destroyOverlay() {
  if (overlay) overlay.remove()
  overlay = null
  spot = null
  card = null
  lastKey = ''
}

function stepHtml(n) {
  const dots = STEPS.map((label, i) => {
    const idx = i + 1
    return `<span class="frg-dot${idx === n ? ' on' : ''}${idx < n ? ' done' : ''}" title="${label}">${idx === 4 ? '完成' : idx}</span>`
  }).join('')
  return `<div class="frg-steps">${dots}</div>`
}

function targetFor(n) {
  if (n === 1) {
    const login = visible('#accLogin')
    if (login) return { el: login, desc: '点击「使用 NIO 登录」，在系统浏览器里完成授权。' }
    if (state.view === 'account') {
      const vendor = visible('#accountBody .item[data-vendor]')
      if (vendor) return { el: vendor, desc: '点击 NIO，再点右侧的「使用 NIO 登录」。' }
    }
    const nav = visible('button.abi[data-view="account"]')
    return nav ? { el: nav, desc: '先点击左侧「账号」入口，进入后再登录。' } : null
  }
  if (n === 2) {
    const acc = visible('#accOnboard')
    if (acc) return { el: acc, desc: '点击「运行新手指引」，按向导配置模型、执行体和 Skills。' }
    const top = visible('#onboardBtn')
    if (top) return { el: top, desc: '点击顶部「新手指引」，按向导完成基础配置。' }
    const nav = visible('button.abi[data-view="account"]')
    return nav ? { el: nav, desc: '打开「账号」页，然后点击「运行新手指引」。' } : null
  }
  if (n === 3) {
    const inOrch = !!state.orchMode || !!document.querySelector('#abiOrch.on') || !!document.querySelector('#zzv.orch')
    if (!inOrch) {
      if (openingOrch) return { el: null, desc: '正在打开对话，请稍候…' }
      const orch = visible('#abiOrch')
      return orch ? { el: orch, desc: '点击左侧「对话」入口，进入对话页面。' } : null
    }
    openingOrch = false
    // 进入对话页后，先让用户点一次「新建对话」，不要直接落到旧会话输入框
    if (!newChatClicked) {
      const nb = visible('#orchNewSession')
      if (nb) return { el: nb, desc: '对话页面已打开，点击「新建对话」开始一个新会话。' }
    }
    const input = visible('#chatInput')
    if (input) {
      // 输入和发送同属最后一步：高亮整个输入区（输入框 + 发送按钮）
      const composer = input.closest('.cwrap') || input
      return { el: composer, desc: '输入你想做的事，然后按 Enter 或点击「发送」，发出第一条消息。' }
    }
    return null
  }
  return null
}

function ensureCard(n) {
  if (!card) return
  const info = targetFor(n)
  const key = n + '|' + (info && info.el ? (info.el.id || info.el.getAttribute('data-view') || info.el.className) : 'center') + '|' + (info ? info.desc : '')
  if (key !== lastKey) {
    lastKey = key
    card.innerHTML = `${stepHtml(n)}
      <div class="frg-title">${n === 4 ? '全部完成' : '第 ' + n + ' 步 · ' + STEPS[n - 1]}</div>
      <div class="frg-desc">${info ? escapeHtml(info.desc) : (n === 4 ? '登录、配置和第一条消息都已完成。' : '')}</div>
      <div class="frg-foot">
        <span class="frg-hint">${n === 4 ? '你可以随时在「对话」里继续提问。' : '完成上一步后会自动进入下一步'}</span>
        ${n === 4 ? '' : '<button class="btn sm" data-act="skip">跳过引导</button>'}
        ${n === 4 ? '<button class="btn sm pri" data-act="done">完成</button>' : ''}
      </div>`
    const skip = card.querySelector('[data-act="skip"]')
    if (skip) skip.addEventListener('click', skipGuide)
    const done = card.querySelector('[data-act="done"]')
    if (done) done.addEventListener('click', finishGuide)
  }
  return info
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

function place(n) {
  if (!card || !spot) return
  const info = targetFor(n)
  const pad = 6
  if (!info || !info.el) {
    curTarget = null
    spot.style.display = 'none'
    card.style.left = Math.max(12, (window.innerWidth - 380) / 2) + 'px'
    card.style.top = Math.max(12, (window.innerHeight - 220) / 2) + 'px'
    return
  }
  curTarget = info.el
  const r = info.el.getBoundingClientRect()
  spot.style.display = ''
  spot.style.left = (r.left - pad) + 'px'
  spot.style.top = (r.top - pad) + 'px'
  spot.style.width = (r.width + pad * 2) + 'px'
  spot.style.height = (r.height + pad * 2) + 'px'
  const cw = Math.min(380, window.innerWidth - 24)
  const ch = card.offsetHeight || 180
  const left = Math.min(Math.max(12, r.left + r.width / 2 - cw / 2), window.innerWidth - cw - 12)
  let top = r.bottom + 14
  if (top + ch > window.innerHeight - 12) top = r.top - ch - 14
  if (top < 12) top = Math.min(window.innerHeight - ch - 12, 12)
  card.style.left = left + 'px'
  card.style.top = top + 'px'
  card.style.width = cw + 'px'
}

function refresh() {
  if (!active) return
  buildOverlay()
  // 新手指引向导打开时先收起引导蒙版，避免挡住向导；向导关闭/完成后继续
  const onb = !!document.querySelector('.onb-mask')
  if (onb) {
    if (!lastOnboardingVisible) { lastOnboardingVisible = true; overlay.style.display = 'none' }
    return
  }
  if (lastOnboardingVisible) { lastOnboardingVisible = false; lastKey = '' }
  overlay.style.display = ''
  ensureCard(step)
  place(step)
}

function goStep(n) {
  step = Math.max(1, Math.min(4, Number(n) || 1))
  if (step === 3) { openingOrch = false; newChatClicked = false }
  lastKey = ''
  try { store('settings.set', { key: STEP_KEY, value: String(step) }).catch(() => {}) } catch {}
  refresh()
}

function show(n) {
  active = true
  window.__zzworkFirstRunGuide = true
  step = n
  openingOrch = false
  newChatClicked = false
  lastKey = ''
  buildOverlay()
  refresh()
  document.addEventListener('pointerdown', guardClick, true)
  document.addEventListener('click', guardClick, true)
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = setInterval(refresh, 400)
  if (pollTimer.unref) pollTimer.unref()
}

function teardown() {
  active = false
  window.__zzworkFirstRunGuide = false
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  document.removeEventListener('pointerdown', guardClick, true)
  document.removeEventListener('click', guardClick, true)
  destroyOverlay()
  curTarget = null
  lastOnboardingVisible = false
}

function skipGuide() {
  markDone()
  teardown()
  toast('已跳过首次使用引导，可在账号页运行新手指引', 'info', 4000)
}

function finishGuide() {
  markDone()
  teardown()
  toast('引导完成，开始使用吧', 'info', 3000)
}

export function initFirstRunGuide() {
  if (initialized) return
  initialized = true
  on('logged-in', () => { if (active && step === 1) goStep(2) })
  on('onboarding-done', () => { if (active && step === 2) goStep(3) })
  onChatEvent((ev) => {
    if (!active || step !== 3 || !ev) return
    if (ev.type === 'user' && !ev.injected && (state.orchMode || document.querySelector('#abiOrch.on') || isOrchTask(ev.taskId))) goStep(4)
  })
}

export async function maybeShowFirstRunGuide() {
  if (window.zzwork && window.zzwork.testMode) return
  let done = ''
  let savedStep = ''
  try {
    done = await store('settings.get', { key: DONE_KEY, dflt: '' })
    savedStep = await store('settings.get', { key: STEP_KEY, dflt: '' })
  } catch {}
  if (done === '1') return
  let n = Number(savedStep) || 0
  // 已有任务的老用户静默跳过；但引导进行到「开始对话」时会创建空的总管任务，
  // 这不算老用户，必须按已保存的步骤继续。
  if (!n && Array.isArray(state.tasks) && state.tasks.length) {
    markDone()
    return
  }
  if (!n) n = firstLogged() ? 2 : 1
  setTimeout(() => show(Math.min(4, Math.max(1, n))), 350)
}
