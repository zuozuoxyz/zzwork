// 内置浏览器：一个对用户可见的多标签浏览器窗口，AI 通过本机 HTTP + MCP 工具操作。
// 窗口由一个本地标签壳页面 + 多个 <webview> 组成；用户可直接切换/登录/接管，
// 会话状态持久化在独立 partition，重启后仍保留登录态。
const { app, BrowserWindow, webContents } = require('electron')
const http = require('http')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { getStore } = require('./store')

const PARTITION = 'persist:zzwork-browser'
const LOAD_TIMEOUT = 30000
const SETTLE_MS = 450
const MAX_ELEMENTS = 250

let getMainWin = () => null
let browserWin = null
let ownerTaskId = ''
let server = null
let baseUrl = ''
let token = ''
let queue = Promise.resolve()
let shellWait = null
const pendingConfirms = new Map() // requestId -> { resolve, timer }

const SHELL_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>zzwork 浏览器</title>
<style>
  html,body{height:100%;margin:0;background:#eef0f3;color:#1f2328;font:13px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:flex;flex-direction:column}
  #tabs{display:flex;align-items:center;gap:5px;padding:6px 8px 0;overflow:auto;flex:0 0 auto;background:#e3e6ea}
  #tabs::-webkit-scrollbar{height:4px}
  .tab{display:flex;align-items:center;gap:6px;height:30px;padding:0 8px;max-width:230px;border:1px solid #cfd5dc;border-bottom:0;border-radius:8px 8px 0 0;background:#f7f8fa;color:#57606a;cursor:pointer;white-space:nowrap;flex:0 0 auto}
  .tab.on{background:#fff;color:#1f2328;border-color:#c6ccd3}
  .tab .t{overflow:hidden;text-overflow:ellipsis;max-width:190px}
  .tab .x{border:0;background:transparent;color:#8c959f;font-size:14px;line-height:1;cursor:pointer;padding:0 1px}
  .tab .x:hover{color:#cf222e}
  #newTab{border:0;background:transparent;color:#57606a;font-size:18px;width:28px;height:28px;cursor:pointer;border-radius:6px}
  #newTab:hover{background:rgba(0,0,0,.06)}
  #bar{display:flex;align-items:center;gap:4px;padding:6px 8px;background:#f7f8fa;border-bottom:1px solid #d0d7de;flex:0 0 auto}
  #bar button{border:0;background:transparent;color:#57606a;font-size:15px;cursor:pointer;padding:3px 6px;border-radius:5px}
  #bar button:hover{background:rgba(0,0,0,.06)}
  #url{flex:1;height:28px;padding:0 9px;border:1px solid #d0d7de;border-radius:6px;font-size:12.5px;outline:none;background:#fff}
  #url:focus{border-color:#0ea5e9;box-shadow:0 0 0 2px rgba(14,165,233,.12)}
  #views{position:relative;flex:1;min-height:0;background:#fff}
  webview{position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff}
  webview.hidden{visibility:hidden;pointer-events:none}
</style></head><body>
<div id="tabs"><button id="newTab" title="新标签页">＋</button></div>
<div id="bar">
  <button id="back" title="后退">←</button>
  <button id="fwd" title="前进">→</button>
  <button id="reload" title="刷新">⟳</button>
  <input id="url" placeholder="输入网址，回车打开" spellcheck="false" autocomplete="off">
</div>
<div id="views"></div>
<script>
(function(){
  var PART = 'persist:zzwork-browser';
  var seq = 0, tabs = [], activeId = '';
  var strip = document.getElementById('tabs');
  var newBtn = document.getElementById('newTab');
  var views = document.getElementById('views');
  var urlInput = document.getElementById('url');
  function clean(s){ return String(s == null ? '' : s).replace(/\\s+/g, ' ').trim() }
  function norm(u){
    var s = clean(u);
    if (!s) return '';
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
    return /^https?:/i.test(s) ? s : '';
  }
  function tabById(id){ for (var i=0;i<tabs.length;i++) if (tabs[i].id === id) return tabs[i]; return null }
  function activeTab(){ return tabById(activeId) }
  function report(){
    window.__zzbActive = activeId;
    var t = activeTab();
    window.__zzbActiveWc = t ? (t.wcId || 0) : 0;
    window.__zzbState = tabs.map(function(x){ return { id:x.id, title:x.title, url:x.url, wcId:x.wcId||0, active:x.id===activeId } });
  }
  function updateTabEl(t){
    if (!t || !t.el) return;
    var te = t.el.querySelector('.t');
    if (te) te.textContent = t.title || t.url || '新标签页';
    t.el.classList.toggle('on', t.id === activeId);
  }
  function setActive(id){
    activeId = id || '';
    for (var i=0;i<tabs.length;i++){
      var t = tabs[i], on = t.id === activeId;
      if (t.wv) t.wv.classList.toggle('hidden', !on);
      updateTabEl(t);
    }
    var cur = activeTab();
    urlInput.value = cur ? (cur.url === 'about:blank' ? '' : (cur.url || '')) : '';
    report();
  }
  function closeTab(id){
    var t = tabById(id);
    if (!t) return false;
    var idx = tabs.indexOf(t);
    tabs.splice(idx, 1);
    if (t.el && t.el.parentNode) t.el.parentNode.removeChild(t.el);
    if (t.wv && t.wv.parentNode) t.wv.parentNode.removeChild(t.wv);
    try { if (t.wv && t.wv.getWebContentsId) t.wv.stop() } catch(e) {}
    if (activeId === id) {
      var next = tabs[Math.max(0, Math.min(idx, tabs.length - 1))];
      if (next) setActive(next.id);
      else openTab('about:blank', { newTab: true });
    }
    report();
    return true;
  }
  function openTab(url, opts){
    opts = opts || {};
    var raw = clean(url);
    var u;
    if (!raw || raw === 'about:blank') u = 'about:blank';
    else {
      u = norm(raw);
      if (!u) return Promise.reject(new Error('只支持 http/https 网址'));
    }
    var cur = activeTab();
    if (!opts.newTab && cur) {
      cur.url = u;
      setActive(cur.id);
      if (u === 'about:blank') {
        try { cur.wv.src = 'about:blank' } catch(e) {}
        return Promise.resolve({ id: cur.id, wcId: cur.wcId || 0, url: u, reused: true });
      }
      var same = false;
      try { same = cur.wv && cur.wv.getURL && cur.wv.getURL() === u && !cur.wv.isLoading() } catch(e) {}
      if (same) return Promise.resolve({ id: cur.id, wcId: cur.wcId || 0, url: u, reused: true });
      return new Promise(function(resolve){
        var done = false;
        function fin(){
          if (done) return;
          done = true;
          try { cur.wv.removeEventListener('did-stop-loading', fin); cur.wv.removeEventListener('dom-ready', fin) } catch(e) {}
          resolve({ id: cur.id, wcId: cur.wcId || 0, url: u, reused: true });
        }
        cur.wv.addEventListener('did-stop-loading', fin, { once:true });
        cur.wv.addEventListener('dom-ready', fin, { once:true });
        setTimeout(fin, 5000);
        try { cur.wv.src = u } catch(e) { setTimeout(fin, 0) }
      });
    }
    var id = 't' + (++seq);
    var el = document.createElement('div');
    el.className = 'tab';
    el.setAttribute('data-tab', id);
    el.innerHTML = '<span class="t">新标签页</span><button class="x" title="关闭">×</button>';
    var wv = document.createElement('webview');
    wv.setAttribute('partition', PART);
    wv.className = 'hidden';
    var tab = { id:id, title:'新标签页', url:u, wcId:0, wv:wv, el:el };
    tabs.push(tab);
    strip.insertBefore(el, newBtn);
    views.appendChild(wv);
    el.querySelector('.x').addEventListener('click', function(ev){ ev.stopPropagation(); closeTab(id); });
    el.addEventListener('click', function(){ setActive(id); });
    wv.addEventListener('dom-ready', function(){ try { tab.wcId = wv.getWebContentsId() } catch(e) {}; report(); });
    wv.addEventListener('page-title-updated', function(ev){
      tab.title = (ev && ev.title) || tab.title || u;
      updateTabEl(tab); report();
    });
    wv.addEventListener('did-navigate', function(ev){
      tab.url = (ev && ev.url) || (wv.getURL && wv.getURL()) || tab.url;
      if (tab.id === activeId) urlInput.value = tab.url === 'about:blank' ? '' : tab.url;
      report();
    });
    wv.addEventListener('did-navigate-in-page', function(ev){
      tab.url = (ev && ev.url) || (wv.getURL && wv.getURL()) || tab.url;
      if (tab.id === activeId) urlInput.value = tab.url === 'about:blank' ? '' : tab.url;
      report();
    });
    wv.addEventListener('did-fail-load', function(ev){
      if (ev && ev.errorCode && ev.errorCode !== -3) { tab.title = '加载失败'; updateTabEl(tab); report(); }
    });
    var ready = new Promise(function(resolve){
      var done = false;
      function fin(){ if (done) return; done = true; resolve({ id:id, wcId:tab.wcId || 0, url:u }); }
      wv.addEventListener('dom-ready', fin, { once:true });
      wv.addEventListener('did-stop-loading', fin, { once:true });
      setTimeout(fin, 5000);
    });
    setActive(id);
    try { wv.src = u } catch(e) {}
    return ready;
  }
  function activate(id){
    var t = tabById(id);
    if (!t) return null;
    setActive(id);
    return { id:t.id, wcId:t.wcId||0, title:t.title, url:t.url };
  }
  function state(){
    report();
    return { activeId: activeId, tabs: window.__zzbState };
  }
  window.__zzb = {
    open: function(u, o){ return openTab(u, o); },
    tabs: function(){ return state().tabs; },
    activate: activate,
    close: function(id){ return closeTab(id); },
    active: function(){ return activeId; },
    activeWc: function(){ var t = activeTab(); return t ? (t.wcId||0) : 0; },
    state: state
  };
  newBtn.addEventListener('click', function(){ openTab('about:blank', { newTab:true }); });
  urlInput.addEventListener('keydown', function(ev){
    if (ev.key !== 'Enter' || ev.isComposing || ev.keyCode === 229) return;
    ev.preventDefault();
    var u = norm(urlInput.value);
    if (!u) { var t = activeTab(); urlInput.value = t && t.url !== 'about:blank' ? (t.url || '') : ''; return; }
    openTab(u, {});
  });
  document.getElementById('back').addEventListener('click', function(){ var t=activeTab(); if (t && t.wv) try { t.wv.goBack() } catch(e) {} });
  document.getElementById('fwd').addEventListener('click', function(){ var t=activeTab(); if (t && t.wv) try { t.wv.goForward() } catch(e) {} });
  document.getElementById('reload').addEventListener('click', function(){ var t=activeTab(); if (t && t.wv) try { t.wv.reload() } catch(e) {} });
  openTab('about:blank', { newTab:true });
})();
</script></body></html>`

const SHELL_URL = 'data:text/html;charset=utf-8,' + encodeURIComponent(SHELL_HTML)

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

function withTimeout(p, ms, message) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(message || '操作超时')), ms))])
}

function notify() {
  const main = getMainWin && getMainWin()
  if (!main || main.isDestroyed()) return
  state().then((s) => { try { main.webContents.send('zz:browser:event', s) } catch {} }).catch(() => {})
}

function browserOpen() {
  return !!(browserWin && !browserWin.isDestroyed())
}

// 浏览器是最后手段：AI 调用浏览器工具时，先由用户在会话里确认是否允许使用。
function askUseBrowser({ action, url, taskId }) {
  const main = getMainWin && getMainWin()
  if (!main || main.isDestroyed()) return Promise.resolve(false)
  const requestId = crypto.randomBytes(8).toString('hex')
  return new Promise((resolve) => {
    const timer = setTimeout(() => { pendingConfirms.delete(requestId); resolve(false) }, 120000)
    pendingConfirms.set(requestId, { resolve, timer })
    try {
      main.webContents.send('zz:browser:confirm', {
        requestId,
        action: action || '浏览器操作',
        url: url || '',
        taskId: taskId || ''
      })
    } catch {
      clearTimeout(timer)
      pendingConfirms.delete(requestId)
      resolve(false)
    }
  })
}

async function ensureBrowser(opts = {}) {
  if (browserOpen()) return true
  const ok = await askUseBrowser(opts)
  if (!ok) {
    const e = new Error('用户未同意使用浏览器')
    e.denied = true
    throw e
  }
  await focusWindow(opts.taskId || ownerTaskId, { create: true })
  return true
}

// 内部兜底：浏览器必须已由用户确认打开；不在这里创建窗口
function requireBrowser() {
  if (browserOpen()) return
  const e = new Error('浏览器未开启')
  e.needUserConfirm = true
  throw e
}

function ensureWindow() {
  if (browserWin && !browserWin.isDestroyed()) return browserWin
  shellWait = null
  browserWin = new BrowserWindow({
    width: 1200,
    height: 840,
    minWidth: 640,
    minHeight: 480,
    show: false,
    title: 'zzwork 浏览器',
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      webviewTag: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })
  const wc = browserWin.webContents
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', (e) => e.preventDefault())
  // 只允许标签页挂载受控的持久 partition，并收紧 guest 权限
  wc.on('will-attach-webview', (e, prefs, params) => {
    delete prefs.preload
    prefs.nodeIntegration = false
    prefs.contextIsolation = true
    prefs.sandbox = true
    if (prefs.partition !== PARTITION) prefs.partition = PARTITION
    const src = String((params && params.src) || '')
    if (src && src !== 'about:blank' && !/^https?:/i.test(src)) e.preventDefault()
  })
  wc.on('did-attach-webview', (_e, guest) => {
    guest.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) shellOpen(url, true).catch(() => {})
      return { action: 'deny' }
    })
    const blockLocalNav = (ev, url) => {
      let proto = ''
      try { proto = new URL(url).protocol } catch {}
      if (proto === 'file:' || proto === 'javascript:' || proto === 'vbscript:') ev.preventDefault()
    }
    guest.on('will-navigate', blockLocalNav)
    guest.on('will-redirect', blockLocalNav)
    notify()
  })
  browserWin.on('closed', () => {
    browserWin = null
    shellWait = null
    notify()
  })
  wc.loadURL(SHELL_URL).catch(() => {})
  return browserWin
}

function showWindow({ inactive = true } = {}) {
  const w = ensureWindow()
  try {
    if (w.isMinimized()) w.restore()
    if (!w.isVisible()) {
      if (inactive) {
        w.showInactive()
        try { w.moveTop() } catch {}
      } else {
        w.show()
        w.focus()
      }
    } else if (!inactive) {
      w.show()
      w.focus()
    }
  } catch {}
  return w
}

async function shellEval(js) {
  requireBrowser()
  const w = ensureWindow()
  if (!shellWait) {
    shellWait = (async () => {
      for (let i = 0; i < 120; i++) {
        try {
          const ok = await w.webContents.executeJavaScript('!!(window.__zzb && window.__zzb.state)', true)
          if (ok) return true
        } catch {}
        await sleep(100)
      }
      throw new Error('浏览器界面加载失败')
    })()
  }
  await shellWait
  return w.webContents.executeJavaScript(js, true)
}

async function shellState() {
  try { return await shellEval('window.__zzb.state()') } catch { return { activeId: '', tabs: [] } }
}

async function shellOpen(url, newTab) {
  const r = await shellEval(`window.__zzb.open(${JSON.stringify(url)}, { newTab: ${newTab ? 'true' : 'false'} })`)
  return r || {}
}

async function shellTabs() {
  const st = await shellState()
  return Array.isArray(st && st.tabs) ? st.tabs : []
}

async function activeGuest() {
  requireBrowser()
  let id = 0
  try { id = Number(await shellEval('window.__zzb.activeWc()')) || 0 } catch (e) { if (e && e.needUserConfirm) throw e }
  if (!id) {
    // 没有标签页时补一个空白页
    try { await shellEval("window.__zzb.open('about:blank', { newTab: true })") } catch {}
    try { id = Number(await shellEval('window.__zzb.activeWc()')) || 0 } catch {}
  }
  const guest = id ? webContents.fromId(id) : null
  if (!guest || guest.isDestroyed()) throw new Error('浏览器标签页不可用，请重新打开')
  return guest
}

async function guestById(id) {
  const guest = Number(id) ? webContents.fromId(Number(id)) : null
  if (!guest || guest.isDestroyed()) return null
  return guest
}

async function waitGuestLoad(wcId) {
  const guest = await guestById(wcId)
  if (!guest) return
  if (!guest.isLoading()) { await sleep(SETTLE_MS); return }
  await new Promise((resolve) => {
    let done = false
    const fin = () => { if (done) return; done = true; try { guest.removeListener('did-stop-loading', fin); guest.removeListener('did-finish-load', fin) } catch {}; resolve() }
    guest.once('did-stop-loading', fin)
    guest.once('did-finish-load', fin)
    setTimeout(fin, LOAD_TIMEOUT)
  })
  await sleep(SETTLE_MS)
}

async function state() {
  const w = browserWin && !browserWin.isDestroyed() ? browserWin : null
  const st = w ? await shellState() : { activeId: '', tabs: [] }
  const tabs = Array.isArray(st && st.tabs) ? st.tabs : []
  const active = tabs.find((t) => t && t.active) || null
  const guest = active && active.wcId ? await guestById(active.wcId) : null
  let canGoBack = false, canGoForward = false
  try {
    if (guest && guest.navigationHistory) {
      canGoBack = guest.navigationHistory.canGoBack()
      canGoForward = guest.navigationHistory.canGoForward()
    }
  } catch {}
  return {
    visible: !!(w && w.isVisible()),
    url: guest ? guest.getURL() : (active ? active.url || '' : ''),
    title: guest ? guest.getTitle() : (active ? active.title || '' : ''),
    loading: guest ? guest.isLoading() : false,
    ownerTaskId,
    canGoBack,
    canGoForward,
    activeTabId: active ? active.id : '',
    tabs: tabs.map((t) => ({ id: t.id, title: t.title || '', url: t.url || '', active: !!t.active }))
  }
}

function normalizeUrl(raw) {
  let s = String(raw || '').trim()
  if (!s) throw new Error('缺少 url')
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s
  const u = new URL(s)
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只允许打开 http/https 网址')
  return u.toString()
}

async function loadUrlInTab(url, opts) {
  showWindow({ inactive: true })
  const info = await shellOpen(url, !!(opts && opts.newTab))
  await waitGuestLoad(info && info.wcId)
  return info || {}
}

// ---------- 页面读取 ----------
const SNAPSHOT_JS = `(() => {
  const MAX_EL = ${MAX_ELEMENTS};
  const REF = 'data-zzb-ref';
  const clean = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    let cs;
    try { cs = getComputedStyle(el) } catch (e) { return false }
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const docs = [];
  const collectDocs = (doc) => {
    if (!doc || docs.length >= 10) return;
    docs.push(doc);
    for (const f of doc.querySelectorAll('iframe')) {
      try { if (f.contentDocument) collectDocs(f.contentDocument) } catch (e) {}
    }
  };
  collectDocs(document);
  for (const d of docs) {
    for (const e of d.querySelectorAll('[' + REF + ']')) e.removeAttribute(REF);
  }
  const sel = 'a,button,input,textarea,select,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[contenteditable],[onclick],[tabindex]';
  const seen = new Set();
  const els = [];
  let scanned = 0;
  for (const d of docs) {
    for (const el of d.querySelectorAll(sel)) {
      if (++scanned > 2000 || els.length >= MAX_EL) break;
      if (seen.has(el) || !visible(el)) continue;
      if (el.tagName.toLowerCase() === 'input' && el.type === 'hidden') continue;
      seen.add(el);
      els.push(el);
    }
    if (scanned > 2000 || els.length >= MAX_EL) break;
  }
  const label = (el) => {
    const aria = el.getAttribute('aria-label') || '';
    const title = el.getAttribute('title') || '';
    const ph = el.getAttribute('placeholder') || '';
    const alt = el.getAttribute('alt') || '';
    const name = el.getAttribute('name') || '';
    const txt = clean(el.innerText || el.textContent || '').slice(0, 90);
    return clean(aria || title || ph || alt || txt || name || '');
  };
  const role = (el) => el.getAttribute('role') || el.tagName.toLowerCase();
  const items = els.map((el, i) => {
    const ref = 'e' + (i + 1);
    el.setAttribute(REF, ref);
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute('type') || '';
    const out = { ref, tag, role: role(el), name: label(el) };
    if (type) out.type = type;
    if (tag === 'a' && el.getAttribute('href')) {
      try {
        const u = new URL(el.href, location.href);
        out.href = (u.pathname + u.search).slice(0, 100);
      } catch (e) {}
    }
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const v = type === 'password' ? '' : String(el.value || '');
      if (v) out.value = v.slice(0, 120);
      if (el.disabled) out.disabled = true;
    }
    if (tag === 'select') out.options = [...el.options].slice(0, 20).map((o) => clean(o.textContent));
    if (el.isContentEditable) out.editable = true;
    if (el.checked !== undefined) out.checked = !!el.checked;
    return out;
  });
  const parts = [];
  let total = 0;
  const walk = (doc) => {
    const root = doc.body || doc.documentElement;
    if (!root) return;
    const tw = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = tw.nextNode())) {
      if (total > 6000) return;
      const t = clean(n.textContent);
      if (!t) continue;
      const p = n.parentElement;
      if (!p || !visible(p)) continue;
      const r = p.getBoundingClientRect();
      if (r.bottom < -240 || r.top > innerHeight + 480) continue;
      parts.push(t);
      total += t.length + 1;
    }
  };
  for (const d of docs) {
    if (total > 6000) break;
    walk(d);
  }
  let text = parts.join('\\n');
  if (text.length < 80) text = clean((document.body && document.body.innerText) || '').slice(0, 4000);
  return {
    url: location.href,
    title: document.title,
    scrollY: Math.round(scrollY || 0),
    scrollHeight: Math.round((document.documentElement && document.documentElement.scrollHeight) || 0),
    viewport: { w: innerWidth, h: innerHeight },
    text: text.slice(0, 6000),
    elements: items
  };
})()`

async function execOnGuest(js, timeout = 15000) {
  const guest = await activeGuest()
  return withTimeout(guest.executeJavaScript(js, true), timeout, '页面脚本执行超时')
}

async function snapshot() {
  const s = await execOnGuest(SNAPSHOT_JS)
  return s && typeof s === 'object' ? s : { url: '', title: '', text: '', elements: [] }
}

// ---------- 元素定位 ----------
function findJs(ref) {
  const r = JSON.stringify(String(ref || ''))
  return `(() => {
    const ref = ${r};
    const walk = (doc) => {
      if (!doc) return null;
      let el = null;
      try { el = doc.querySelector('[data-zzb-ref="' + ref + '"]') } catch (e) {}
      if (el) return el;
      for (const f of doc.querySelectorAll('iframe')) {
        try {
          const hit = walk(f.contentDocument);
          if (hit) return hit;
        } catch (e) {}
      }
      return null;
    };
    return walk(document);
  })()`
}

async function clickRef(ref) {
  const elExpr = findJs(ref)
  const pos = await execOnGuest(`(async () => {
    const el = ${elExpr};
    if (!el) return { error: '元素不存在或页面已变化，请重新 browser_snapshot' };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    await new Promise((r) => setTimeout(r, 90));
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height };
  })()`)
  if (!pos || pos.error) throw new Error((pos && pos.error) || '元素不存在')
  const guest = await activeGuest()
  if (pos.w < 1 || pos.h < 1) {
    await guest.executeJavaScript(`(() => { const el = ${elExpr}; if (el) el.click() })()`, true)
  } else {
    guest.sendInputEvent({ type: 'mouseMove', x: pos.x, y: pos.y })
    guest.sendInputEvent({ type: 'mouseDown', x: pos.x, y: pos.y, button: 'left', clickCount: 1 })
    guest.sendInputEvent({ type: 'mouseUp', x: pos.x, y: pos.y, button: 'left', clickCount: 1 })
  }
  await sleep(900)
}

async function typeRef(ref, text, submit) {
  const elExpr = findJs(ref)
  const prep = await execOnGuest(`(() => {
    const clean = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
    const el = ${elExpr};
    if (!el) return { error: '元素不存在或页面已变化，请重新 browser_snapshot' };
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' && el.type === 'file') return { error: '不支持文件上传' };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    el.focus();
    if (tag === 'select') {
      const want = ${JSON.stringify(String(text || ''))};
      const opt = [...el.options].find((o) => o.value === want || clean(o.textContent) === want || clean(o.label) === want);
      if (!opt) return { error: '下拉选项未找到：' + want, options: [...el.options].map((o) => clean(o.textContent)) };
      el.value = opt.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, tag, value: el.value, selected: true };
    }
    if (el.select) el.select();
    else if (el.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
    return { ok: true, tag, type: el.type || '', editable: !!el.isContentEditable };
  })()`)
  if (!prep || prep.error) throw new Error((prep && prep.error) || '无法定位输入框')
  if (prep.selected) return prep
  const guest = await activeGuest()
  if (text) guest.insertText(String(text))
  else {
    guest.sendInputEvent({ type: 'keyDown', keyCode: 'Delete' })
    guest.sendInputEvent({ type: 'keyUp', keyCode: 'Delete' })
  }
  await sleep(120)
  const value = await guest.executeJavaScript(`(() => {
    const el = ${elExpr};
    if (!el) return '';
    if (el.tagName.toLowerCase() === 'input' && el.type === 'password') return '';
    return String(el.value !== undefined ? el.value : (el.innerText || '')).slice(0, 300);
  })()`, true).catch(() => '')
  if (submit) {
    guest.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
    guest.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    await sleep(700)
  }
  return { ok: true, value }
}

const KEY_MAP = {
  enter: 'Enter', return: 'Enter', tab: 'Tab', escape: 'Escape', esc: 'Escape',
  backspace: 'Backspace', delete: 'Delete', del: 'Delete', space: 'Space',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown'
}
const MODS = new Set(['control', 'shift', 'alt', 'meta'])

async function pressKey(key, modifiers) {
  const raw = String(key || '').trim()
  if (!raw) throw new Error('缺少 key')
  const mapped = KEY_MAP[raw.toLowerCase()] || raw
  const mods = (Array.isArray(modifiers) ? modifiers : []).map((m) => String(m).toLowerCase())
    .filter((m) => MODS.has(m))
  const guest = await activeGuest()
  guest.sendInputEvent({ type: 'keyDown', keyCode: mapped, modifiers: mods.length ? mods : undefined })
  if (mapped.length === 1) {
    guest.sendInputEvent({ type: 'char', keyCode: mapped, modifiers: mods.length ? mods : undefined })
  }
  guest.sendInputEvent({ type: 'keyUp', keyCode: mapped, modifiers: mods.length ? mods : undefined })
  await sleep(250)
  return { ok: true, key: mapped }
}

async function scrollPage(direction, amount) {
  const dir = String(direction || 'down').toLowerCase() === 'up' ? -1 : 1
  const px = Math.max(40, Math.min(4000, Number(amount) || 600))
  const guest = await activeGuest()
  let size = { w: 1200, h: 800 }
  try { size = await guest.executeJavaScript('({ w: innerWidth, h: innerHeight })', true) } catch {}
  const x = Math.max(1, Math.round((size.w || 1200) / 2))
  const y = Math.max(1, Math.round((size.h || 800) / 2))
  const before = await guest.executeJavaScript('scrollY', true).catch(() => 0)
  try {
    guest.sendInputEvent({ type: 'mouseWheel', x, y, deltaX: 0, deltaY: dir * px, canScroll: true })
  } catch {}
  await sleep(300)
  const after = await guest.executeJavaScript('scrollY', true).catch(() => before)
  if (Math.abs(Number(after) - Number(before)) < 2) {
    await guest.executeJavaScript(`(() => {
      const delta = ${dir * px};
      let n = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      while (n && n !== document.body && n !== document.documentElement) {
        if (n.scrollHeight > n.clientHeight + 4 && n.clientHeight > 0) { n.scrollBy(0, delta); return }
        n = n.parentElement;
      }
      window.scrollBy(0, delta);
    })()`, true)
    await sleep(350)
  }
  return { ok: true, direction: dir > 0 ? 'down' : 'up', amount: px }
}

function screenshotDir() {
  try {
    const task = ownerTaskId ? getStore().getTask(ownerTaskId) : null
    const p = task && task.path ? String(task.path) : ''
    // 截图是给用户查看的产物：直接放在会话/任务目录下，不塞进隐藏的 .zzwork
    if (p && !/^ssh:\/\//i.test(p) && !/^\\\\wsl/i.test(p)) return p
  } catch {}
  return path.join(app.getPath('userData'), 'browser-shots')
}

async function screenshot() {
  const guest = await activeGuest()
  const img = await guest.capturePage()
  const buf = img.toPNG()
  const dir = screenshotDir()
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  let file = path.join(dir, 'browser-shot-' + Date.now() + '.png')
  try { fs.writeFileSync(file, buf) } catch { file = path.join(os.tmpdir(), 'zzwork-browser-shot.png'); fs.writeFileSync(file, buf) }
  const size = img.getSize()
  return { ok: true, path: file, base64: buf.toString('base64'), width: size.width, height: size.height }
}

async function back() {
  const guest = await activeGuest()
  try { if (guest.navigationHistory && guest.navigationHistory.canGoBack()) guest.navigationHistory.goBack() } catch {}
  await sleep(800)
  return { ok: true, ...(await state()) }
}

async function forward() {
  const guest = await activeGuest()
  try { if (guest.navigationHistory && guest.navigationHistory.canGoForward()) guest.navigationHistory.goForward() } catch {}
  await sleep(800)
  return { ok: true, ...(await state()) }
}

async function reload() {
  const guest = await activeGuest()
  await guest.reload()
  await sleep(SETTLE_MS)
  return { ok: true, ...(await state()) }
}

async function focusWindow(taskId, opts = {}) {
  // 只有用户点击标题栏按钮才允许创建浏览器；AI 的 browser_focus 只能聚焦已打开的窗口
  if (!browserOpen() && opts.create === false) requireBrowser()
  const w = ensureWindow()
  if (taskId) ownerTaskId = String(taskId)
  await shellEval('window.__zzb.state()')
  try { w.show(); w.focus() } catch {}
  notify()
  return { ok: true, ...(await state()) }
}

async function actionOpen(body) {
  requireBrowser()
  const url = normalizeUrl(body && body.url)
  showWindow({ inactive: true })
  ownerTaskId = String((body && body.taskId) || ownerTaskId || '')
  const info = await loadUrlInTab(url, { newTab: !!(body && body.newTab) })
  const snap = body && body.snapshot === false ? null : await snapshot().catch(() => null)
  return { ok: true, tab: info, ...(await state()), snapshot: snap }
}

async function actionSnapshot() {
  const snap = await snapshot()
  return { ok: true, ...(await state()), snapshot: snap }
}

async function actionTabs() {
  requireBrowser()
  showWindow({ inactive: true })
  return { ok: true, ...(await state()) }
}

async function actionNewTab(body) {
  requireBrowser()
  showWindow({ inactive: true })
  const raw = String((body && body.url) || '').trim()
  const url = !raw || raw === 'about:blank' ? 'about:blank' : normalizeUrl(raw)
  const info = await loadUrlInTab(url, { newTab: true })
  const snap = await snapshot().catch(() => null)
  return { ok: true, tab: info, ...(await state()), snapshot: snap }
}

async function actionSwitchTab(body) {
  requireBrowser()
  const id = String((body && body.id) || '')
  if (!id) throw new Error('缺少标签页 id')
  const r = await shellEval(`window.__zzb.activate(${JSON.stringify(id)})`)
  if (!r) throw new Error('标签页不存在：' + id)
  try { await waitGuestLoad(r.wcId) } catch {}
  const snap = await snapshot().catch(() => null)
  return { ok: true, tab: r, ...(await state()), snapshot: snap }
}

async function actionCloseTab(body) {
  requireBrowser()
  const id = String((body && body.id) || '')
  if (!id) throw new Error('缺少标签页 id')
  const ok = await shellEval(`window.__zzb.close(${JSON.stringify(id)})`)
  if (!ok) throw new Error('标签页不存在：' + id)
  const snap = await snapshot().catch(() => null)
  return { ok: true, ...(await state()), snapshot: snap }
}

// ---------- 本机 HTTP 接口（MCP 子进程通过它转发动作） ----------
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > 2 * 1024 * 1024) { reject(new Error('请求体过大')); try { req.destroy() } catch {}; return }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { reject(new Error('请求体不是合法 JSON')) }
    })
    req.on('error', reject)
  })
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

function enqueue(fn) {
  const p = queue.then(fn, fn)
  queue = p.catch(() => {})
  return p
}

const ACTION_LABELS = {
  '/open': '打开网页',
  '/snapshot': '读取网页内容',
  '/tabs': '查看浏览器标签页',
  '/tab/new': '新建标签页',
  '/tab/switch': '切换标签页',
  '/tab/close': '关闭标签页',
  '/click': '点击网页元素',
  '/type': '填写网页内容',
  '/press': '操作网页',
  '/scroll': '滚动网页',
  '/screenshot': '截取网页',
  '/back': '网页后退',
  '/forward': '网页前进',
  '/reload': '刷新网页',
  '/focus': '显示浏览器',
  '/wait': '等待网页'
}

async function route(pathname, body, taskId) {
  if (taskId) ownerTaskId = String(taskId)
  // 除查询状态外，所有浏览器操作都先征得用户同意；用户拒绝则整个操作不执行
  if (pathname !== '/state') {
    await ensureBrowser({
      action: ACTION_LABELS[pathname] || '浏览器操作',
      url: body && body.url,
      taskId
    })
  }
  switch (pathname) {
    case '/state': return { ok: true, ...(await state()) }
    case '/open': return actionOpen(body)
    case '/snapshot': return actionSnapshot()
    case '/tabs': return actionTabs()
    case '/tab/new': return actionNewTab(body)
    case '/tab/switch': return actionSwitchTab(body)
    case '/tab/close': return actionCloseTab(body)
    case '/click': await clickRef(body.ref); return { ok: true, ...(await state()) }
    case '/type': {
      const r = await typeRef(body.ref, body.text, !!body.submit)
      return { ok: true, ...(await state()), result: r }
    }
    case '/press': await pressKey(body.key, body.modifiers); return { ok: true, ...(await state()) }
    case '/scroll': await scrollPage(body.direction, body.amount); return { ok: true, ...(await state()) }
    case '/screenshot': return screenshot()
    case '/back': return back()
    case '/forward': return forward()
    case '/reload': return reload()
    case '/focus': return focusWindow(ownerTaskId, { create: false })
    case '/wait': {
      const ms = Math.max(0, Math.min(30000, Number(body.ms) || 1000))
      await sleep(ms)
      return { ok: true, ...(await state()) }
    }
    default: throw new Error('未知接口：' + pathname)
  }
}

function startServer() {
  if (server) return
  token = crypto.randomBytes(24).toString('hex')
  server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (u.pathname === '/health') {
      const m = getMainWin && getMainWin()
      return sendJson(res, 200, { ok: true, app: !!(m && !m.isDestroyed()) })
    }
    if (req.headers.authorization !== 'Bearer ' + token) return sendJson(res, 401, { ok: false, error: 'unauthorized' })
    readJson(req).then((body) => {
      const taskId = String(req.headers['x-zzwork-task'] || (body && body.taskId) || '')
      return enqueue(() => route(u.pathname, body || {}, taskId))
    }).then((r) => {
      sendJson(res, 200, { ...(r || {}), ok: r && r.ok !== false })
    }).catch((e) => {
      sendJson(res, 200, {
        ok: false,
        error: (e && e.message) || String(e),
        needUserConfirm: !!(e && e.needUserConfirm),
        denied: !!(e && e.denied)
      })
    })
  })
  server.on('error', (e) => console.error('[zzwork] 浏览器服务异常：' + e.message))
  server.listen(0, '127.0.0.1', () => {
    baseUrl = 'http://127.0.0.1:' + server.address().port
    if (process.env.ZZWORK_BROWSER_DEBUG) console.log('[zzwork-browser]', baseUrl, token)
  })
}

function mcpScriptPath() {
  const candidates = [
    path.join(__dirname, 'browserMcp.js'),
    path.join(app.getAppPath(), 'out', 'main', 'browserMcp.js'),
    path.join(process.resourcesPath || '', 'app.asar', 'out', 'main', 'browserMcp.js')
  ]
  const src = candidates.find((p) => { try { return fs.existsSync(p) } catch { return false } })
  if (!src) return ''
  try {
    const dest = path.join(app.getPath('userData'), 'browser-mcp.js')
    const content = fs.readFileSync(src)
    let same = false
    try { same = fs.readFileSync(dest).equals(content) } catch {}
    if (!same) fs.writeFileSync(dest, content)
    return dest
  } catch {
    return src
  }
}

function mcpConfig(task) {
  if (!baseUrl || !token || !task || !task.id) return null
  const script = mcpScriptPath()
  if (!script) return null
  return {
    name: 'zzwork-browser',
    command: process.execPath,
    args: [script],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      ZZWORK_BROWSER_URL: baseUrl,
      ZZWORK_BROWSER_TOKEN: token,
      ZZWORK_BROWSER_TASK_ID: String(task.id)
    }
  }
}

function register(ipcMain, getWin) {
  getMainWin = typeof getWin === 'function' ? getWin : () => null
  ipcMain.handle('zz:browser:state', () => state())
  ipcMain.handle('zz:browser:focus', (_e, p) => focusWindow(p && p.taskId, { create: true }))
  ipcMain.handle('zz:browser:confirmResult', (_e, p) => {
    const requestId = String((p && p.requestId) || '')
    const rec = requestId ? pendingConfirms.get(requestId) : null
    if (!rec) return false
    pendingConfirms.delete(requestId)
    try { clearTimeout(rec.timer) } catch {}
    rec.resolve(!!(p && p.allow))
    return true
  })
  ipcMain.handle('zz:browser:close', () => {
    if (browserWin && !browserWin.isDestroyed()) browserWin.close()
    return true
  })
}

function start() { startServer() }

function stop() {
  try { if (server) server.close() } catch {}
  server = null
  baseUrl = ''
  token = ''
  if (browserWin && !browserWin.isDestroyed()) { try { browserWin.destroy() } catch {} }
  browserWin = null
  shellWait = null
}

module.exports = {
  register, start, stop, mcpConfig, state,
  actionOpen, actionSnapshot, clickRef, typeRef, pressKey, scrollPage, screenshot,
  back, forward, reload, focusWindow
}
