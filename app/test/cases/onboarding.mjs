import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setView } from './_helpers.mjs'

// 本地 mock 的 vas-api：OAuth 登录 + /api/zzwork/onboarding/guide + /v1/messages 模型连通性测试。
// guideFail 用于验证「引导配置加载失败 → 重试」路径（先失败，点重试前再放开）。
const mockState = { guideFail: true, base: '', guideAuth: [], skillCommands: null }
let mock = null

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(obj))
}

function guidePayload(base) {
  return {
    model: {
      providerName: 'nio',
      baseUrl: base,
      modelId: 'deepseek-test',
      type: 'anthropic',
      proxy: '',
      apiKeyHelp: { text: '从测试平台获取 API Key', url: 'https://example.invalid/key' }
    },
    agents: [
      { id: 'claude-code', name: 'Claude Code', default: true },
      { id: 'codex', name: 'OpenAI Codex', default: false },
      { id: 'opencode', name: 'opencode', default: false }
    ],
    skills: [
      { id: 'lark-auth-check', name: '飞书 Skill', command: (mockState.skillCommands && mockState.skillCommands['lark-auth-check']) || 'echo lark' },
      { id: 'meegle', name: '飞书项目 Skill', command: (mockState.skillCommands && mockState.skillCommands.meegle) || 'echo meegle' },
      { id: 'jira-cli', name: 'jira Skill', command: (mockState.skillCommands && mockState.skillCommands['jira-cli']) || 'echo jiracli' }
    ]
  }
}

function startMock() {
  if (mock) return Promise.resolve(mock.base)
  const codes = new Map()
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const readBody = (cb) => { let b = ''; req.on('data', (c) => { b += c }); req.on('end', () => cb(b)) }

    if (req.method === 'GET' && u.pathname === '/api/oauth/authorize') {
      const p = Object.fromEntries(u.searchParams)
      if (p.client_id !== 'zzwork-desktop' || p.code_challenge_method !== 'S256' || !p.code_challenge) {
        return sendJson(res, 400, { error: 'invalid_request', error_description: '参数非法' })
      }
      const code = 'code-' + crypto.randomBytes(8).toString('hex')
      codes.set(code, { challenge: p.code_challenge, redirectUri: p.redirect_uri, used: false })
      res.writeHead(302, { location: `${p.redirect_uri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(p.state || '')}`, 'cache-control': 'no-store' })
      res.end()
      return
    }

    if (req.method === 'POST' && u.pathname === '/api/oauth/token') {
      return readBody((body) => {
        let data = {}
        try { data = JSON.parse(body) } catch {}
        if (data.grant_type === 'authorization_code') {
          const rec = codes.get(data.code)
          const chal = b64url(crypto.createHash('sha256').update(String(data.code_verifier || '')).digest())
          if (!rec || rec.used || rec.challenge !== chal) return sendJson(res, 400, { error: 'invalid_grant', error_description: 'code 不匹配' })
          rec.used = true
          return sendJson(res, 200, { access_token: 'at-' + crypto.randomBytes(8).toString('hex'), token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt-' + crypto.randomBytes(6).toString('hex'), scope: 'openid profile' })
        }
        return sendJson(res, 400, { error: 'unsupported_grant_type' })
      })
    }

    if (req.method === 'GET' && u.pathname === '/api/oauth/userinfo') {
      const auth = String(req.headers.authorization || '')
      if (!/^Bearer at-/.test(auth)) return sendJson(res, 401, { error: 'invalid_token' })
      return sendJson(res, 200, { sub: 'nio-001', name: '测试用户', email: 'test@nio.io', employee_no: 'E100', department: '汽车工程' })
    }

    if (req.method === 'GET' && u.pathname === '/api/zzwork/onboarding/guide') {
      mockState.guideAuth.push(String(req.headers.authorization || ''))
      if (mockState.guideFail) return sendJson(res, 500, { error_description: '引导配置暂不可用' })
      return sendJson(res, 200, guidePayload(mockState.base))
    }

    if (req.method === 'POST' && u.pathname === '/v1/messages') {
      return readBody(() => {
        if (String(req.headers['x-api-key'] || '') !== 'good') {
          return sendJson(res, 401, { error: { type: 'authentication_error', message: 'invalid x-api-key' } })
        }
        return sendJson(res, 200, { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'pong' }] })
      })
    }

    res.writeHead(404)
    res.end()
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      server.unref()
      mock = { server, base: `http://127.0.0.1:${server.address().port}` }
      mockState.base = mock.base
      resolve(mock.base)
    })
  })
}

