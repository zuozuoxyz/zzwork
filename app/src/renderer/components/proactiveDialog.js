// 主动任务弹框：在模态里查看待办方案（摘要/核实/解决步骤），并可继续对话打磨、确认执行/忽略。
// 与「项目任务」完全解耦：不切换应用视图，执行流也在本弹框内实时展示。
import { invoke, chat as chatApi, onChatEvent } from '../lib/api.js'
import { esc, ic, refreshIcons } from '../lib/ui.js'
import { renderMarkdown, highlightIn, bindMarkdownClicks } from './markdown.js'

const proInvoke = (method, payload) => invoke('proactive', method, payload || {})

// opts: { item: { id, name, source, summary, steps[], verify, status, decision }, onChanged(), autoExec }
export function openProactiveDialog(opts) {
  const { item, onChanged, autoExec = false } = opts || {}
  if (!item || !item.id) return Promise.resolve(null)
  const taskId = item.id

  return new Promise((resolve) => {
    const host = document.getElementById('modal-host')
    if (!host) { resolve(null); return }

    const steps = Array.isArray(item.steps) ? item.steps : []
    const planHtml = (item.summary || item.verify || steps.length)
      ? `<div class="proplan">
          ${item.summary ? `<div class="ppsum">${esc(item.summary)}</div>` : ''}
          ${item.verify ? `<div class="ppver">${ic('shield-check', 12)}<span>已核实：${esc(item.verify)}</span></div>` : ''}
          ${steps.length ? `<div class="ppstept">解决步骤</div><ol class="ppsteps">${steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}
        </div>`
      : ''

    const done = item.status === 'done'
    const dec = item.decision || ''
    const decided = dec === 'adopt' || dec === 'adopt_edited' || dec === 'ignore'
    const initState = done ? '已完成' : (decided ? (dec === 'ignore' ? '已忽略' : '已采纳') : '待确认')
    const actsHtml = (!decided && !done)
      ? `<span class="pdacts" id="pdActs">
          <button class="btn sm primary" data-act="exec">执行</button>
          <button class="btn sm" data-act="ignore">忽略</button>
        </span>`
      : (done ? '<span class="pdhint done">已完成</span>' : `<span class="pdhint">${dec === 'ignore' ? '已忽略' : '已采纳'}</span>`)

    const mask = document.createElement('div')
    mask.className = 'zz-modal-mask'
    mask.innerHTML = `<div class="zz-authdlg zz-prodlg" role="dialog" aria-label="${esc(item.name)}">
      <div class="ahd">
        <span class="adot"></span>
        <span class="at">${esc(item.name)}</span>
        <span class="astate" id="pdState">${esc(initState)}</span>
        <span class="sp"></span>
        <button class="ib" data-act="close" title="关闭">${ic('x', 14)}</button>
      </div>
      ${planHtml}
      <div class="abody" id="pdBody">
        <div class="aempty"><span class="aspin"></span>正在载入对话…</div>
      </div>
      <div class="adfoot">
        <input class="ainput" id="pdInput" type="text" placeholder="和模型聊聊，调整方案后回车（可选）" autocomplete="off" spellcheck="false">
        <button class="btn sm" data-act="send">发送</button>
        ${actsHtml}
      </div>
    </div>`
    host.appendChild(mask)
    refreshIcons()

    const body = mask.querySelector('#pdBody')
    const stateEl = mask.querySelector('#pdState')
    const inputEl = mask.querySelector('#pdInput')

    let sessionId = ''
    let runId = ''
    let running = false
    let executing = false
    let closed = false
    let cur = null
    let renderTimer = null
    let hasContent = false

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
      hasContent = true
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
      hasContent = true
      scrollBottom()
    }
    function appendAssistant(md) {
      if (!String(md || '').trim()) return
      clearEmpty()
      const wrap = document.createElement('div')
      wrap.className = 'amsg a'
      const t = document.createElement('div')
      t.className = 'atext'
      t.innerHTML = renderMarkdown(md || '')
      highlightIn(t)
      bindMarkdownClicks(t)
      wrap.appendChild(t)
      body.appendChild(wrap)
      hasContent = true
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
      if (!c.text && c.thinkEl) c.thinkEl.style.display = ''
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
      hasContent = true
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
        setState('思考中…')
      } catch { btn.disabled = false }
    }

    function handle(ev) {
      if (!ev || ev.taskId !== taskId) return
      if (sessionId && ev.sessionId && ev.sessionId !== sessionId) return
      const t = ev.type
      if (t === 'delta') pushDelta(ev.text)
      else if (t === 'thinking') pushThinking()
      else if (t === 'step') setStep(ev.step && ev.step.name)
      else if (t === 'ask') askCard(ev)
      else if (t === 'reset') { if (cur) { cur.text = ''; scheduleRender() } }
      else if (t === 'done') onDone(ev)
    }

    function onDone(ev) {
      running = false
      runId = ''
      cur = null
      const err = (ev && ev.error) || ''
      if (closed) return
      if (executing) {
        executing = false
        setState(err ? '执行失败' : '已完成')
        const acts = mask.querySelector('#pdActs')
        if (acts) acts.innerHTML = err ? '<span class="pdhint err">执行失败</span>' : '<span class="pdhint done">已完成</span>'
      } else {
        setState(err ? ('出错：' + err) : '就绪')
      }
      try { onChanged && onChanged() } catch {}
    }

    const off = onChatEvent(handle)

    const close = (result) => {
      if (closed) return
      closed = true
      try { off && off() } catch {}
      document.removeEventListener('keydown', onKey, true)
      if (renderTimer) { clearTimeout(renderTimer); renderTimer = null }
      // 不中止仍在跑的执行回合：关闭弹框后执行继续在后台进行，结果写入会话。
      mask.remove()
      resolve(result || null)
    }

    const doSend = async () => {
      const text = String(inputEl.value || '').trim()
      if (!text) return
      inputEl.value = ''
      appendUser(text)
      try {
        if (running && runId) {
          const r = await chatApi('inject', { taskId, sessionId, runId, text })
          if (!r || !r.injected) {
            const s = await chatApi('send', { taskId, sessionId, text })
            if (s && s.runId) { runId = s.runId; running = true }
          }
        } else {
          const s = await chatApi('send', { taskId, sessionId, text })
          if (s && s.runId) { runId = s.runId; running = true }
        }
      } catch (e) {
        appendAssistant('发送失败：' + (e && e.message ? e.message : e))
      }
    }

    async function doExec() {
      if (executing) return
      executing = true
      running = true
      setState('执行中…')
      const acts = mask.querySelector('#pdActs')
      if (acts) acts.innerHTML = '<span class="pdhint">执行中，结果会显示在上方对话里…</span>'
      try {
        const r = await proInvoke('execute', { taskId })
        if (r && r.runId) runId = r.runId
      } catch (e) {
        executing = false
        running = false
        setState('执行失败')
        if (acts) acts.innerHTML = '<button class="btn sm primary" data-act="exec">重试执行</button>'
        appendAssistant('执行失败：' + (e && e.message ? e.message : e))
      }
    }

    async function doIgnore() {
      try {
        await proInvoke('decide', { taskId, decision: 'ignore' })
        try { onChanged && onChanged() } catch {}
        close({ ignored: true })
      } catch (e) {
        setState('忽略失败')
        appendAssistant('忽略失败：' + (e && e.message ? e.message : e))
      }
    }

    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close({ canceled: true }) } }
    document.addEventListener('keydown', onKey, true)
    mask.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]')
      if (!b) return
      const act = b.getAttribute('data-act')
      if (act === 'close') close({ canceled: true })
      else if (act === 'send') doSend()
      else if (act === 'exec') doExec()
      else if (act === 'ignore') doIgnore()
    })
    mask.addEventListener('mousedown', (e) => { if (e.target === mask) close({ canceled: true }) })
    inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSend() } })

    // 预加载历史对话，再按需自动执行
    ;(async () => {
      try {
        const r = await chatApi('init', { taskId })
        sessionId = (r && r.session && r.session.id) || ''
        const msgs = (r && r.messages) || []
        clearEmpty()
        for (const m of msgs) {
          const kind = m.kind || ''
          if (kind === 'aux') continue
          const content = String(m.content || '')
          if (!content.trim()) continue
          if (m.role === 'user') appendUser(content)
          else appendAssistant(content)
        }
        if (r && r.live && r.live.runId) {
          runId = r.live.runId
          running = true
          if (r.live.content) {
            const c = ensureCur()
            if (c.thinkEl) c.thinkEl.style.display = 'none'
            c.text = String(r.live.content)
            renderCur()
          }
        }
        if (!hasContent) body.innerHTML = '<div class="aempty">暂无对话。可在下方输入，和模型确认或调整方案；确认后点「执行」。</div>'
        scrollBottom()
      } catch {
        body.innerHTML = '<div class="aempty">对话载入失败（不影响执行/忽略）。</div>'
      }
      if (autoExec && !closed) doExec()
    })()
  })
}
