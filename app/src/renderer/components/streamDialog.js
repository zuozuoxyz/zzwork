// 只读流式详情对话框：回放并实时追加某任务（检查采集器）的对话流。
// 用于「检查」时点开某个信息源查看执行体的侦察过程；不自动关闭、无输入。
import { onChatEvent } from '../lib/api.js'
import { esc, ic, refreshIcons } from '../lib/ui.js'
import { renderMarkdown, highlightIn, bindMarkdownClicks } from './markdown.js'

// opts: { title, taskId, sessionId, seedText, seedThinking, stateText, onClose }
export function openStreamDialog(opts) {
  const { title = '过程', taskId, sessionId = '', seedText = '', seedThinking = '', stateText = '', onClose } = opts || {}

  return new Promise((resolve) => {
    const host = document.getElementById('modal-host')
    if (!host) { resolve(null); return }

    const mask = document.createElement('div')
    mask.className = 'zz-modal-mask'
    mask.innerHTML = `<div class="zz-authdlg zz-streamdlg" role="dialog" aria-label="${esc(title)}">
      <div class="ahd">
        <span class="adot"></span>
        <span class="at">${esc(title)}</span>
        <span class="astate" id="sdState">${esc(stateText)}</span>
        <span class="sp"></span>
        <button class="ib" data-act="close" title="关闭">${ic('x', 14)}</button>
      </div>
      <div class="abody" id="sdBody"></div>
    </div>`
    host.appendChild(mask)
    refreshIcons()

    const body = mask.querySelector('#sdBody')
    const stateEl = mask.querySelector('#sdState')
    let text = String(seedText || '')
    let thinking = String(seedThinking || '')
    let cur = null
    let renderTimer = null
    let closed = false

    const scrollBottom = () => { body.scrollTop = body.scrollHeight }
    const clearEmpty = () => { const e = body.querySelector('.aempty'); if (e) e.remove() }

    function ensureBubble() {
      if (cur) return cur
      clearEmpty()
      const wrap = document.createElement('div')
      wrap.className = 'amsg a'
      wrap.innerHTML = '<div class="athink"><span class="aspin"></span><span class="ahttxt">思考中…</span></div><div class="atext"></div>'
      body.appendChild(wrap)
      cur = { wrap, textEl: wrap.querySelector('.atext'), thinkEl: wrap.querySelector('.athink') }
      return cur
    }
    function renderCur() {
      renderTimer = null
      if (!cur) return
      cur.textEl.innerHTML = renderMarkdown(text)
      highlightIn(cur.textEl)
      bindMarkdownClicks(cur.textEl)
      scrollBottom()
    }
    const schedule = () => { if (!renderTimer) renderTimer = setTimeout(renderCur, 60) }

    // 初始：有回放文本就渲染，否则显示占位等待
    if (text) { ensureBubble(); cur.thinkEl.style.display = 'none'; renderCur() }
    else if (thinking) { ensureBubble(); const t = cur.thinkEl.querySelector('.ahttxt'); if (t) t.textContent = thinking.slice(-80) }
    else body.innerHTML = '<div class="aempty"><span class="aspin"></span>等待过程输出…</div>'

    const off = onChatEvent((ev) => {
      if (!ev || ev.taskId !== taskId) return
      if (sessionId && ev.sessionId && ev.sessionId !== sessionId) return
      const t = ev.type
      if (t === 'delta') { clearEmpty(); const c = ensureBubble(); c.thinkEl.style.display = 'none'; text += ev.text || ''; schedule() }
      else if (t === 'thinking') { const c = ensureBubble(); if (!text) c.thinkEl.style.display = ''; thinking += ev.text || '' }
      else if (t === 'step') {
        const c = ensureBubble(); c.thinkEl.style.display = ''
        const tt = c.thinkEl.querySelector('.ahttxt')
        if (tt) tt.textContent = ev.step && ev.step.name ? ('运行：' + ev.step.name) : '思考中…'
      } else if (t === 'reset') { text = ''; thinking = ''; if (cur) cur.textEl.innerHTML = '' }
      else if (t === 'done') { if (stateEl) stateEl.textContent = ev.error ? ('失败：' + ev.error) : '已结束' }
    })

    const close = () => {
      if (closed) return
      closed = true
      try { off && off() } catch {}
      document.removeEventListener('keydown', onKey, true)
      if (renderTimer) { clearTimeout(renderTimer); renderTimer = null }
      mask.remove()
      try { onClose && onClose() } catch {}
      resolve(null)
    }
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close() } }
    document.addEventListener('keydown', onKey, true)
    mask.querySelector('[data-act="close"]').addEventListener('click', close)
    mask.addEventListener('mousedown', (e) => { if (e.target === mask) close() })
  })
}
