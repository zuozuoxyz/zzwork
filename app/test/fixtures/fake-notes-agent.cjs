// 测试用「笔记建议/落盘」CLI 执行体：根据收到的 prompt 扮演不同角色。
//  - 笔记智能体收到建议（prompt 含「来自任务「」）→ 输出 @@NOTE 落盘
//  - 笔记智能体收到操作结果（prompt 含「笔记操作结果」）→ 收尾
//  - 普通任务收到建议结果（prompt 含「笔记建议结果」）→ 收尾
//  - 普通任务首轮 → 输出 @@NOTESUGGEST 建议
const raw = process.argv.slice(2).join(' ')
if (raw.includes('笔记操作结果')) {
  process.stdout.write('已完成笔记更新。\n')
} else if (raw.includes('来自任务「')) {
  process.stdout.write('已评估，值得记录。@@NOTE{"op":"create","title":"建议沉淀的结论","content":"关键结论 XYZ"}@@\n')
} else if (raw.includes('笔记建议结果')) {
  process.stdout.write('好的，已建议笔记智能体处理。\n')
} else {
  process.stdout.write('建议把结论加入笔记。@@NOTESUGGEST{"title":"建议沉淀的结论","content":"关键结论 XYZ"}@@\n')
}
