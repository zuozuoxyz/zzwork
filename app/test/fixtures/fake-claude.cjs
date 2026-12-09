// 测试用假 claude CLI：实现双向 stream-json + permission control 协议
if (process.argv.includes('--version')) { console.log('fake-claude 1.2.3'); process.exit(0) }

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n')

function textOf(frame) {
  const c = frame && frame.message && frame.message.content
  if (Array.isArray(c)) return c.filter((x) => x.type === 'text').map((x) => x.text).join('')
  return String((frame && frame.message && frame.message.content) || '')
}

function imgOf(frame) {
  const c = frame && frame.message && frame.message.content
  if (!Array.isArray(c)) return 0
  return c.filter((x) => x.type === 'image' && x.source && x.source.data).length
}

// 读出图片块的实际像素尺寸（png/jpeg 头解析），用于验证「大图应被缩到长边 ≤1568 再发给模型」。
function dimsOf(buf, mime) {
  try {
    if (mime === 'image/png' || (buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }
    }
    if (mime === 'image/jpeg' || (buf[0] === 0xFF && buf[1] === 0xD8)) {
      let i = 2
      while (i < buf.length) {
        if (buf[i] !== 0xFF) { i++; continue }
        const mk = buf[i + 1]
        if (mk >= 0xC0 && mk <= 0xCF && mk !== 0xC4 && mk !== 0xC8 && mk !== 0xCC) {
          return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) }
        }
        i += 2 + buf.readUInt16BE(i + 2)
      }
    }
  } catch {}
  return null
}
function imgInfoOf(frame) {
  const c = frame && frame.message && frame.message.content
  if (!Array.isArray(c)) return { count: 0, dims: [] }
  const imgs = c.filter((x) => x.type === 'image' && x.source && x.source.data)
  const dims = []
  for (const im of imgs) {
    const d = dimsOf(Buffer.from(im.source.data, 'base64'), im.source.media_type)
    if (d) dims.push(d.w + 'x' + d.h + ':' + (im.source.media_type || ''))
  }
  return { count: imgs.length, dims }
}

function emitReply(input) {
  const text = 'CLAUDE-FAKE 收到：' + input
  out({ type: 'stream_event', event: { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: 'CLAUDE-FAKE 收到：' } } })
  out({ type: 'stream_event', event: { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: input } } })
  out({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  out({ type: 'result', result: text, session_id: 'fake-claude-session',
    usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 } })
}

