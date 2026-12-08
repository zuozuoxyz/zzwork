import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import { setView } from './_helpers.mjs'

// 本地 mock 的 vas-api：模拟 authorize → (SPA 中转/确认) → 回环回调 → token → userinfo。
// authorize 直接 302 到客户端回环（等价于「中转页已登录自动确认 + replace」的最终一跳）。
const records = { authorize: [], token: [], userinfo: 0 }
let mock = null

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(obj))
}

function startMock() {
  if (mock) return Promise.resolve(mock.base)
  const codes = new Map()     // code -> { challenge, redirectUri, used }
  const usedRefresh = new Set()
  let refreshSeq = 0

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')

    if (req.method === 'GET' && url.pathname === '/api/oauth/authorize') {
      const p = Object.fromEntries(url.searchParams.entries())
      records.authorize.push(p)
      if (p.client_id !== 'zzwork-desktop') return sendJson(res, 401, { error: 'invalid_client', error_description: '未知的 client_id' })
      if (p.code_challenge_method !== 'S256' || !p.code_challenge) return sendJson(res, 400, { error: 'invalid_request', error_description: 'code_challenge 非法' })
      if (!/^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(p.redirect_uri || '')) return sendJson(res, 400, { error: 'invalid_request', error_description: 'redirect_uri 非法' })
      const code = 'code-' + crypto.randomBytes(8).toString('hex')
      codes.set(code, { challenge: p.code_challenge, redirectUri: p.redirect_uri, used: false })
      const loc = `${p.redirect_uri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(p.state || '')}`
      res.writeHead(302, { location: loc, 'cache-control': 'no-store' })
      res.end()
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/oauth/token') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        let data = {}
        try { data = JSON.parse(body) } catch {}
        records.token.push(data)
        if (data.grant_type === 'authorization_code') {
          const rec = codes.get(data.code)
          const chal = b64url(crypto.createHash('sha256').update(String(data.code_verifier || '')).digest())
          if (!rec || rec.used || rec.challenge !== chal || rec.redirectUri !== data.redirect_uri) {
            return sendJson(res, 400, { error: 'invalid_grant', error_description: 'code/verifier 不匹配' })
          }
          rec.used = true
          return sendJson(res, 200, {
            access_token: 'at-' + crypto.randomBytes(8).toString('hex'),
            token_type: 'Bearer', expires_in: 3600,
            refresh_token: 'rt-' + crypto.randomBytes(6).toString('hex'),
            scope: 'openid profile'
          })
        }
        if (data.grant_type === 'refresh_token') {
          refreshSeq++
          const rt = String(data.refresh_token || '')
          if (!/^rt-/.test(rt) || usedRefresh.has(rt)) return sendJson(res, 400, { error: 'invalid_grant', error_description: 'refresh 已失效' })
          usedRefresh.add(rt)
          // 轮换：下发新的 refresh_token
          return sendJson(res, 200, {
            access_token: 'at-r-' + refreshSeq,
            token_type: 'Bearer', expires_in: 3600,
            refresh_token: 'rt-' + crypto.randomBytes(6).toString('hex'),
            scope: 'openid profile'
          })
        }
        return sendJson(res, 400, { error: 'unsupported_grant_type' })
      })
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/oauth/userinfo') {
      records.userinfo++
      const auth = String(req.headers.authorization || '')
      if (!/^Bearer at-/.test(auth)) return sendJson(res, 401, { error: 'invalid_token', error_description: '记录不存在或已使用' })
      return sendJson(res, 200, { sub: 'nio-001', name: '测试用户', email: 'test@nio.io', employee_no: 'E100', department: '汽车工程' })
    }

    res.writeHead(404)
    res.end()
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      server.unref()
      mock = { server, base: `http://127.0.0.1:${server.address().port}` }
      resolve(mock.base)
    })
  })
}

const refreshCount = () => records.token.filter((x) => x.grant_type === 'refresh_token').length

