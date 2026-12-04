// 独立进程夹具：直接驱动 runAgent（不经过界面），验证卡死/复读/待回答三种看门狗场景。
// 用法：node agent-watchdog.cjs <stall|repeat|askidle> [waitMs]，结果以单行 JSON 从 stdout 输出。
const path = require('path')
const os = require('os')
const fs = require('fs')
const { runAgent } = require(path.resolve(__dirname, '../../src/core/agentRunner'))

const mode = process.argv[2] || 'stall'
const waitMs = Number(process.argv[3]) || 3000
// askidle：发出 AskUserQuestion 后保持沉默（模拟用户在思考要不要回答）。waitMs 内若不回答，
// 看门狗应「因正在等待回答而不中止」；到点再由夹具回答，随后应正常收尾（onDone）。
const prompt = mode === 'repeat' ? '[[REPEAT]]'
  : mode === 'askidle' ? '[[ASK]]请确认一件事'
    : mode === 'notif' ? '[[NOTIF]]'
      : '[[STALL]]'
const task = { id: 'wd', path: fs.mkdtempSync(path.join(os.tmpdir(), 'zzwork-wd-')), scope: 'normal' }
const agent = { id: 'claude-code', name: 'Claude Code', cmd: 'claude' }

const started = Date.now()
let settled = false
const done = (payload) => {
  if (settled) return
  settled = true
  process.stdout.write(JSON.stringify({ ...payload, ms: Date.now() - started }) + '\n')
  process.exit(0)
}

let requestId = null
const p = runAgent({
  task, agent, prompt, env: { kind: 'local' }, meta: {},
  onAsk: (a) => { requestId = a && a.requestId },
  onError: (e) => done({ error: String((e && e.message) || e), aborted: true }),
  onDone: (r) => done({ finished: true, text: r }),
}).catch((e) => done({ error: String((e && e.message) || e) }))

if (mode === 'askidle') {
  // 等到 waitMs 仍未被中止（说明看门狗正确地没有在等待回答时误杀），再回答并期待正常收尾。
  p.then((runner) => {
    setTimeout(() => {
      if (settled) return
      if (!requestId) { done({ error: 'NO_ASK_RECEIVED' }); return }
      try { runner.answer(requestId, { '选哪个？': 'A 选项' }) } catch (e) { done({ error: 'ANSWER_FAILED:' + e.message }) }
    }, waitMs)
  })
}

setTimeout(() => done({ error: 'TIMEOUT-NO-FIRE' }), 20000)
