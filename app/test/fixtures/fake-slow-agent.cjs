// 测试用「慢速」通用 CLI 执行体：首轮慢速流式输出，含「排队」的后续消息快速回声。
// 通用 CLI 不具备运行中插入能力，故运行中发送会进入队列（本轮结束后自动接力）。
const raw = process.argv.slice(2).join(' ')
if (raw.includes('排队')) {
  process.stdout.write('回声：' + raw + '\n')
  process.exit(0)
}
let i = 0
const iv = setInterval(() => {
  i++
  process.stdout.write('慢' + i + ' ')
  if (i >= 10) { clearInterval(iv); process.exit(0) }
}, 200)
