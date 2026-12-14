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
    const planHtml = (item.summary || item.verify || steps.length || item.judged)
      ? `<div class="proplan">
          ${item.summary ? `<div class="ppsum">${esc(item.summary)}</div>` : ''}
          ${item.verify ? `<div class="ppver">${ic('shield-check', 12)}<span>核实依据：${esc(item.verify)}</span></div>` : ''}
          ${steps.length ? `<div class="ppstept">执行动作</div><ol class="ppsteps">${steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}
        </div>`
      : ''

    const done = item.status === 'done' || item.bucket === 'done'
    const dec = item.decision || ''
    const ignored = item.bucket === 'ignored'
    const decided = ignored || dec === 'adopt' || dec === 'adopt_edited' || dec === 'ignore'
    const execRunning = !!item.executing
    const initState = execRunning ? '执行中…' : (done ? '已完成' : (ignored || dec === 'ignore' ? '已忽略' : (decided ? '已采纳' : '待确认')))
    const canExec = !done && !execRunning && (!decided || !!item.executeError)
    const actsHtml = execRunning
      ? `<span class="pdacts" id="pdActs">
          <button class="btn sm primary" data-act="exec" disabled>执行中</button>
          <button class="btn sm" data-act="ignore">忽略</button>
        </span>`
      : canExec
        ? `<span class="pdacts" id="pdActs">
          <button class="btn sm primary" data-act="exec">${item.executeError ? '重试执行' : '执行'}</button>
          <button class="btn sm" data-act="ignore">忽略</button>
        </span>`
        : (done ? '<span class="pdhint done">已完成</span>' : `<span class="pdhint">${dec === 'ignore' || ignored ? '已忽略' : '已采纳'}</span>`)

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
        <input class="ainput" id="pdInput" type="text" placeholder="可继续追问或调整执行动作后回车（可选）" autocomplete="off" spellcheck="false">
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
    let running = !!item.executing
    let executing = !!item.executing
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

    // 用户在弹框里追问时，不希望模型继续回核实用的 JSON；引导它用自然语言 + 动作列表回答。
    const REFINE_PREFIX = '你现在是在和用户确认这个主动待办的处理方案'
    function refinePrompt(text) {
      return REFINE_PREFIX + '。请用简洁中文回答，不要输出核实用的 JSON（不要输出 {"decision":...}）。\n' +
        '如果用户要求调整动作，请在回答最后用「动作：」开头逐行列出最终动作（每条一行，最多 6 条），例如：动作：给张三回复「收到」。\n' +
        '动作没变就不用列；不要把动作写成 JSON。\n' +
        '用户说：' + text
    }
    function userTextOf(content) {
      const s = String(content || '')
      if (s.startsWith(REFINE_PREFIX)) {
        const i = s.lastIndexOf('用户说：')
        if (i >= 0) return s.slice(i + '用户说：'.length).trim()
      }
      return s
    }
    function parsePlanJson(text) {
      const s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
      const a = s.indexOf('{'), b = s.lastIndexOf('}')
      if (a < 0 || b <= a) return null
      try {
        const j = JSON.parse(s.slice(a, b + 1))
        const actions = Array.isArray(j.actions) ? j.actions.map((x) => String(x || '').trim()).filter(Boolean) : []
        const decision = String(j.decision || '').toLowerCase()
        if (!actions.length) {
          if (decision === 'drop' || decision === 'no_action' || decision === 'noaction') {
            return { actions: [], drop: true, reason: String(j.reason || ''), evidence: String(j.evidence || '') }
          }
          return null
        }
        return { actions, reason: String(j.reason || ''), evidence: String(j.evidence || '') }
      } catch { return null }
    }
    function planActionsHtml(actions, reason) {
      return `<div class="ajson"><div class="ajt">建议动作</div><ol class="ajlist">${actions.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>${reason ? `<div class="ajr">${esc(reason)}</div>` : ''}</div>`
    }
    // 模型按「动作：xxx」逐行列动作；把这些行从正文里剥出来，正文照常显示，动作单独成列表
    function parseActionLines(text) {
      const actions = []
      const kept = []
      for (const line of String(text || '').split(/\r?\n/)) {
        const m = line.match(/^\s*动作[:：]\s*(.+?)\s*$/)
        if (m && m[1]) actions.push(m[1])
        else kept.push(line)
      }
      return { actions: actions.filter(Boolean).slice(0, 8), text: kept.join('\n').trim() }
    }
    function showTurn(prose, actions, reason) {
      clearEmpty()
      const html = (prose ? renderMarkdown(prose) : '') + (actions.length ? planActionsHtml(actions, reason) : '')
      if (cur && cur.textEl) {
        cur.textEl.innerHTML = html
        highlightIn(cur.textEl)
        bindMarkdownClicks(cur.textEl)
        hasContent = true
        scrollBottom()
        return
      }
      const wrap = document.createElement('div')
      wrap.className = 'amsg a'
      wrap.innerHTML = html
      body.appendChild(wrap)
      highlightIn(wrap)
      bindMarkdownClicks(wrap)
      hasContent = true
      scrollBottom()
    }
    function showPlan(actions, reason) {
      clearEmpty()
      const html = planActionsHtml(actions, reason)
      if (cur && cur.textEl) {
        cur.textEl.innerHTML = html
        hasContent = true
        scrollBottom()
        return
      }
      const wrap = document.createElement('div')
      wrap.className = 'amsg a'
      wrap.innerHTML = html
      body.appendChild(wrap)
      hasContent = true
      scrollBottom()
    }
    function showPlanText(text) {
      clearEmpty()
      if (cur && cur.textEl) {
        cur.textEl.innerHTML = renderMarkdown(String(text || ''))
        hasContent = true
        scrollBottom()
        return
      }
      appendAssistant(text)
    }
    function syncPlanSteps(actions) {
      const planEl = mask.querySelector('.proplan')
      if (!planEl) return
      let ol = planEl.querySelector('.ppsteps')
      if (!ol) {
        const lab = document.createElement('div')
        lab.className = 'ppstept'
        lab.textContent = '执行动作'
        ol = document.createElement('ol')
        ol.className = 'ppsteps'
        planEl.appendChild(lab)
        planEl.appendChild(ol)
      }
      ol.innerHTML = actions.map((s) => `<li>${esc(s)}</li>`).join('')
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
      const err = (ev && ev.error) || ''
      // 方案讨论回合如果模型仍回了核实 JSON：把 JSON 换成动作列表，并回写方案
      const finalText = String((ev && ev.content) || (cur && cur.text) || '')
      const turn = (!executing && !err && finalText) ? parseActionLines(finalText) : { actions: [], text: finalText }
      if (turn.actions.length) {
        showTurn(turn.text, turn.actions, '')
        syncPlanSteps(turn.actions)
        proInvoke('updatePlan', { taskId, actions: turn.actions })
          .then(() => { try { onChanged && onChanged() } catch {} })
          .catch(() => {})
      } else {
        const plan = (!executing && !err && finalText) ? parsePlanJson(finalText) : null
        if (plan && !plan.drop) {
          showPlan(plan.actions, plan.reason)
          syncPlanSteps(plan.actions)
          proInvoke('updatePlan', { taskId, actions: plan.actions, verify: plan.evidence, summary: plan.reason })
            .then(() => { try { onChanged && onChanged() } catch {} })
            .catch(() => {})
        } else if (plan && plan.drop) {
          showPlanText('无需处理：' + (plan.reason || '核实后判断不需要动作'))
        }
      }
      runId = ''
      cur = null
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
      // 执行回合里用户插话保持原文；方案讨论则包一层提示，避免模型继续吐核实 JSON
      const outbound = executing ? text : refinePrompt(text)
      try {
        if (running && runId) {
          const r = await chatApi('inject', { taskId, sessionId, runId, text: outbound })
          if (!r || !r.injected) {
            const s = await chatApi('send', { taskId, sessionId, text: outbound })
            if (s && s.runId) { runId = s.runId; running = true }
          }
        } else {
          const s = await chatApi('send', { taskId, sessionId, text: outbound })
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
        try { onChanged && onChanged() } catch {}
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
    inputEl.addEventListener('keydown', (e) => {
      // 中文输入法选词时按 Enter 只结束候选词，不能当发送
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); doSend() }
    })

    // 预加载历史对话，再按需自动执行
    ;(async () => {
      try {
        const r = await chatApi('init', { taskId })
        sessionId = (r && r.session && r.session.id) || ''
        const msgs = (r && r.messages) || []
        clearEmpty()
        // 核实会话里的内部提示词（逐点核实/执行）和核实 JSON 不是给人看的：
        // 上面已经有摘要、核实依据和执行动作，这里只保留用户追问与执行结果。
        const INTERNAL_PROMPT = /^(你是主动任务的「逐点核实器」|你现在做「第一阶段：只读粗筛」|现在执行这个主动待办|请帮我在本机完成「|【任务】)/
        for (const m of msgs) {
          const kind = m.kind || ''
          if (kind === 'aux') continue
          const content = String(m.content || '')
          if (!content.trim()) continue
          if (m.role === 'user') {
            if (INTERNAL_PROMPT.test(content.trim())) continue
            appendUser(userTextOf(content))
          } else {
            if (/"decision"\s*:/.test(content) && /"actions"\s*:/.test(content)) continue
            appendAssistant(content)
          }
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
        if (!hasContent) {
          body.innerHTML = '<div class="aempty">可在下方继续追问或调整动作；确认后点「执行」。</div>'
        }
        scrollBottom()
      } catch {
        body.innerHTML = '<div class="aempty">对话载入失败（不影响执行/忽略）。</div>'
      }
      if (autoExec && !closed) doExec()
    })()
  })
}
