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

function runOrphan(sandbox, mode, idleMs, waitMs) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PATH: sandbox.fakeBin + path.delimiter + process.env.PATH,
      ZZWORK_TURN_IDLE_MS: String(idleMs),
    }
    delete env.CLAUDE_CODE_GIT_BASH_PATH
    const args = [FIXTURE, mode]
    if (waitMs != null) args.push(String(waitMs))
    const p = spawn(process.execPath, args, { env, windowsHide: true })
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
  {
    name: '看门狗：等待用户回答 AskUserQuestion 时不中止（回答后正常收尾）',
    async run(app, sandbox) {
      // idle 阈值 1200ms，但夹具发出提问后沉默 3000ms 才回答。
      // 若看门狗把「等待回答」误判为卡死，会在 ~1200ms 就先 onError(自动中止)；
      // 正解是等待期间不中止、刷新计时，回答后得到正常回复 → finished。
      const r = await runOrphan(sandbox, 'askidle', 1200, 3000)
      if (r.aborted || /自动中止/.test(r.error || '')) throw new Error('等待回答时被看门狗误杀：' + JSON.stringify(r))
      if (!r.finished) throw new Error('回答后未正常收尾：' + JSON.stringify(r))
    },
  },
  {
    // 自动中止（看门狗）也必须让界面退出运行态：停止按钮隐藏、气泡不再停留在「工作中」。
    // 用「复读」快速触发看门狗（与卡死走同一条 finish(err)->onError->catch->done 路径），避免等 15 分钟。
    name: '看门狗自动中止后停止按钮隐藏、气泡不再显示「工作中」',
    async run(app) {
      await ensureTask(app, '自中止复位任务')
      const t = (await app.store('tasks.list')).find((x) => x.name === '自中止复位任务')
      await app.store('tasks.update', { id: t.id, patch: { agent_id: 'claude-code', model_id: '' } })
      await selectTask(app, '自中止复位任务')
      await openAiTab(app)
      await sendChat(app, '[[REPEAT]]复读测试')
      // 看门狗中止后界面应展示中止原因
      await app.waitFor(`document.querySelector('#chatInner').textContent.includes('自动中止')`, 15000, '界面显示看门狗中止原因')
      // 收尾后不得残留「工作中」气泡，且停止按钮必须隐藏（运行态复位）
      await app.waitFor(`(() => { const b = document.querySelector('#chatStop'); return !!b && b.style.display === 'none' })()`, 8000, '中止后停止按钮隐藏')
      const stuck = await app.call(() => [...document.querySelectorAll('#chatInner')].some((r) => /工作中/.test(r.textContent)))
      assert.ok(!stuck, '中止后不应残留「工作中」气泡')
    },
  },
  {
    // 回归：claude 处理后台任务完成通知时会先吐一个「空 result」（无文本、用量极小），
    // 宿主若把它当成用户回合结束就会提前关闭 stdin，紧接着真实回合的写操作权限请求报
    // Stream closed，本轮答复丢失（表现为「不回复」）。正解：识别该内部通知 result，不计数、不提前收尾。
    name: '回合完成判定：后台任务通知产生的空 result 不应提前结束本轮（真实答复不丢失）',
    async run(app, sandbox) {
      const r = await runOrphan(sandbox, 'notif', 15000)
      if (r.error) throw new Error('本轮异常结束：' + JSON.stringify(r))
      if (!r.finished) throw new Error('本轮未正常完成：' + JSON.stringify(r))
      if (!/NOTIF-REAL/.test(String(r.text || ''))) {
        throw new Error('真实答复丢失（空 result 被误判为回合结束、stdin 被提前关闭）：' + JSON.stringify(r))
      }
    },
  },
]
