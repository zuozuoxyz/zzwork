// 认证对话框：在一个模态里跑「执行体经 Skill 完成认证」的 AI 对话。
// 连接结束（done）自动关闭；手动关闭时停止仍在运行的回合并释放连接锁；关闭后回调刷新信息源。
import { invoke, chat as chatApi, onChatEvent } from '../lib/api.js'
import { esc, ic, refreshIcons } from '../lib/ui.js'
import { renderMarkdown, highlightIn, bindMarkdownClicks } from './markdown.js'

// opts: { title, taskId, sessionId, sourceId, start()->Promise<{runId}>, onClose(result) }
export function openAuthDialog(opts) {
  const { title = '连接', taskId, sessionId, sourceId = '', start, onClose } = opts || {}

  return new Promise((resolve) => {
    const host = document.getElementById('modal-host')
    if (!host) { resolve(null); return }

    const mask = document.createElement('div')
    mask.className = 'zz-modal-mask'
    mask.innerHTML = `<div class="zz-authdlg" role="dialog" aria-label="${esc(title)}">
      <div class="ahd">
        <span class="adot"></span>
        <span class="at">${esc(title)}</span>
        <span class="astate" id="authState">正在连接…</span>
        <span class="sp"></span>
        <button class="ib" data-act="close" title="关闭">${ic('x', 14)}</button>
      </div>
      <div class="abody" id="authBody">
        <div class="aempty"><span class="aspin"></span>正在通过 AI 会话完成认证，请稍候…</div>
      </div>
      <div class="adfoot">
        <input class="ainput" id="authInput" type="text" placeholder="如需补充信息，输入后回车（可选）" autocomplete="off" spellcheck="false">
        <button class="btn sm" data-act="send">发送</button>
      </div>
    </div>`
    host.appendChild(mask)

    const body = mask.querySelector('#authBody')
    const stateEl = mask.querySelector('#authState')
    const inputEl = mask.querySelector('#authInput')

    let runId = ''
    let running = false
    let closed = false
    let cur = null
    let renderTimer = null

    const scrollBottom = () => { body.scrollTop = body.scrollHeight }
    const clearEmpty = () => { const e = body.querySelector('.aempty'); if (e) e.remove() }
    const setState = (t) => { if (stateEl) stateEl.textContent = t }

    function ensureCur() {
      if (cur) return cur
      clearEmpty()
      const wrap = document.createElement('div')
      wrap.className = 'amsg a'
      wrap.innerHTML = '<div class="athink"><span class="aspin"></span><span class="ahttxt">思考中…</span></div><div class="atext"></div>'
      body.appendChild(wrap)
      cur = { wrap, textEl: wrap.querySelector('.atext'), thinkEl: wrap.querySelector('.athink'), text: '' }
      scrollBottom()
      return cur
    }

    function renderCur() {
      renderTimer = null
      if (!cur || !cur.textEl) return
      cur.textEl.innerHTML = renderMarkdown(cur.text)
      highlightIn(cur.textEl)
      bindMarkdownClicks(cur.textEl)
      scrollBottom()
    }
    const scheduleRender = () => { if (!renderTimer) renderTimer = setTimeout(renderCur, 50) }

    function appendUser(text) {
      clearEmpty()
      const wrap = document.createElement('div')
      wrap.className = 'amsg u'
      wrap.textContent = text
      body.appendChild(wrap)
      scrollBottom()
    }

    function pushDelta(t) {
      if (!t) return
      running = true
      const c = ensureCur()
      if (c.thinkEl) c.thinkEl.style.display = 'none'
      c.text += t
      scheduleRender()
    }

    function pushThinking() {
      running = true
      const c = ensureCur()
      if (!c.text && c.thinkEl) { c.thinkEl.style.display = '' }
    }

    function setStep(name) {
      running = true
      const c = ensureCur()
      if (c.thinkEl) {
        c.thinkEl.style.display = ''
        const tt = c.thinkEl.querySelector('.ahttxt')
        if (tt) tt.textContent = name ? ('运行：' + name) : '思考中…'
      }
    }

    function askCard(ev) {
      running = true
      cur = null // 后续增量另起气泡
      clearEmpty()
      const meta = ev.input || {}
      const qs = Array.isArray(meta.questions) ? meta.questions : []
      const qhtml = qs.map((q, qi) => {
        const opts = Array.isArray(q.options) ? q.options : []
        const multi = !!q.multiSelect
        const optHtml = opts.map((o) => {
          const label = String(o.label || '')
          const desc = String(o.description || '')
          return `<button type="button" class="qopt" data-qopt data-o="${esc(label)}"><span class="olabel">${esc(label)}</span>${desc ? `<span class="odesc">${esc(desc)}</span>` : ''}</button>`
        }).join('')
        return `<div class="aq" data-qi="${qi}" data-qtext="${esc(q.question || '')}" data-multi="${multi ? '1' : ''}">
          <div class="qq">${esc(q.question || '')}${multi ? '<span class="qmulti">可多选</span>' : ''}</div>
          <div class="qopts">${optHtml}</div>
          <input class="qother" type="text" placeholder="其他（可输入自定义回答）">
        </div>`
      }).join('')
      const wrap = document.createElement('div')
      wrap.className = 'amsg a'
      wrap.innerHTML = `<div class="askcard" data-ask="${esc(ev.requestId || '')}" data-run="${esc(ev.runId || runId || '')}">
        <div class="ahead">${ic('help-circle', 13)} AI 想向你确认</div>
        ${qhtml}
        <div class="afoot"><button class="btn sm primary" data-ask-submit>提交</button></div>
      </div>`
      body.appendChild(wrap)
      refreshIcons()
      cur = null
      const card = wrap.querySelector('.askcard')

      card.addEventListener('click', (e) => {
        const opt = e.target.closest('[data-qopt]')
        if (opt) {
          const aq = opt.closest('.aq')
          if (aq.getAttribute('data-multi') === '1') opt.classList.toggle('on')
          else aq.querySelectorAll('[data-qopt]').forEach((b) => b.classList.toggle('on', b === opt))
          return
        }
        const sub = e.target.closest('[data-ask-submit]')
        if (sub) submitAsk(card, sub)
      })
      scrollBottom()
    }

    async function submitAsk(card, btn) {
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
        if (!ok) { btn.disabled = false; setState('提问已失效'); return }
        card.querySelectorAll('[data-qopt], .qother').forEach((el) => { el.setAttribute('disabled', ''); el.disabled = true })
        const foot = card.querySelector('.afoot')
        if (foot) foot.innerHTML = `<span class="fdone">${ic('check', 12)} 已回答</span>`
        refreshIcons()
        setState('认证中…')
      } catch { btn.disabled = false }
    }

    let retryEl = null
    const clearRetry = () => { if (retryEl) { try { retryEl.remove() } catch {} retryEl = null } }

    // 回合结束后核实是否「真的连上」——而不是只看回合有没有结束：
    // glab 等交互式认证会在未连接时就结束回合，若只看 done 会自动误关。
    async function verifyConnected() {
      if (!sourceId) return true // 无信息源上下文：沿用旧行为（回合结束即关闭）
      try {
        const list = await invoke('proactive', 'sources')
        const s = Array.isArray(list) ? list.find((x) => x.id === sourceId) : null
        return !!(s && s.connected)
      } catch { return false }
    }

    function showRetry(msg) {
      if (closed) return
      clearRetry()
      const wrap = document.createElement('div')
      wrap.className = 'aretry'
      wrap.innerHTML = `<div class="artext">${esc(msg)}</div>
        <button class="btn sm pri" data-retry>重试认证</button>`
      body.appendChild(wrap)
      retryEl = wrap
      refreshIcons()
      wrap.querySelector('[data-retry]').addEventListener('click', () => { clearRetry(); beginConnect() })
      scrollBottom()
    }

    async function onDone(ev) {
      running = false
      cur = null
      const err = (ev && ev.error) || ''
      const connected = await verifyConnected()
      if (closed) return
      if (connected) {
        // 确认已连接：正常关闭
        setState('已连接')
        setTimeout(() => close({ ok: true }), 350)
        return
      }
      // 未连接（多为交互式认证尚未做完）：保持打开，允许继续对话补充信息或重试。
      setState(err ? '认证未完成' : '未连接')
      showRetry(err
        ? ('认证未完成：' + err + '。可在下方继续补充信息，或点「重试认证」重新检测。')
        : '尚未连接成功。若需补充信息（如 token / 授权），在下方输入后回车；完成后点「重试认证」重新检测。')
    }

    function handle(ev) {
      if (!ev || ev.taskId !== taskId) return
      if (ev.sessionId && sessionId && ev.sessionId !== sessionId) return
      const t = ev.type
      if (t === 'delta') pushDelta(ev.text)
      else if (t === 'thinking') pushThinking()
      else if (t === 'step') setStep(ev.step && ev.step.name)
      else if (t === 'ask') askCard(ev)
      else if (t === 'reset') { if (cur) { cur.text = ''; scheduleRender() } }
      else if (t === 'done') onDone(ev)
    }

    const off = onChatEvent(handle)

    const close = (result) => {
      if (closed) return
      closed = true
      try { off && off() } catch {}
      document.removeEventListener('keydown', onKey, true)
      if (renderTimer) { clearTimeout(renderTimer); renderTimer = null }
      // 手动关闭时停止仍在运行的认证回合并释放连接锁；正常结束则无实际影响。
      try { invoke('proactive', 'connectCancel', { sourceId, runId: running ? runId : '' }) } catch {}
      mask.remove()
      try { onClose && onClose(result) } catch {}
      resolve(result)
    }

    const doSend = async () => {
      const text = String(inputEl.value || '').trim()
      if (!text) return
      inputEl.value = ''
      appendUser(text)
      try {
        if (running && runId) {
          const r = await chatApi('inject', { runId, text })
          if (!r || !r.injected) {
            const s = await chatApi('send', { taskId, sessionId, text })
            if (s && s.runId) { runId = s.runId; running = true }
          }
        } else {
          const s = await chatApi('send', { taskId, sessionId, text })
          if (s && s.runId) { runId = s.runId; running = true }
        }
      } catch {}
    }

    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close({ ok: false, canceled: true }) }
    }
    document.addEventListener('keydown', onKey, true)
    mask.querySelector('[data-act="close"]').addEventListener('click', () => close({ ok: false, canceled: true }))
    mask.querySelector('[data-act="send"]').addEventListener('click', doSend)
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); doSend() }
    })

    // 启动（或重试）认证回合：订阅就绪后再启动，避免错过早期流。
    async function beginConnect() {
      clearRetry()
      clearEmpty()
      setState('认证中…')
      try {
        const r = await (typeof start === 'function' ? start() : null)
        runId = (r && r.runId) || ''
        running = true
        setState('认证中…')
        if (closed) {
          try { chatApi('stop', { runId }); } catch {}
          try { invoke('proactive', 'connectCancel', { sourceId, runId }) } catch {}
        }
      } catch (e) {
        running = false
        setState('连接启动失败')
        showRetry('连接启动失败：' + (e && e.message ? e.message : e))
      }
    }
    Promise.resolve().then(beginConnect)
  })
}