export default [
  {
    name: '账号视图：列出 NIO 并打开详情',
    async run(app) {
      const base = await startMock()
      await app.invoke('auth', 'config.set', { vendor: 'nio', apiBase: base })
      await setView(app, 'account')
      await app.waitFor(`document.querySelector('#accountBody').textContent.includes('NIO')`, 8000, '账号列表出现 NIO')
      await app.click('.item[data-vendor="nio"]')
      await app.waitFor(() => !!document.querySelector('#accLogin'), 8000, '登录按钮出现')
      assert.equal(await app.exists('#accLogout'), false, '未登录时不应有退出按钮')
      const txt = await app.text('#itemBody')
      assert.ok(txt.includes('未登录'), txt)
      const baseVal = await app.call(() => document.querySelector('#accApiBase').value)
      assert.ok(baseVal.includes(base), '详情应显示当前服务地址：' + baseVal)
    }
  },
  {
    name: 'NIO 登录：PKCE + 回环回调 + 换 token + userinfo',
    async run(app) {
      const r = await app.invoke('auth', 'login', { vendor: 'nio' })
      assert.equal(r.loggedIn, true, '应已登录')
      assert.equal(r.user && r.user.name, '测试用户')

      const a = records.authorize[records.authorize.length - 1]
      assert.equal(a.client_id, 'zzwork-desktop')
      assert.equal(a.response_type, 'code')
      assert.equal(a.code_challenge_method, 'S256')
      assert.ok(a.code_challenge && a.code_challenge.length >= 43, 'code_challenge 应为 S256 base64url')
      assert.match(a.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
      assert.ok(a.state && a.state.length > 0, '应带 state')

      const t = records.token.find((x) => x.grant_type === 'authorization_code')
      assert.ok(t && t.code && t.code_verifier, '应以 code + verifier 换 token')

      const rec = JSON.parse(await app.invoke('secrets', 'get', { key: 'zzwork.sso.nio' }))
      assert.ok(rec.access_token, '应保存 access_token')
      assert.ok(rec.refresh_token, '应保存 refresh_token')
      assert.equal(rec.user.name, '测试用户')
      assert.ok(records.userinfo >= 1, '应调用 userinfo')
    }
  },
  {
    name: '刷新令牌 single-flight（并发刷新仅一次请求）',
    async run(app) {
      const before = await app.invoke('auth', 'status', { vendor: 'nio' })
      assert.equal(before.loggedIn, true)
      const n0 = refreshCount()
      const [a, b] = await Promise.all([
        app.invoke('auth', 'refresh', { vendor: 'nio' }),
        app.invoke('auth', 'refresh', { vendor: 'nio' })
      ])
      assert.equal(a.loggedIn, true)
      assert.equal(b.loggedIn, true)
      assert.equal(refreshCount() - n0, 1, '并发刷新应被串行化为一次请求')
      // 轮换后旧 access_token 已被替换
      const rec = JSON.parse(await app.invoke('secrets', 'get', { key: 'zzwork.sso.nio' }))
      assert.match(rec.access_token, /^at-r-/, '刷新后应为新的 access_token')
    }
  },
  {
    name: '退出登录清除本地令牌',
    async run(app) {
      const r = await app.invoke('auth', 'logout', { vendor: 'nio' })
      assert.equal(r.loggedIn, false)
      assert.equal(await app.invoke('secrets', 'has', { key: 'zzwork.sso.nio' }), false)
      const st = await app.invoke('auth', 'status', { vendor: 'nio' })
      assert.equal(st.loggedIn, false)
    }
  },
  {
    name: 'UI 端到端：点击登录 → 已登录 → 退出',
    async run(app) {
      await setView(app, 'account')
      await app.click('.item[data-vendor="nio"]')
      await app.waitFor(() => !!document.querySelector('#accLogin'), 8000, '登录按钮')
      await app.click('#accLogin')
      await app.waitFor(() => !!document.querySelector('#accLogout'), 12000, '登录完成后出现退出按钮')
      const txt = await app.text('#itemBody')
      assert.ok(txt.includes('已登录') || txt.includes('测试用户'), txt)

      await app.click('#accLogout')
      await app.waitFor(() => !!document.querySelector('#accLogin'), 8000, '退出后回到未登录')
      const st = await app.invoke('auth', 'status', { vendor: 'nio' })
      assert.equal(st.loggedIn, false)
    }
  }
]