async function clearProviders(app) {
  for (const p of (await app.store('providers.list')) || []) await app.store('providers.delete', { id: p.id })
  for (const m of (await app.store('models.list')) || []) await app.store('models.delete', { id: m.id })
}

const onbBtnHidden = () => `document.querySelector('#onboardBtn').hidden === true`
const errText = () => `(document.querySelector('#onbModelErr') && !document.querySelector('#onbModelErr').hidden) ? document.querySelector('#onbModelErr').textContent : ''`

export default [
  {
    name: '新手指引：登录后拉取引导失败可重试',
    async run(app, sb) {
      const base = await startMock()
      mockState.guideFail = true
      await app.invoke('auth', 'logout', { vendor: 'nio' })
      await clearProviders(app)
      await app.store('settings.set', { key: 'net:proxy', value: '' })
      await app.store('settings.set', { key: 'onboard:done:nio', value: '' })
      await app.invoke('auth', 'config.set', { vendor: 'nio', apiBase: base })

      await setView(app, 'account')
      await app.click('#accountRefreshBtn')
      await app.waitFor(() => !!document.querySelector('.item[data-vendor="nio"]'), 8000, '账号列表出现 NIO')
      await app.click('.item[data-vendor="nio"]')
      await app.waitFor(() => !!document.querySelector('#accLogin'), 8000, '登录按钮')
      await app.click('#accLogin')
      await app.waitFor(() => !!document.querySelector('#accLogout'), 15000, '登录完成')

      // 登录后自动打开新手指引；guide 返回 500 → 展示加载失败 + 重试
      await app.waitFor(() => !!document.querySelector('#onbRetry'), 15000, '引导配置加载失败页')
      const bodyTxt = await app.text('.onb-body')
      assert.ok(bodyTxt.includes('引导配置加载失败'), bodyTxt)

      // 放开 guide 后点重试 → 进入模型步骤，表单按 vas-api 预填
      mockState.guideFail = false
      await app.click('#onbRetry')
      await app.waitFor(() => !!document.querySelector('#onbProvName'), 15000, '模型配置表')

      assert.equal(await app.call(() => document.querySelector('#onbProvName').value), 'nio')
      assert.equal(await app.call(() => document.querySelector('#onbBaseUrl').value), base)
      assert.equal(await app.call(() => document.querySelector('#onbModelId').value), 'deepseek-test')
      assert.equal(await app.call(() => document.querySelector('#onbProxy').value), '')
      assert.ok(await app.call(() => document.querySelector('.onb-grid input[value="Anthropic"]').disabled), '接口类型应锁定')
      const line = await app.text('.onb-line')
      assert.ok(line.includes('从测试平台获取 API Key') && line.includes('获取 API Key'), line)
      assert.ok(mockState.guideAuth.some((h) => /^Bearer at-/.test(h)), '拉取引导应带登录令牌')
    }
  },
  {
    name: '新手指引：模型测试未通过不可前进，通过后落库',
    async run(app) {
      await app.setValue('#onbKey', 'bad')
      await app.click('#onbModelNext')
      await app.waitFor(errText() + '.includes("测试未通过")', 15000, '错误 key 测试失败提示')
      assert.ok((await app.text('#onbModelErr')).includes('API Key 无效'))
      // 仍在模型步骤
      assert.equal(await app.exists('#onbProvName'), true)

      await app.setValue('#onbKey', 'good')
      await app.click('#onbModelNext')
      await app.waitFor(() => !!document.querySelector('#onbAgentsNext'), 40000, '模型通过后进入智能体步骤')

      const providers = await app.store('providers.list')
      assert.equal(providers.length, 1)
      assert.equal(providers[0].type, 'anthropic')
      const p = providers[0]
      assert.equal(await app.invoke('secrets', 'get', { key: 'zzwork.key.provider.' + p.id }), 'good')
      assert.equal(await app.store('settings.get', { key: 'net:proxy', dflt: '' }), '')
      const models = await app.store('models.list')
      assert.equal(models.length, 1)
      assert.equal(models[0].model_id, 'deepseek-test')
      assert.equal(models[0].provider_id, p.id)
      assert.equal(!!models[0].is_default, true)
    }
  },
  {
    name: '新手指引：勾选未安装执行体自动安装并设默认',
    async run(app, sb) {
      // 默认勾选：claude-code（默认 + 已安装）、codex（已安装）；opencode 未安装
      const isChecked = (id) => `document.querySelector('input[data-agent=${JSON.stringify(id)}]').checked`
      await app.waitFor(() => !!document.querySelector('input[data-agent="claude-code"]'), 8000, '执行体列表')
      assert.equal(await app.eval(isChecked('claude-code')), true)
      assert.equal(await app.eval(isChecked('codex')), true)
      assert.equal(await app.eval(isChecked('opencode')), false)

      // 勾选 opencode → 安装
      await app.call(() => {
        const el = document.querySelector('input[data-agent="opencode"]')
        el.checked = true
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      })
      await app.click('#onbAgentsNext')
      await app.waitFor(() => !!document.querySelector('#onbSkillList'), 30000, '进入 Skills 步骤')

      assert.ok(fs.existsSync(sb.installLog), '应调用 npm 安装执行体')
      assert.ok(fs.readFileSync(sb.installLog, 'utf8').includes('install -g opencode-ai'), '应安装 opencode-ai')

      const local = (await app.store('envs.list')).find((e) => e.kind === 'local')
      // 安装后必须立刻刷新执行体探测缓存：否则下一步 Skills 仍按安装前的列表判断，
      // 会把刚装好的执行体当成未安装（用户需重启应用才能继续）。
      const detRaw = await app.store('settings.get', { key: 'zz:detect:' + local.id, dflt: '' })
      const det = JSON.parse(detRaw || '{}')
      assert.equal((det.list || []).find((a) => a.id === 'claude-code').ok, true, '安装后应刷新执行体缓存')
      assert.equal((det.list || []).find((a) => a.id === 'opencode').ok, true, '新安装的 opencode 应立即被探测到')
      const cfg = typeof local.config === 'string' ? JSON.parse(local.config) : (local.config || {})
      assert.equal(cfg.defaultAgent, 'claude-code', '应把 claude-code 设为默认执行体')
    }
  },
  {
    name: '新手指引：安装过程实时显示在对应 Skill 下方',
    async run(app) {
      // 尚在 Skills 步骤；默认全部勾选、均未安装
      await app.waitFor(() => !!document.querySelector('#onbSkillList'), 8000, 'Skills 步骤')
      const pending = await app.call(() => [...document.querySelectorAll('input[data-skill]')].filter((cb) => cb.checked && !cb.disabled).length)
      assert.ok(pending >= 1, '应有可安装的 Skill 被勾选')

      await app.click('#onbFinish')
      // 由大模型执行安装：流式过程写入该项下方日志；检测未通过时停留在本步并报错
      await app.waitFor(`(() => { const e = document.querySelector('#onbSkillErr'); return !!e && !e.hidden })()`, 60000, '安装未确认的错误提示')
      const log = await app.call(() => {
        const el = document.querySelector('[data-skill-log="lark-auth-check"]')
        return el ? { hidden: el.hidden, text: el.textContent } : null
      })
      assert.ok(log && log.hidden === false, '安装日志应可见')
      assert.ok(/›|Bash|CLAUDE|收到/.test(log.text), '日志应包含实时安装过程：' + JSON.stringify(String(log.text).slice(0, 200)))

      // 跳过收尾
      await app.click('#onbSkillsSkip')
      await app.waitFor(`!document.querySelector('.onb-mask')`, 8000, '向导关闭')
      await app.waitFor(onbBtnHidden(), 8000, '完成后标题栏入口隐藏')
      assert.equal(await app.store('settings.get', { key: 'onboard:done:nio', dflt: '' }), '1')
    }
  },
  {
    name: '新手指引：Skills 按 ~/.agents/skills 判定 + 再次运行跳过模型步骤',
    async run(app, sb) {
      // 预置 lark-auth-check 已安装（检测标志即该目录存在）
      fs.mkdirSync(path.join(sb.home, '.agents', 'skills', 'lark-auth-check'), { recursive: true })

      await setView(app, 'account')
      await app.click('.item[data-vendor="nio"]')
      await app.waitFor(() => !!document.querySelector('#accOnboard'), 8000, '运行新手指引按钮')
      await app.click('#accOnboard')
      // 已有可用 Anthropic 模型 → 直接进入智能体步骤，不显示模型步骤
      await app.waitFor(() => !!document.querySelector('#onbAgentsNext'), 40000, '进入智能体步骤')
      assert.equal(await app.exists('#onbProvName'), false, '模型已可用时不应再要求配置模型')

      await app.click('#onbAgentsNext')
      await app.waitFor(() => !!document.querySelector('#onbSkillList'), 15000, '进入 Skills 步骤')
      const rowText = (id) => {
        const cb = document.querySelector(`input[data-skill=${JSON.stringify(id)}]`)
        if (!cb) return null
        return { checked: cb.checked, disabled: cb.disabled, text: cb.closest('.onb-row').textContent }
      }
      const lark = await app.call(rowText, 'lark-auth-check')
      assert.ok(lark && lark.text.includes('已安装'), '~/.agents/skills 下存在即判定已安装：' + JSON.stringify(lark))
      assert.equal(lark.disabled, true, '已安装的 Skill 复选框应禁用')
      const meegle = await app.call(rowText, 'meegle')
      assert.ok(meegle && meegle.text.includes('未安装'), JSON.stringify(meegle))

      await app.click('.onb-x')
      await app.waitFor(`!document.querySelector('.onb-mask')`, 5000, '关闭向导')
    }
  },
  {
    name: '新手指引：安装中的提问被自动拒绝并继续（不阻塞）',
    async run(app, sb) {
      // 该目录在上一用例中被预置为「已安装」，这里清掉以便重新走安装流程
      fs.rmSync(path.join(sb.home, '.agents', 'skills', 'lark-auth-check'), { recursive: true, force: true })
      // 命令里带 [[ASK]]：假 claude 会发起 AskUserQuestion；新手指引应拒绝提问、让回合自行继续
      mockState.skillCommands = { 'lark-auth-check': '[[ASK]] 安装需要确认' }
      try {
        await setView(app, 'account')
        await app.click('.item[data-vendor="nio"]')
        await app.waitFor(() => !!document.querySelector('#accOnboard'), 8000, '运行新手指引按钮')
        await app.click('#accOnboard')
        await app.waitFor(() => !!document.querySelector('#onbAgentsNext'), 40000, '进入智能体步骤')
        await app.click('#onbAgentsNext')
        await app.waitFor(() => !!document.querySelector('#onbSkillList'), 15000, '进入 Skills 步骤')

        await app.click('#onbFinish')
        // 提问被拒绝后执行体应继续跑完（日志里出现它对 control_response 的后续输出），而不是卡在等待回答
        await app.waitFor(`(document.querySelector('[data-skill-log="lark-auth-check"]').textContent || '').includes('已回答')`, 40000, '拒绝提问后继续执行')
        assert.equal(await app.exists('.onb-skill .askcard'), false, '引导安装不应渲染交互式提问卡片')
        // 回合正常结束 → 走安装检测；目录不存在时停留在本步并提示（证明没有因等待回答而挂住）
        await app.waitFor(`(() => { const e = document.querySelector('#onbSkillErr'); return !!e && !e.hidden })()`, 60000, '安装检测提示')

        await app.click('#onbSkillsSkip')
        await app.waitFor(`!document.querySelector('.onb-mask')`, 8000, '向导关闭')
      } finally {
        mockState.skillCommands = null
      }
    }
  },
  {
    name: '新手指引：删除模型后重新登录自动弹出模型配置',
    async run(app) {
      // 删除全部模型（保留提供方与 Key）→ 不再有可用 Anthropic 模型
      for (const m of (await app.store('models.list')) || []) await app.store('models.delete', { id: m.id })
      assert.equal((await app.store('models.list')).length, 0)

      await setView(app, 'account')
      await app.click('.item[data-vendor="nio"]')
      await app.waitFor(() => !!document.querySelector('#accLogout') || !!document.querySelector('#accLogin'), 8000, '账号详情')
      // 先退出再重新登录，触发登录后的自动引导
      if (await app.exists('#accLogout')) await app.click('#accLogout')
      await app.waitFor(() => !!document.querySelector('#accLogin'), 8000, '退出后显示登录按钮')
      await app.click('#accLogin')
      await app.waitFor(() => !!document.querySelector('#accLogout'), 15000, '重新登录完成')
      // 完成标记仍为 1，但因缺少可用模型应自动重新打开并落到模型步骤
      await app.waitFor(() => !!document.querySelector('#onbProvName'), 15000, '自动打开模型配置步骤')
      await app.click('.onb-x')
      await app.waitFor(`!document.querySelector('.onb-mask')`, 5000, '关闭向导')
      assert.equal(await app.eval(onbBtnHidden()), false, '缺少模型时标题栏入口应保持可见')
    }
  }
]
