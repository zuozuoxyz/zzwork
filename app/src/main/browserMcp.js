#!/usr/bin/env node
// zzwork 内置浏览器 MCP server（stdio）：把工具调用转发给主进程的本机浏览器服务。
// 只依赖 Node 内置模块；由 Claude Code 以 ELECTRON_RUN_AS_NODE=1 启动。
const http = require('http')
const readline = require('readline')

const BASE = String(process.env.ZZWORK_BROWSER_URL || '').replace(/\/+$/, '')
const TOKEN = String(process.env.ZZWORK_BROWSER_TOKEN || '')
const TASK = String(process.env.ZZWORK_BROWSER_TASK_ID || '')

function log(msg) { try { process.stderr.write('[zzwork-browser-mcp] ' + msg + '\n') } catch {} }

function call(pathname, body) {
  return new Promise((resolve, reject) => {
    if (!BASE || !TOKEN) return reject(new Error('浏览器服务未启动（缺少 ZZWORK_BROWSER_URL/TOKEN）'))
    let u
    try { u = new URL(pathname, BASE) } catch (e) { return reject(e) }
    const data = JSON.stringify(body || {})
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        Authorization: 'Bearer ' + TOKEN,
        'X-Zzwork-Task': TASK
      }
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        if (!json) return reject(new Error('浏览器服务返回异常：' + text.slice(0, 300)))
        if (json.ok === false) {
          const err = new Error(json.error || '浏览器操作失败')
          err.needUserConfirm = !!json.needUserConfirm
          err.denied = !!json.denied
          return reject(err)
        }
        resolve(json)
      })
    })
    req.setTimeout(180000, () => { try { req.destroy(new Error('浏览器操作超时')) } catch {} })
    req.on('error', reject)
    req.end(data)
  })
}

function fmtState(s) {
  const parts = []
  if (s && s.url) parts.push('URL: ' + s.url)
  if (s && s.title) parts.push('Title: ' + s.title)
  if (s && s.loading) parts.push('Loading: true')
  if (s && Array.isArray(s.tabs) && s.tabs.length) {
    parts.push('Tabs:\n' + s.tabs.map((t) => (t.active ? '* ' : '  ') + t.id + '  ' + (t.title || '') + '  ' + (t.url || '')).join('\n'))
  }
  return parts.join('\n') || 'OK'
}

function fmtTabs(s) {
  const tabs = s && Array.isArray(s.tabs) ? s.tabs : []
  if (!tabs.length) return '当前没有标签页'
  return '标签页：\n' + tabs.map((t) => (t.active ? '* ' : '  ') + t.id + '  ' + (t.title || '') + '  ' + (t.url || '')).join('\n')
}

function fmtSnapshot(s) {
  if (!s) return '页面暂无内容'
  const lines = []
  lines.push('URL: ' + (s.url || ''))
  lines.push('Title: ' + (s.title || ''))
  lines.push('Scroll: ' + (Number(s.scrollY) || 0) + '/' + (Number(s.scrollHeight) || 0) +
    (s.viewport ? '  Viewport: ' + s.viewport.w + 'x' + s.viewport.h : ''))
  const els = Array.isArray(s.elements) ? s.elements : []
  lines.push('Interactive elements (' + els.length + '):')
  for (const e of els) {
    const meta = [e.role, e.type].filter(Boolean).join(' ')
    let line = '[' + e.ref + '] ' + (meta || e.tag || 'element')
    if (e.name) line += ' ' + JSON.stringify(String(e.name).slice(0, 120))
    if (e.value) line += ' value=' + JSON.stringify(String(e.value).slice(0, 120))
    if (e.checked) line += ' checked'
    if (e.disabled) line += ' disabled'
    if (e.editable) line += ' editable'
    if (e.href) line += ' href=' + e.href
    if (Array.isArray(e.options) && e.options.length) line += ' options=' + JSON.stringify(e.options)
    lines.push(line)
  }
  if (!els.length) lines.push('(none)')
  if (s.text) lines.push('Visible text:\n' + String(s.text).slice(0, 6000))
  return lines.join('\n').slice(0, 16000)
}

