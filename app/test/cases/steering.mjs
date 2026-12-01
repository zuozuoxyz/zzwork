// 运行中插入（steering）回归：
// 回合仍在运行时用户又发消息，应作为额外 user 帧插入正在执行的 claude 进程（同一 run），
// 而不是像排队那样等本轮结束后才发。判定依据：第二条用户消息在本轮「仍在运行」时就已落库，
// 且本轮结束前两条消息的回复都已生成。
import assert from 'node:assert/strict'
import { selectTask, ensureTask } from './_helpers.mjs'

async function openAiTab(app) {
  await app.waitFor(() => !!document.querySelector('.tab[data-pane="ai"]'), 10000, 'AI 标签出现')
  await app.click('.tab[data-pane="ai"]')
  await app.waitFor(`document.querySelector('#pane-ai').classList.contains('on')`)
}

async function sendChat(app, text) {
  await app.setValue('#chatInput', text)
  await app.click('#chatSend')
}

const isRunning = `(() => { const b = document.querySelector('#chatStop'); return !!b && b.style.display !== 'none' })()`

export default [
  {
    name: '运行中插入：回合运行中发送的新消息即时插入同一次运行并产生回复',
    async run(app) {
      await ensureTask(app, '运行中插入任务')
      const t = (await app.store('tasks.list')).find((x) => x.name === '运行中插入任务')
      await app.store('tasks.update', { id: t.id, patch: { agent_id: 'claude-code', model_id: '' } })
      await selectTask(app, '运行中插入任务')
      await openAiTab(app)

      // 第一轮用 [[SLOW]]：发出后 3.5s 才回复，给我们留出「运行中」窗口
      await sendChat(app, '[[SLOW]] 第一条')
      // 等回合真正进入运行态、且已有流式气泡（此时 runId 已就绪）
      await app.waitFor(isRunning, 10000, '第一轮进入运行态')
      await app.waitFor(() => !!document.querySelector('.msg.a'), 10000, '出现助手流式气泡')

      // 运行中发送第二条
      await sendChat(app, '第二条（插入）')

      // 关键证据：本轮仍在运行时，第二条用户消息已落库（排队实现要等本轮结束才会落库）
      await app.waitFor(`(async () => {
        const ms = await window.zzwork.invoke('store', 'messages.list', { taskId: ${JSON.stringify(t.id)} })
        const hasSecond = ms.some((m) => m.role === 'user' && /第二条/.test(String(m.content || '')))
        const b = document.querySelector('#chatStop')
        const stillRunning = !!b && b.style.display !== 'none'
        return hasSecond && stillRunning
      })()`, 8000, '运行中第二条消息已插入落库')

      // 本轮结束：两条用户消息都在、且助手回复同时包含两条的回复内容
      await app.waitFor(`(async () => {
        const ms = await window.zzwork.invoke('store', 'messages.list', { taskId: ${JSON.stringify(t.id)} })
        const users = ms.filter((m) => m.role === 'user')
        const lastAi = [...ms].reverse().find((m) => m.role === 'assistant')
        const txt = String((lastAi && lastAi.content) || '')
        return users.length >= 2 && txt.includes('第一条') && txt.includes('第二条')
      })()`, 15000, '本轮结束且两条回复都已生成')

      const ms = await app.store('messages.list', { taskId: t.id })
      const users = ms.filter((m) => m.role === 'user')
      assert.ok(users.some((m) => /第一条/.test(String(m.content || ''))), '第一条用户消息应保留')
      assert.ok(users.some((m) => /第二条/.test(String(m.content || ''))), '第二条（插入）用户消息应保留')
    },
  },
]
