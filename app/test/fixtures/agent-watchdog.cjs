// 独立进程夹具：直接驱动 runAgent（不经过界面），验证卡死/复读两种看门狗。
// 用法：node agent-watchdog.cjs <stall|repeat>，结果以单行 JSON 从 stdout 输出。
const path = require('path')
const os = require('os')
const fs = require('fs')
const { runAgent } = require(path.resolve(__dirname, '../../src/core/agentRunner'))

const mode = process.argv[2] || 'stall'
const prompt = mode === 'repeat' ? '[[REPEAT]]' : '[[STALL]]'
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

runAgent({
  task, agent, prompt, env: { kind: 'local' }, meta: {},
  onError: (e) => done({ error: String((e && e.message) || e) }),
  onDone: (r) => done({ finished: true, text: r }),
}).catch((e) => done({ error: String((e && e.message) || e) }))

setTimeout(() => done({ error: 'TIMEOUT-NO-FIRE' }), 20000)
