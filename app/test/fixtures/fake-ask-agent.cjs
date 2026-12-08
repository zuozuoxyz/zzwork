// 测试用「跨任务询问」CLI 执行体：根据收到的 prompt 决定作答。
//  - 被作为「询问目标」（prompt 含 askReadOnlyPrompt 的「来自任务「」）→ 直接给出答案
//  - 作为问询方续轮（prompt 含「跨任务询问结果」）→ 基于答复继续作答
//  - 问询方首轮 → 输出 @@ASK 协议标记（资料库M2 场景故意多一个 } 且问题含 {…} 花括号）
const raw = process.argv.slice(2).join(' ')
if (raw.includes('跨任务询问结果')) {
  process.stdout.write('根据资料库，答案是42。\n')
} else if (raw.includes('来自任务「')) {
  process.stdout.write('关键配置：答案是42。\n')
} else if (raw.includes('资料库M2')) {
  process.stdout.write('我需要确认一下：@@ASK{"task":"资料库M2","q":"关键配置{值}是什么？"}}@@\n')
} else {
  process.stdout.write('我需要确认一下：@@ASK{"task":"资料库B","q":"关键配置是什么"}@@\n')
}
