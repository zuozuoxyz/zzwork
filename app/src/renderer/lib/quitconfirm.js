// 退出确认：主进程在窗口 close 时拦下并广播 app:quit-request，这里弹出应用内确认框，
// 用户确认后回主进程真正关闭；取消则保持打开。用项目统一的 .zz-modal 样式。
import { refreshIcons } from './ui.js'

let open = false

export function initQuitConfirm() {
  if (!window.zzwork || typeof window.zzwork.on !== 'function') return
  window.zzwork.on('app:quit-request', (payload) => show(payload && payload.running))
}

function show(running) {
  if (open) return
  const host = document.getElementById('modal-host')
  if (!host) return
  open = true

  const mask = document.createElement('div')
  mask.className = 'zz-modal-mask'
  mask.innerHTML = `<div class="zz-modal" style="width:380px">
    <div class="mt">确定要退出 zzwork 吗？</div>
    ${running ? '<div class="mn">仍有正在运行的任务，退出将中断它们。</div>' : ''}
    <div class="mbtns">
      <button class="btn" data-act="cancel">取消</button>
      <button class="btn danger" data-act="ok">退出</button>
    </div>
  </div>`

  const close = (confirm) => {
    document.removeEventListener('keydown', onKey, true)
    mask.remove()
    open = false
    try { window.zzwork.invoke('app', confirm ? 'quit-confirm' : 'quit-cancel') } catch {}
  }
  // Esc 取消；不放行 Enter，避免误触「退出」
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(false) }
  }

  mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(false) })
  mask.querySelector('[data-act="cancel"]').addEventListener('click', () => close(false))
  mask.querySelector('[data-act="ok"]').addEventListener('click', () => close(true))
  document.addEventListener('keydown', onKey, true)
  host.appendChild(mask)
  // 默认聚焦「取消」，回车不会误退出
  const cancelBtn = mask.querySelector('[data-act="cancel"]')
  if (cancelBtn) setTimeout(() => cancelBtn.focus(), 20)
  refreshIcons()
}