function emitOverflow() {
  // 模拟内部 MaaS 网关拒绝超大请求体（上下文超限）：应用应自动压缩会话并重试
  const text = 'API Error: 400 {"error":{"type":"invalid_request_error","code":"400001","message":"The request is invalid: the request was rejected by an internal MaaS component. Please check the request body, required fields, and request format.","source":"client"}}'
  out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } })
  out({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  out({ type: 'result', result: text, session_id: 'fake-claude-session',
    usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
}

function emitMain(raw, imgs, imgInfo) {
  const rawText = String(raw || '').trim()
  const dimTag = (imgs && imgInfo && imgInfo.dims && imgInfo.dims.length) ? `[DIM:${imgInfo.dims.join(',')}]` : ''
  const input = (imgs ? `[IMG:${imgs}]${dimTag} ` : '') + rawText
  // [[EMPTY]]：模拟模型/网关对本次请求返回空内容（无文字、也非报错），验证「空回复兜底提示」
  if (rawText.indexOf('[[EMPTY]]') >= 0) {
    out({ type: 'system', subtype: 'init', session_id: 'fake-claude-session' })
    out({ type: 'result', result: '', session_id: 'fake-claude-session',
      usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
    return
  }
  // [[STALL]]：发出 init 后不再输出、永不结束，模拟网关无响应导致的卡死（看门狗应自动中止）
  if (rawText.indexOf('[[STALL]]') >= 0) {
    out({ type: 'system', subtype: 'init', session_id: 'fake-claude-session' })
    return
  }
  // [[PARTIALFAIL]]：先产出半截答复再以非零码崩溃，验证「中断前已生成内容」不会整轮丢失
  if (rawText.indexOf('[[PARTIALFAIL]]') >= 0) {
    out({ type: 'system', subtype: 'init', session_id: 'fake-claude-session' })
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '半截输出内容' } } })
    out({ type: 'assistant', message: { content: [{ type: 'text', text: '半截输出内容' }] } })
    setTimeout(() => process.exit(3), 120)
    return
  }
  // [[REPEAT]]：持续输出同一短语，模拟模型陷入复读（看门狗应自动中止）
  if (rawText.indexOf('[[REPEAT]]') >= 0) {
    out({ type: 'system', subtype: 'init', session_id: 'fake-claude-session' })
    for (let i = 0; i < 220; i++) {
      out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Now ' } } })
    }
    return
  }
  // [[OVERFLOW]]：仅在「续接既有会话（--resume）」时报 MaaS 400；压缩后重试（无 --resume）正常回复
  if (rawText.indexOf('[[OVERFLOW]]') >= 0 && process.argv.includes('--resume')) { emitOverflow(); return }
  // [[RESUME_MISSING]]：模拟存着的执行体会话在 CLI 侧已不存在（换环境/清理缓存/会话被删）。
  // 带 --resume 时以退出码 1 + stderr 报「找不到会话」；宿主应丢弃 sid 重建会话重试（重试不带 --resume，正常回复）。
  if (rawText.indexOf('[[RESUME_MISSING]]') >= 0 && process.argv.includes('--resume')) {
    process.stderr.write('No conversation found with session ID: gone-session-xyz\n')
    process.exit(1)
    return
  }
  out({ type: 'system', subtype: 'init', session_id: 'fake-claude-session' })
  out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'CLAUDE-THINK 先理解输入' } } })
  out({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'CLAUDE-THINK 先理解输入' }] } })
  out({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tool_todo', name: 'TodoWrite', input: {} } } })
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool_todo', name: 'TodoWrite', input: { todos: [{ content: '理解需求', status: 'completed' }, { content: '执行命令', status: 'in_progress' }, { content: '整理答案', status: 'pending' }] } }] } })
  out({ type: 'stream_event', event: { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tool_1', name: 'Bash', input: {} } } })
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool_1', name: 'Bash', input: { command: 'echo hi' } }] } })
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool_1' }] } })
  if (rawText.indexOf('[[BG]]') >= 0) {
    // 模拟 run_in_background：后台常驻命令 + 立即返回的 shell id
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool_bg', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } }] } })
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool_bg', content: 'Command running in background with ID: bash_1' }] } })
  }
  if (rawText.indexOf('[[WORKBUSY]]') >= 0) {
    // 持续产出新的「运行中」步骤（不发 tool_result，保持 running），期间不断触发流式就地刷新，
    // 用于验证运行中展开「正在思考/运行过程」工作框后，展开态与节点不被刷新回收
    let n = 0
    const iv = setInterval(() => {
      n++
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'busy_' + n, name: 'Bash', input: { command: 'echo step' + n } }] } })
      if (n >= 28) { clearInterval(iv); emitReply(input) }
    }, 120)
    return
  }
  if (rawText.indexOf('[[SLOW]]') >= 0) {
    // 延迟收尾：给测试留出「运行中切换任务」的窗口
    setTimeout(() => emitReply(input), 3500)
    return
  }
  // [[NOTIF]]：模拟 claude 内部「后台任务完成通知」额外先吐一个空 result（无文本、用量极小，
  // 不含完整系统提示词），随后才处理用户真实请求。宿主若把这个空 result 误判为用户回合结束、
  // 提前关闭 stdin，随后真实回合的写操作权限请求会报 Stream closed，答复丢失（表现为「不回复」）。
  // 真实回合用 setTimeout 延迟发出：只有 stdin 仍打开、进程未被提前收尾时才会发生。
  if (rawText.indexOf('[[NOTIF]]') >= 0) {
    out({ type: 'system', subtype: 'init', session_id: 'fake-claude-session' })
    out({ type: 'result', result: '', session_id: 'fake-claude-session',
      usage: { input_tokens: 421, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
    setTimeout(() => {
      const text = 'NOTIF-REAL 真实答复'
      out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } })
      out({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
      out({ type: 'result', result: text, session_id: 'fake-claude-session',
        usage: { input_tokens: 3000000, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
    }, 800)
    return
  }
  // [[STREAMSLOW]]：慢速逐片流式输出 12 段，便于测试「运行中手动停止」并验证半截内容被保留
  if (rawText.indexOf('[[STREAMSLOW]]') >= 0) {
    out({ type: 'system', subtype: 'init', session_id: 'fake-claude-session' })
    const parts = Array.from({ length: 12 }, (_, i) => `片段${i + 1} `)
    let i = 0
    const iv = setInterval(() => {
      if (i >= parts.length) {
        clearInterval(iv)
        out({ type: 'result', result: parts.join(''), session_id: 'fake-claude-session',
          usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
        return
      }
      out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: parts[i] } } })
      i++
    }, 250)
    return
  }
  // [[PARTIALWAIT]]：先流式吐出一段作答，静默若干秒后再补完并结束。
  // 用于验证「打开仍在进行的卡片应显示已流式生成的内容」——吐完首段后 run 仍在进行中。
  if (rawText.indexOf('[[PARTIALWAIT]]') >= 0) {
    out({ type: 'system', subtype: 'init', session_id: 'fake-claude-session' })
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '第一段已作答' } } })
    setTimeout(() => {
      out({ type: 'stream_event', event: { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: '第二段' } } })
      out({ type: 'result', result: '第一段已作答第二段', session_id: 'fake-claude-session',
        usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })
    }, 5000)
    return
  }
  if (rawText.indexOf('[[ASK]]') >= 0) {
    // 触发一次 AskUserQuestion：等宿主回应 control_response 后再出结果
    out({
      type: 'control_request', request_id: 'req-ask-1',
      request: {
        subtype: 'can_use_tool', tool_name: 'AskUserQuestion', display_name: 'AskUserQuestion',
        tool_use_id: 'tool_ask',
        input: {
          questions: [{
            question: '选哪个？', header: '选择', multiSelect: false,
            options: [{ label: 'A 选项', description: '第一个' }, { label: 'B 选项', description: '第二个' }]
          }]
        }
      }
    })
    return
  }
  emitReply(input)
}

let buf = ''
process.stdin.on('data', (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    if (!line.trim()) continue
    let frame = null
    try { frame = JSON.parse(line) } catch {}
    if (frame && frame.type === 'user') emitMain(textOf(frame), imgOf(frame), imgInfoOf(frame))
    else if (frame && frame.type === 'control_response') {
      const r = frame.response && frame.response.response
      const answers = (r && r.updatedInput && r.updatedInput.answers) || {}
      const first = Object.values(answers)[0] || ''
      emitReply('已回答：' + first)
    } else if (!frame) emitMain(line)
  }
})
process.stdin.on('end', () => process.exit(0))
setTimeout(() => process.exit(0), 12000)