const TOOLS = [
  {
    name: 'browser_open',
    description: '在 zzwork 内置浏览器中打开一个 http/https 网页。浏览器是最后手段：优先用 API/Skill/WebFetch/CLI；只有确实需要登录、点击、填表或编辑网页时才用。浏览器未开启时，zzwork 会自动弹窗询问用户是否允许使用浏览器；用户同意后自动打开，不要要求用户手动打开。默认在当前标签页打开；需要保留当前页面时传 newTab=true。返回页面标题、标签页列表、可交互元素 ref 和可见文本。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整网址，可省略 https://' },
        newTab: { type: 'boolean', description: '是否在新标签页打开，默认 false' }
      },
      required: ['url']
    }
  },
  {
    name: 'browser_tabs',
    description: '列出内置浏览器的所有标签页（id、标题、网址、当前激活项）。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'browser_new_tab',
    description: '新建一个标签页并切换过去，可选直接打开网址。适合同时查多个页面或保留当前页面。',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: '可选，新标签页要打开的网址' } }
    }
  },
  {
    name: 'browser_switch_tab',
    description: '切换到指定 id 的标签页，并返回该页面的可见文本和交互元素。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'browser_tabs 返回的标签页 id' } },
      required: ['id']
    }
  },
  {
    name: 'browser_close_tab',
    description: '关闭指定 id 的标签页。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'browser_tabs 返回的标签页 id' } },
      required: ['id']
    }
  },
  {
    name: 'browser_snapshot',
    description: '重新读取当前网页：返回可见文本、滚动位置和带 ref 的可交互元素。页面变化后（点击/跳转/异步加载）先重新 snapshot，再用新的 ref 操作。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'browser_click',
    description: '点击最近一次 browser_snapshot 返回的某个 ref。适合按钮、链接、菜单、复选框等。',
    inputSchema: {
      type: 'object',
      properties: { ref: { type: 'string', description: 'snapshot 返回的元素 ref，如 e12' } },
      required: ['ref']
    }
  },
  {
    name: 'browser_type',
    description: '在 ref 对应的输入框/文本域/contenteditable 中输入文本（会先清空原内容）；下拉框按选项文本选择。submit=true 时输入后按回车。',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'snapshot 返回的输入元素 ref' },
        text: { type: 'string', description: '要输入的文本' },
        submit: { type: 'boolean', description: '输入后是否按回车提交' }
      },
      required: ['ref', 'text']
    }
  },
  {
    name: 'browser_press',
    description: '向当前页面发送按键，如 Enter、Tab、Escape、Backspace、ArrowDown、PageDown；可用 modifiers=[control|shift|alt|meta]。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '按键名' },
        modifiers: { type: 'array', items: { type: 'string' }, description: '可选修饰键' }
      },
      required: ['key']
    }
  },
  {
    name: 'browser_scroll',
    description: '滚动当前网页（默认向下 600 像素），用于加载更多内容或查看下方数据。',
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down'], description: '滚动方向' },
        amount: { type: 'number', description: '像素数，默认 600' }
      }
    }
  },
  {
    name: 'browser_screenshot',
    description: '截取当前浏览器视口并返回图片。截图会保存到当前会话/任务目录（不放在 .zzwork 隐藏目录），便于用户直接查看；可用于确认页面布局、图表或填写结果。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'browser_focus',
    description: '把浏览器窗口带到前台并返回当前页面快照。需要用户手动登录、扫码或接管页面时使用，然后可 browser_wait 等待用户操作。浏览器未开启时会先弹窗询问用户是否允许使用浏览器。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'browser_wait',
    description: '等待一段时间（毫秒，最多 30000），用于等待页面异步加载或用户手动登录。',
    inputSchema: {
      type: 'object',
      properties: { ms: { type: 'number', description: '等待毫秒数' } }
    }
  },
  {
    name: 'browser_back',
    description: '浏览器后退。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'browser_forward',
    description: '浏览器前进。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'browser_reload',
    description: '刷新当前网页。',
    inputSchema: { type: 'object', properties: {} }
  }
]

