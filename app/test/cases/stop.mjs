// 停止后不再继续执行（消除「停止又重新触发」）回归：
// 用 [[SLOW]] 让假 claude 3.5s 后才回复；运行中点停止后，进程应被真正杀掉，
// 既不会在定时器到点后突然冒出这条回复，也不会在切走再切回时把已中止的回合当成「运行中」复活。
import assert from 'node:assert/strict'
import { sleep } from '../harness.mjs'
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
const notRunning = `(() => { const b = document.querySelector('#chatStop'); return !!b && b.style.display === 'none' })()`

export default [
  {
    name: '停止生成后进程被真正中止，不会在稍后又触发回复',
    async run(app) {
      await ensureTask(app, '停止重触发任务')
      const t = (await app.store('tasks.list')).find((x) => x.name === '停止重触发任务')
      await app.store('tasks.update', { id: t.id, patch: { agent_id: 'claude-code', model_id: '' } })
      await selectTask(app, '停止重触发任务')
      await openAiTab(app)

      await sendChat(app, '[[SLOW]] 停止测试')
      await app.waitFor(isRunning, 10000, '进入运行态')
      await app.waitFor(() => !!document.querySelector('.msg.a'), 10000, '出现助手流式气泡')
      await sleep(700)

      await app.click('#chatStop')
      await app.waitFor(notRunning, 10000, '停止后回到空闲（停止按钮隐藏）')

      // [[SLOW]] 的定时器 3.5s 后才到点：等过这个时间，确认进程确已被杀、没有「停止后又冒出回复」
      await sleep(4200)
      await app.waitFor(notRunning, 3000, '过一段时间后仍保持空闲')
      const ms = await app.store('messages.list', { taskId: t.id })
      const leaked = ms.some((m) => m.role === 'assistant' && String(m.content || '').includes('CLAUDE-FAKE 收到：[[SLOW]]'))
      assert.ok(!leaked, '停止后不应再产生这条回复（说明执行体没被真正中止）')

      // 关键：停止后再发新请求，新回合应「知道」上一轮已执行的操作（续接便笺注入），
      // 假 claude 会把收到的完整提示词回显出来，据此判定便笺是否带进了下一轮。
      await sendChat(app, '继续下一步')
      await app.waitFor(`[...document.querySelectorAll('.msg.a .abody')].some(b => b.textContent.includes('继续下一步') && b.textContent.includes('本回合在执行中途被中止'))`, 15000, '新一轮带上了上一轮的执行便笺')
      // 先等这一轮完全收尾（回到空闲），再验证「切走切回不复活」——否则会与当前回合的收尾竞态（满载时收尾变慢）
      await app.waitFor(notRunning, 15000, '续接回合完成后回到空闲')

      // 切走再切回：已中止的回合不应被当成「运行中」复活
      await ensureTask(app, '停止重触发占位任务')
      await selectTask(app, '停止重触发占位任务')
      await selectTask(app, '停止重触发任务')
      await openAiTab(app)
      await app.waitFor(notRunning, 8000, '切回后仍为空闲（中止的回合不复活）')
      const stillNoLive = await app.call(() => { const b = document.querySelector('#chatStop'); return !b || b.style.display === 'none' })
      assert.ok(stillNoLive, '切回后不应显示停止按钮')
    },
  },
]
