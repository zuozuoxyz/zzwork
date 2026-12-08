// 账号视图：各厂商 SSO 登录（当前仅 NIO，复用 vas-api 的 OAuth2 + PKCE 登录）
import { auth } from '../lib/api.js'
import { state, emit } from '../lib/state.js'
import { $, esc, ic, refreshIcons, fmtTime } from '../lib/ui.js'
import { reloadVendors } from '../lib/data.js'
import { toast } from '../components/toast.js'

function statusLabel(v) {
  if (!v.loggedIn) return '未登录'
  return v.expired ? '登录已过期' : '已登录'
}

export function initAccountView() {
  const btn = $('#accountRefreshBtn')
  if (btn) btn.addEventListener('click', async () => {
    try { await reloadVendors() } catch {}
    renderAccounts()
    toast('已刷新登录状态')
  })
}

export function renderAccounts() {
  const body = $('#accountBody')
  if (!body) return
  const list = state.vendors || []
  const filter = state.filter.trim().toLowerCase()
  if (!list.length) { body.innerHTML = `<div class="empty">暂无登录厂商</div>`; return }
  const parts = []
  for (const v of list) {
    if (filter && !String(v.name).toLowerCase().includes(filter) && !String(v.vendor).toLowerCase().includes(filter)) continue
    const sel = state.mode === 'item' && state.item && state.item.kind === 'account' && state.item.id === v.vendor
    const who = v.user && (v.user.name || v.user.email) ? (v.user.name || v.user.email) : statusLabel(v)
    parts.push(`<div class="item ${sel ? 'sel' : ''}" data-vendor="${esc(v.vendor)}">
      <div class="top">${ic('circle-user', 14, v.loggedIn ? '#73c991' : '#8b8f93')}<span class="nm">${esc(v.name)}</span>
        ${v.loggedIn ? `<span class="pill ${v.expired ? '' : 'g'}">${esc(statusLabel(v))}</span>` : ''}</div>
      <div class="meta"><span>${esc(who)}</span></div>
    </div>`)
  }
  body.innerHTML = parts.join('') || `<div class="empty">没有匹配的账号</div>`
  refreshIcons()
  body.querySelectorAll('.item[data-vendor]').forEach((el) => {
    el.addEventListener('click', () => emit('open-item', { kind: 'account', id: el.getAttribute('data-vendor') }))
  })
}

export async function renderAccountDetail(id) {
  const bodyEl = $('#itemBody')
  let st
  try { st = await auth('status', { vendor: id }) } catch (e) {
    bodyEl.innerHTML = `<div class="empty">${esc(e.message || String(e))}</div>`
    return
  }
  const u = st.user || {}
  const fields = st.loggedIn
    ? [
        ['账号', u.name || '—'],
        ['邮箱', u.email || '—'],
        ['工号', u.employee_no || '—'],
        ['部门', u.department || '—'],
        ['有效期', st.expiresAt ? fmtTime(new Date(st.expiresAt).toISOString()) : '未知']
      ]
    : []
  const statusBox = st.loggedIn
    ? `<div class="box">${fields.map(([k, val], i) => `<div class="l">${esc(k)}</div>
        <div class="frow" style="margin-bottom:${i === fields.length - 1 ? '0' : '9px'}"><div class="ftxt" style="max-width:360px">${esc(val)}</div></div>`).join('')}</div>`
    : `<div class="hint">尚未登录。点击「使用 ${esc(st.name)} 登录」，会在系统浏览器完成授权，完成后自动回到应用。</div>`

  bodyEl.innerHTML = `
    <div class="hd"><h2>${esc(st.name)}</h2>
      <span class="pill ${st.loggedIn ? (st.expired ? '' : 'g') : ''}">${esc(statusLabel(st))}</span></div>
    <div class="pth">企业统一登录 · OAuth2 + PKCE（vas-api · client_id ${esc(st.clientId)}）</div>
    <div class="sec">登录状态</div>
    ${statusBox}
    <div class="hint" style="margin:8px 0 2px">登录凭证会在到期前自动续期，无需手动刷新。</div>
    <div class="frow" style="margin-top:6px">
      ${st.loggedIn
        ? `<button class="btn" id="accRefreshToken" title="通常无需手动刷新，仅作应急">手动刷新</button>
           <button class="btn" id="accOnboard">运行新手指引</button>
           <button class="btn" id="accLogout" style="color:#f87171">退出登录</button>`
        : `<button class="btn pri" id="accLogin">使用 ${esc(st.name)} 登录</button>`}
    </div>
    <div class="sec">服务地址</div>
    <div class="box"><div class="l">API Base</div>
      <div class="h">本地联调可填 http://localhost:8003；生产保持 https://vas-api.nioint.com</div>
      <div class="frow"><input class="ftxt" id="accApiBase" value="${esc(st.apiBase)}" style="max-width:420px">
        <button class="btn" id="accSaveBase">保存</button></div>
    </div>
    <div class="hint">登录在系统浏览器完成；应用用本地回环 http://127.0.0.1:&lt;随机端口&gt;/callback 接收回调，state 校验防止 CSRF。</div>`
  refreshIcons()

  const refreshAll = async () => {
    try { await reloadVendors() } catch {}
    renderAccounts()
    await renderAccountDetail(id)
  }

  const loginBtn = $('#accLogin')
  if (loginBtn) loginBtn.addEventListener('click', async () => {
    loginBtn.disabled = true
    loginBtn.textContent = '等待浏览器授权…'
    try {
      const r = await auth('login', { vendor: id })
      await refreshAll()
      if (r && r.loggedIn) toast('已登录：' + (r.user && r.user.name ? r.user.name : st.name))
      else toast('登录未完成', 'err')
      if (r && r.loggedIn) emit('logged-in', { vendor: id })
    } catch (e) {
      loginBtn.disabled = false
      loginBtn.textContent = `使用 ${st.name} 登录`
      toast('登录失败：' + (e.message || String(e)), 'err', 5000)
    }
  })

  const rb = $('#accRefreshToken')
  if (rb) rb.addEventListener('click', async () => {
    rb.disabled = true
    try {
      await auth('refresh', { vendor: id })
      await refreshAll()
      toast('令牌已刷新')
    } catch (e) {
      rb.disabled = false
      toast('刷新失败：' + (e.message || String(e)), 'err', 5000)
    }
  })

  const lb = $('#accLogout')
  if (lb) lb.addEventListener('click', async () => {
    try {
      await auth('logout', { vendor: id })
      await refreshAll()
      emit('logged-out', { vendor: id })
      toast('已退出登录')
    } catch (e) { toast('退出失败：' + (e.message || String(e)), 'err') }
  })

  const ob = $('#accOnboard')
  if (ob) ob.addEventListener('click', () => emit('open-onboarding', { vendor: id }))

  const sb = $('#accSaveBase')
  if (sb) sb.addEventListener('click', async () => {
    try {
      await auth('config.set', { vendor: id, apiBase: $('#accApiBase').value.trim() })
      await refreshAll()
      toast('已保存服务地址')
    } catch (e) { toast('保存失败：' + (e.message || String(e)), 'err') }
  })
}