async function runTool(name, args) {
  const a = args && typeof args === 'object' ? args : {}
  switch (name) {
    case 'browser_open': {
      const r = await call('/open', { url: a.url, snapshot: true, newTab: !!a.newTab })
      const warn = r.warning ? '注意：' + r.warning + '\n' : ''
      return { text: warn + (fmtSnapshot(r.snapshot) || fmtState(r)) + '\n' + fmtState(r) }
    }
    case 'browser_tabs': {
      const r = await call('/tabs', {})
      return { text: fmtTabs(r) }
    }
    case 'browser_new_tab': {
      const r = await call('/tab/new', { url: a.url })
      return { text: '已新建标签页。\n' + (fmtSnapshot(r.snapshot) || '') + '\n' + fmtState(r) }
    }
    case 'browser_switch_tab': {
      const r = await call('/tab/switch', { id: a.id })
      return { text: '已切换到标签页 ' + a.id + '。\n' + (fmtSnapshot(r.snapshot) || '') + '\n' + fmtState(r) }
    }
    case 'browser_close_tab': {
      const r = await call('/tab/close', { id: a.id })
      return { text: '已关闭标签页 ' + a.id + '。\n' + (fmtSnapshot(r.snapshot) || '') + '\n' + fmtState(r) }
    }
    case 'browser_snapshot': {
      const r = await call('/snapshot', {})
      return { text: fmtSnapshot(r.snapshot) }
    }
    case 'browser_click': {
      const r = await call('/click', { ref: a.ref })
      return { text: '已点击 ' + a.ref + '。\n' + fmtState(r) }
    }
    case 'browser_type': {
      const r = await call('/type', { ref: a.ref, text: a.text, submit: !!a.submit })
      const v = r.result && r.result.value !== undefined ? '\n当前值: ' + JSON.stringify(r.result.value) : ''
      return { text: '已输入到 ' + a.ref + '。' + v + '\n' + fmtState(r) }
    }
    case 'browser_press': {
      const r = await call('/press', { key: a.key, modifiers: a.modifiers })
      return { text: '已发送按键 ' + (r.key || a.key) + '。\n' + fmtState(r) }
    }
    case 'browser_scroll': {
      const r = await call('/scroll', { direction: a.direction, amount: a.amount })
      return { text: '已滚动 ' + (r.direction || a.direction || 'down') + ' ' + (r.amount || a.amount || 600) + 'px。\n' + fmtState(r) }
    }
    case 'browser_screenshot': {
      const r = await call('/screenshot', {})
      const content = [{ type: 'text', text: '截图已保存：' + r.path }]
      if (r.base64) content.push({ type: 'image', data: r.base64, mimeType: 'image/png' })
      return { content }
    }
    case 'browser_focus': {
      const f = await call('/focus', {})
      const r = await call('/snapshot', {})
      return { text: '浏览器已显示。\n' + fmtSnapshot(r.snapshot) + '\n' + fmtState(f) }
    }
    case 'browser_wait': {
      const r = await call('/wait', { ms: a.ms })
      return { text: '等待完成。\n' + fmtState(r) }
    }
    case 'browser_back': {
      const r = await call('/back', {})
      return { text: '已后退。\n' + fmtState(r) }
    }
    case 'browser_forward': {
      const r = await call('/forward', {})
      return { text: '已前进。\n' + fmtState(r) }
    }
    case 'browser_reload': {
      const r = await call('/reload', {})
      return { text: '已刷新。\n' + fmtState(r) }
    }
    default:
      throw new Error('未知工具：' + name)
  }
}

function send(msg) {
  try { process.stdout.write(JSON.stringify(msg) + '\n') } catch (e) { log('write failed: ' + e.message) }
}

function respond(id, result) { send({ jsonrpc: '2.0', id, result }) }
function error(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }) }

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const raw = String(line || '').trim()
  if (!raw) return
  let msg
  try { msg = JSON.parse(raw) } catch { log('invalid json'); return }
  const id = msg.id
  const method = msg.method
  if (method === 'initialize') {
    return respond(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'zzwork-browser', version: '1.0.0' }
    })
  }
  if (method === 'notifications/initialized') return
  if (method === 'ping') return respond(id, {})
  if (method === 'tools/list') return respond(id, { tools: TOOLS })
  if (method === 'tools/call') {
    const name = msg.params && msg.params.name
    const args = msg.params && msg.params.arguments
    return runTool(name, args).then((r) => {
      respond(id, { content: r.content || [{ type: 'text', text: r.text || '' }] })
    }).catch((e) => {
      if (e && e.denied) {
        return respond(id, {
          content: [{ type: 'text', text: '用户没有同意使用浏览器。请改用 API/Skill/WebFetch 等其它方式；如果确实必须用浏览器，先向用户说明为什么其它方式不可行，再询问是否允许。' }],
          isError: false
        })
      }
      if (e && e.needUserConfirm) {
        return respond(id, { content: [{ type: 'text', text: e.message || '浏览器未开启。' }], isError: false })
      }
      respond(id, { content: [{ type: 'text', text: '操作失败：' + ((e && e.message) || e) }], isError: true })
    })
  }
  if (id !== undefined) error(id, -32601, 'Method not found: ' + method)
})

rl.on('close', () => { setTimeout(() => process.exit(0), 30) })
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
log('ready')
