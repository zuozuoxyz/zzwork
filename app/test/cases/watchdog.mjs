// 回合看门狗回归：
// 1) 卡死（长时间无输出）与复读（模型重复输出）都应自动中止，并给出可读原因——用独立子进程直接驱动 runAgent，
//    避免把整个应用的看门狗阈值调短而影响其它用例；
// 2) 中断前已生成的部分回复应落库保留（标注被中断），不整轮丢失——走真实界面 + 落库校验。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { selectTask, ensureTask } from './_helpers.mjs'

const FIXTURE = fileURLToPath(new URL('../fixtures/agent-watchdog.cjs', import.meta.url))

function runOrphan(sandbox, mode, idleMs) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PATH: sandbox.fakeBin + path.delimiter + process.env.PATH,
      ZZWORK_TURN_IDLE_MS: String(idleMs),
    }
    delete env.CLAUDE_CODE_GIT_BASH_PATH
    const p = spawn(process.execPath, [FIXTURE, mode], { env, windowsHide: true })
    let out = ''
    p.stdout.on('data', (d) => { out += d })
    p.on('error', reject)
    p.on('close', () => {
      const last = out.trim().split('\n').filter(Boolean).pop() || ''
      try { resolve(JSON.parse(last)) } catch { resolve({ raw: out }) }
    })
  })
}

async function openAiTab(app) {
  await app.waitFor(() => !!document.querySelector('.tab[data-pane="ai"]'), 10000, 'AI 标签出现')
  await app.click('.tab[data-pane="ai"]')
  await app.waitFor(`document.querySelector('#pane-ai').classList.contains('on')`)
}

async function sendChat(app, text) {
  await app.setValue('#chatInput', text)
  await app.click('#chatSend')
}

export default [
  {
    name: '看门狗：长时间无输出自动中止并说明原因',
    async run(app, sandbox) {
      const r = await runOrphan(sandbox, 'stall', 1200)
      if (!r.error) throw new Error('卡死用例未中止：' + JSON.stringify(r))
      if (!/自动中止/.test(r.error)) throw new Error('中止原因不明确：' + JSON.stringify(r))
      if (r.error === 'TIMEOUT-NO-FIRE') throw new Error('看门狗未触发')
    },
  },
  {
    name: '看门狗：重复输出自动中止并说明原因',
    async run(app, sandbox) {
      // idle 阈值调高，确保是被「复读检测」而非卡死检测中止
      const r = await runOrphan(sandbox, 'repeat', 8000)
      if (!r.error) throw new Error('复读用例未中止：' + JSON.stringify(r))
      if (!/重复/.test(r.error)) throw new Error('未命中复读检测：' + JSON.stringify(r))
      if (r.error === 'TIMEOUT-NO-FIRE') throw new Error('看门狗未触发')
    },
  },
  {
    name: '中断前已生成的部分回复会落库保留（不整轮丢失）',
    async run(app) {
      await ensureTask(app, '中断保留任务')
      const t = (await app.store('tasks.list')).find((x) => x.name === '中断保留任务')
      await app.store('tasks.update', { id: t.id, patch: { agent_id: 'claude-code', model_id: '' } })
      await selectTask(app, '中断保留任务')
      await openAiTab(app)
      await sendChat(app, '[[PARTIALFAIL]]')
      await app.waitFor(`(async () => {
        const ms = await window.zzwork.invoke('store', 'messages.list', { taskId: ${JSON.stringify(t.id)} })
        return ms.some((m) => m.role === 'assistant'
          && String(m.content || '').includes('半截输出内容')
          && String(m.content || '').includes('被中断'))
      })()`, 15000, '部分回复落库且标注被中断')
      const ms = await app.store('messages.list', { taskId: t.id })
      assert.ok(ms.some((m) => m.role === 'user' && /PARTIALFAIL/.test(String(m.content || ''))), '用户消息应保留')
    },
  },
]
