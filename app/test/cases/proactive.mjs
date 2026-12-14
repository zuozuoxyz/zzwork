import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setView } from './_helpers.mjs'

// 用假 CLI 覆盖真实 lark-cli / meegle / jira：whoami 探针走本地脚本、瞬时可控，
// 不受网络与真机安装状态影响（连接与否取决于测试环境里的 NIO 登录，这里不强制连接）。
function seedFakeClis(sb) {
  const write = (name, body) => fs.writeFileSync(path.join(sb.fakeBin, name), body, 'utf8')
  const FEISHU = '{"ok":true,"data":{"email":"tester@nio.com","name":"Tester"}}'
  const MEEGLE = '{"email":"tester@nio.com","name_cn":"Tester"}'
  write('lark-cli.cmd', `@echo off\r\necho ${FEISHU}\r\n`)
  write('meegle.cmd', `@echo off\r\necho ${MEEGLE}\r\n`)
  write('jira.cmd', '@echo off\r\necho tester\r\n')
  write('glab.cmd', '@echo off\r\necho glab version 1.36.0\r\n')
}

async function openProactive(app) {
  await app.click('#openProactiveBtn')
  await app.waitFor(() => document.querySelector('#pane-proactive')?.classList.contains('on'), 6000, '主动任务页打开')
}

// 主动任务 = 在需求便签左侧、面向 agent 主动发现待办的页面：
// 左信息源（飞书/飞书项目/Jira，用 CLI 取当前用户比对登录用户即连接）、右待处理（需确认，红点）。
// 待办落成隐藏任务（scope=proactive），点开进会话，执行体经 Skill 执行。
export default [
  {
    name: '主动任务：页面打开、信息源探测与空状态引导',
    async run(app, sb) {
      seedFakeClis(sb)
      await openProactive(app)
      await app.waitFor(`document.querySelectorAll('#proSources .prosrc').length >= 3`, 10000, '三个信息源卡片')
      const txt = await app.text('#proSources')
      assert.ok(txt.includes('飞书'), '应显示飞书信息源：' + txt)
      assert.ok(txt.includes('飞书项目'), '应显示飞书项目信息源：' + txt)
      assert.ok(txt.includes('Jira'), '应显示 Jira 信息源：' + txt)
      assert.ok(txt.includes('GitLab'), '应显示 GitLab 查询式信息源：' + txt)
      assert.ok(await app.call(() => document.querySelector('#openProactiveBtn').classList.contains('on')), '标题栏入口应高亮')
      // 尚无待办时展示空状态引导
      await app.waitFor(`!!document.querySelector('#proItems .pro-empty')`, 6000, '待处理空状态引导')
      await app.screenshot('proactive-page')
    }
  },
  {
    name: '主动任务：待办落成隐藏任务、红点与点开弹独立对话框，且不进常规任务树',
    async run(app, sb) {
      seedFakeClis(sb)
      const ts = Date.now()
      const tA = 'PR-测试-修复登录-' + ts
      const tB = 'PR-测试-升级依赖-' + ts
      const r = await app.invoke('proactive', 'ingest', {
        sourceId: 'jira',
        items: [
          { externalId: 'JIRA-' + ts + '-A', title: tA, summary: 'SSO 回调跳转错误，需要本人修复' },
          { externalId: 'JIRA-' + ts + '-B', title: tB, summary: '升级依赖版本以修复安全漏洞' }
        ]
      })
      assert.equal(r.created.length, 2, '应创建 2 个待办')

      const its = await app.invoke('proactive', 'items')
      assert.equal(its.filter((x) => x.name === tA || x.name === tB).length, 2, '待处理项应包含两条：' + JSON.stringify(its))

      // 落成隐藏任务：scope=proactive、meta.proactiveRole=item
      const tasks = await app.store('tasks.list')
      const hidden = tasks.find((t) => t.name === tA)
      assert.ok(hidden, '应落成隐藏任务')
      assert.equal(hidden.scope, 'proactive', '隐藏任务 scope 应为 proactive')

      // 打开页面：待处理卡片 + 红点徽标
      await openProactive(app)
      await app.waitFor(`document.querySelectorAll('#proItems .pitem').length >= 2`, 10000, '待处理卡片')
      await app.waitFor(`(() => { const c = document.querySelector('#proCount'); return !!c && c.textContent.includes('项') })()`, 6000, '待处理计数')
      await app.waitFor(`(() => { const b = document.querySelector('#openProactiveBadge'); return !!b && !b.hidden && Number(b.textContent) >= 2 })()`, 8000, '红点徽标')
      await app.screenshot('proactive-items')

      // 点条目 → 弹出独立对话框（不进入项目任务视图、不切换 activeTaskId）
      const beforeActive = await app.store('settings.get', { key: 'activeTaskId', dflt: '' })
      await app.click('#proItems .pitem')
      await app.waitFor(`!!document.querySelector('.zz-prodlg')`, 10000, '点条目应弹出独立对话框')
      assert.ok(await app.call(() => !document.querySelector('#pane-ai').classList.contains('on')), '不应切换到 AI/项目视图')
      const afterActive = await app.store('settings.get', { key: 'activeTaskId', dflt: '' })
      assert.equal(afterActive, beforeActive, '不应把待办设为项目任务（activeTaskId 不变）')
      await app.screenshot('proactive-dialog')
      await app.click('.zz-prodlg [data-act="close"]')
      await app.waitFor(`!document.querySelector('.zz-prodlg')`, 6000, '关闭对话框')

      // 隐藏任务出现在「任务列表」但不出现在常规任务树
      await setView(app, 'projects')
      const inTree = await app.call(
        (list) => [...document.querySelectorAll('.row[data-task]')].some((row) => list.some((n) => row.textContent.includes(n))),
        [tA, tB]
      )
      assert.equal(inTree, false, '主动任务不应出现在常规任务树')
      assert.ok((await app.store('tasks.list')).some((t) => t.name === tA), '隐藏任务仍留在任务列表（隐藏而非删除）')
    }
  },
  {
    name: '主动任务：连接弹出认证对话框（不跳转项目）、认证任务落成、未知源报错、未连接时不自动关闭',
    async run(app, sb) {
      seedFakeClis(sb)
      const r = await app.invoke('proactive', 'connect', { sourceId: 'jira' })
      assert.ok(r && r.taskId, '连接应返回认证任务：' + JSON.stringify(r))
      assert.ok(r.sessionId, '连接应返回认证会话：' + JSON.stringify(r))
      const metaOf = (t) => { try { return JSON.parse(typeof t.meta === 'string' ? t.meta : '{}') || {} } catch { return {} } }
      const conn = (await app.store('tasks.list')).find((t) => t.scope === 'proactive' && metaOf(t).proactiveRole === 'connector')
      assert.ok(conn, '应落成一个连接任务')
      assert.equal(metaOf(conn).source, 'jira', '连接任务应归属于 jira')
      assert.equal(conn.id, r.taskId, '返回的任务应即连接任务')
      // 未知信息源应报错
      await assert.rejects(() => app.invoke('proactive', 'connect', { sourceId: 'nope' }), /未知信息源/)

      // UI：点某信息源的「连接」应弹出认证对话框（在对话框里跑 AI 认证，而不是跳进项目），
      // 且始终停留在主动任务页。
      await openProactive(app)
      await app.waitFor(`document.querySelectorAll('#proSources .prosrc').length >= 3`, 8000, '信息源卡片')
      await app.call(() => {
        const btn = document.querySelector('#proSources .prosrc[data-src="feishu"] [data-act="connect"]')
        if (!btn) throw new Error('飞书连接按钮不存在')
        btn.click(); return true
      })
      await app.waitFor(`!!document.querySelector('.zz-authdlg')`, 8000, '点连接应弹出认证对话框')
      assert.ok(await app.call(() => !document.querySelector('#pane-ai').classList.contains('on')), '连接不应跳转到 AI/项目视图')
      assert.ok(await app.call(() => document.querySelector('#pane-proactive').classList.contains('on')), '应仍停留在主动任务页')
      await app.screenshot('proactive-connect')

      // 认证回合结束但并未真正连上（测试环境无 NIO 登录）：对话框不应被误关，而是保持打开并给出「重试认证」。
      await app.waitFor(`!!document.querySelector('.zz-authdlg .aretry')`, 15000, '未连接时回合结束应保持打开并给出重试')
      const st = await app.text('.zz-authdlg .ahd .astate')
      assert.ok(/未连接|未完成/.test(st), '应显示未连接状态：' + st)
      assert.ok(await app.call(() => !!document.querySelector('.zz-authdlg')), '未连接时对话框应仍然打开')
      // 手动关闭
      await app.click('.zz-authdlg [data-act="close"]')
      await app.waitFor(`!document.querySelector('.zz-authdlg')`, 6000, '手动关闭对话框')
    }
  },
  {
    name: '主动任务：检查在处理区顶部显示每个信息源的进度并进入终态',
    async run(app, sb) {
      seedFakeClis(sb)
      await openProactive(app)
      await app.waitFor(`document.querySelectorAll('#proSources .prosrc').length >= 3`, 10000, '信息源卡片')
      await app.click('#proCheckAllBtn')
      // 进度区出现每个信息源的进度行（未连接会以「跳过」进入终态）
      await app.waitFor(`document.querySelectorAll('#proProgress .pprog').length >= 1`, 10000, '进度行出现')
      // 全部结束：进度区可见、按钮恢复、无进行中转圈
      await app.waitFor(`(() => {
        const box = document.querySelector('#proProgress')
        const btn = document.querySelector('#proCheckAllBtn')
        const lbl = document.querySelector('#proCheckAllLabel')
        const rows = [...document.querySelectorAll('#proProgress .pprog')]
        const settled = rows.length >= 1 && rows.every((r) => !r.querySelector('.ppspin'))
        return box && !box.hidden && settled && btn && !btn.disabled && lbl && lbl.textContent === '检查全部'
      })()`, 15000, '检查结束、进度行进入终态')
      await app.screenshot('proactive-check-progress')
    }
  },
  {
    name: '主动任务：每个信息源列出可选的获取信息项，默认全选、取消勾选可持久化',
    async run(app, sb) {
      seedFakeClis(sb)
      // 恢复默认（普通源全部勾选；GitLab 查询式默认不选），避免受其它用例影响
      for (const id of ['feishu', 'meego', 'jira', 'gitlab']) await app.invoke('proactive', 'setChecks', { sourceId: id, ids: null })
      await openProactive(app)
      await app.waitFor(`document.querySelectorAll('#proSources .prosrc').length >= 3`, 10000, '信息源卡片')

      // 每个源都列出获取项；普通源默认全选，查询式（GitLab）默认不选
      const total = await app.call(() => document.querySelectorAll('#proSources .pcheck input').length)
      assert.ok(total >= 12, '各源应各列出获取项（含 GitLab，合计≥12）：' + total)
      const allChecked = await app.call(() => [...document.querySelectorAll('#proSources .prosrc:not([data-src="gitlab"]) .pcheck input')].every((x) => x.checked))
      assert.equal(allChecked, true, '默认应全选（查询式信息源除外）')
      const gitlabChecked = await app.call(() => [...document.querySelectorAll('#proSources .prosrc[data-src="gitlab"] .pcheck input')].some((x) => x.checked))
      assert.equal(gitlabChecked, false, 'GitLab 查询式默认不勾选')
      const srcs = await app.invoke('proactive', 'sources')
      for (const s of srcs) {
        assert.ok(Array.isArray(s.checks) && s.checks.length >= 3, s.id + ' 应列出获取项')
        if (s.kind === 'query') assert.ok(s.checks.every((c) => !c.selected), s.id + ' 查询式默认不选')
        else assert.ok(s.checks.every((c) => c.selected), s.id + ' 默认全选')
      }

      // 时间范围：首轮默认「最近 30 天」；有游标后显示「上次检查后」并以其为起点
      const before = srcs.find((x) => x.id === 'feishu')
      assert.equal(before.scanFirst, true, '首轮应无游标')
      assert.equal(before.scanLabel, '最近 30 天', '首轮范围应为最近 30 天')
      assert.ok(Math.abs(before.scanSince - (Date.now() - 30 * 24 * 3600 * 1000)) < 60000, '首轮起点约为 30 天前：' + before.scanSince)
      const ts0 = Date.now() - 3600 * 1000
      await app.store('settings.set', { key: 'proactive:lastCheck', value: JSON.stringify({ feishu: ts0 }) })
      const withCursor = (await app.invoke('proactive', 'sources')).find((x) => x.id === 'feishu')
      assert.equal(withCursor.scanFirst, false, '有游标后应为增量')
      assert.equal(withCursor.scanLabel, '上次检查后', '有游标后范围应为上次检查后')
      assert.equal(withCursor.scanSince, ts0, '起点应为游标时间')
      await app.store('settings.set', { key: 'proactive:lastCheck', value: '{}' })

      // 取消飞书第一个获取项 → 持久化，且仅该项为 false
      const firstId = await app.call(() => {
        const cb = document.querySelector('.prosrc[data-src="feishu"] input[data-check]')
        if (!cb) throw new Error('飞书无获取项复选框')
        if (!cb.checked) throw new Error('取消前应处于勾选态')
        cb.click()
        return cb.getAttribute('data-check')
      })
      let saved = false
      for (let i = 0; i < 25; i++) {
        const s = (await app.invoke('proactive', 'sources')).find((x) => x.id === 'feishu')
        const c = s && (s.checks || []).find((x) => x.id === firstId)
        if (c && c.selected === false) { saved = true; break }
        await new Promise((r) => setTimeout(r, 100))
      }
      assert.ok(saved, '取消勾选应持久化到后端')
      const feishu = (await app.invoke('proactive', 'sources')).find((x) => x.id === 'feishu')
      assert.ok(feishu.checks.filter((x) => x.id !== firstId).every((x) => x.selected), '其它项应仍勾选')
      await app.screenshot('proactive-checks')

      // 某源一项都不选时，「检查」应跳过并给出「未选择获取项」
      await app.invoke('proactive', 'setChecks', { sourceId: 'feishu', ids: [] })
      const r = await app.invoke('proactive', 'check', { sourceId: 'feishu' })
      assert.ok(r.results[0] && /未选择/.test(r.results[0].error || ''), '空选择应跳过：' + JSON.stringify(r))
    }
  },
  {
    name: '主动任务：采纳/忽略采集为反馈、改后采纳识别，CLAUDE.md 偏好与手动训练',
    async run(app, sb) {
      seedFakeClis(sb)
      const ts = Date.now()
      const tA = 'PR-采纳-' + ts
      const tB = 'PR-忽略-' + ts
      const tC = 'PR-改后-' + ts
      const ext = { A: 'JA-' + ts, B: 'JB-' + ts, C: 'JC-' + ts }
      const ing = await app.invoke('proactive', 'ingest', {
        sourceId: 'jira',
        items: [
          { externalId: ext.A, title: tA, summary: '需要 A' },
          { externalId: ext.B, title: tB, summary: '噪音 B' },
          { externalId: ext.C, title: tC, summary: '需要 C' }
        ]
      })
      assert.equal(ing.created.length, 3, '应创建 3 个待办')
      const byExt = async (id) => (await app.store('tasks.list')).find((t) => { try { return JSON.parse(t.meta).externalId === id } catch { return false } })
      const idA = (await byExt(ext.A)).id
      const idB = (await byExt(ext.B)).id
      const idC = (await byExt(ext.C)).id

      // 直接采纳 → adopt；忽略 → ignore
      const ra = await app.invoke('proactive', 'decide', { taskId: idA, decision: 'adopt' })
      assert.equal(ra.decision, 'adopt', '直接采纳应为 adopt：' + JSON.stringify(ra))
      const rb = await app.invoke('proactive', 'decide', { taskId: idB, decision: 'ignore' })
      assert.equal(rb.decision, 'ignore', '忽略应为 ignore')
      // 先改标题再采纳 → adopt_edited（额外对话/修改后采纳）
      await app.store('tasks.update', { id: idC, patch: { name: tC + '-已改' } })
      const rc = await app.invoke('proactive', 'decide', { taskId: idC, decision: 'adopt' })
      assert.equal(rc.decision, 'adopt_edited', '改后再采纳应为 adopt_edited：' + JSON.stringify(rc))

      // items() 暴露 decision，供前端展示「已采纳/已忽略」
      const its = await app.invoke('proactive', 'items')
      assert.equal(its.find((x) => x.id === idA).decision, 'adopt', 'items 应带 adopt')
      assert.equal(its.find((x) => x.id === idB).decision, 'ignore', 'items 应带 ignore')
      assert.equal(its.find((x) => x.id === idC).decision, 'adopt_edited', 'items 应带 adopt_edited')

      // 反馈日志落三条（含改后采纳标记）
      const fb = (await app.invoke('proactive', 'feedback')).filter((f) => [ext.A, ext.B, ext.C].includes(f.externalId))
      assert.equal(fb.length, 3, '反馈日志应有 3 条：' + JSON.stringify(fb))
      assert.equal(fb.find((f) => f.externalId === ext.C).decision, 'adopt_edited', '反馈应记改后采纳')
      assert.equal(fb.find((f) => f.externalId === ext.B).decision, 'ignore', '反馈应记忽略')

      // 偏好文件：人工段 + 学习段标记（可编辑/可注入）
      const prefs = await app.invoke('proactive', 'prefs')
      assert.ok(/MANUAL:BEGIN/.test(prefs) && /LEARNED:BEGIN/.test(prefs), 'CLAUDE.md 应含人工/学习段标记')

      // 手动训练：假执行体回合结束即视为成功；训练后人工段标记仍保留（不被覆盖）
      const tr = await app.invoke('proactive', 'train', { force: true })
      assert.ok(tr && tr.ok, '手动训练应成功：' + JSON.stringify(tr))
      const prefs2 = await app.invoke('proactive', 'prefs')
      assert.ok(/MANUAL:BEGIN/.test(prefs2) && /LEARNED:BEGIN/.test(prefs2), '训练后仍保留人工/学习段')

      // UI：页签分流——进行中显示已采纳，忽略页签显示已忽略
      await openProactive(app)
      await app.waitFor(`document.querySelectorAll('#proItems .pitem.decided').length >= 2`, 10000, '进行中已决卡片渲染')
      const activeTxt = await app.text('#proItems')
      assert.ok(activeTxt.includes('已采纳'), '进行中应显示「已采纳」：' + activeTxt.slice(0, 200))
      await app.click('#proTabs [data-tab="ignored"]')
      await app.waitFor(`!!document.querySelector('#proItems .pitem[data-task="${idB}"]')`, 10000, '忽略页签卡片')
      const ignoredTxt = await app.text('#proItems')
      assert.ok(ignoredTxt.includes('已忽略'), '忽略页签应显示「已忽略」：' + ignoredTxt.slice(0, 200))
      await app.screenshot('proactive-decided')
      await app.click('#proTabs [data-tab="active"]')

      // 未知决定应报错
      await assert.rejects(() => app.invoke('proactive', 'decide', { taskId: idA, decision: 'nope' }), /未知决定/)
    }
  },
  {
    name: '主动任务：GitLab 查询式信息源默认不参与检查、连接后可勾选参与',
    async run(app, sb) {
      seedFakeClis(sb)
      // 模拟已认证：gitlab-cli 真实落盘到 ~/.magic_skills/gitlab/.gitlab_auth_env（鉴权以该文件为准，
      // 而非连接会话标记），这里写同一个文件，覆盖「连上了却报未连接」的真实场景。
      const glDir = path.join(sb.home, '.magic_skills', 'gitlab')
      fs.mkdirSync(glDir, { recursive: true })
      const glEnv = path.join(glDir, '.gitlab_auth_env')
      fs.writeFileSync(glEnv, 'export GITLAB_TOKEN=fake-token\nexport GITLAB_HOST=git.nevint.com\nexport GITLAB_LOGIN=tester\n', 'utf8')
      await app.invoke('proactive', 'setChecks', { sourceId: 'gitlab', ids: null })
      const srcs = await app.invoke('proactive', 'sources')
      const g = srcs.find((s) => s.id === 'gitlab')
      assert.ok(g, '应有 GitLab 信息源')
      assert.equal(g.kind, 'query', 'GitLab 应为查询式：' + JSON.stringify(g))
      assert.equal(g.authed, true, '读到 token 文件应视为已认证：' + JSON.stringify(g))
      assert.equal(g.connected, true, '认证成功即应视为已连接（无需连接会话标记）：' + JSON.stringify(g))
      assert.equal(g.identity, 'tester', '身份应取 GITLAB_LOGIN：' + JSON.stringify(g))
      assert.ok(g.checks.length >= 1, '应列出获取项')
      assert.ok(g.checks.every((c) => !c.selected), '默认不勾选任何获取项')

      // 默认不参与「检查全部」：不产生 GitLab 的进度/错误行（其余源在此环境均未连接，会快速跳过）
      const r = await app.invoke('proactive', 'check', {})
      assert.ok(!(r.results || []).some((x) => x.sourceId === 'gitlab'), '默认不应检查 GitLab：' + JSON.stringify(r.results))

      // UI：未勾选时「检查」禁用；勾选一项后启用并持久化
      await openProactive(app)
      await app.waitFor(`document.querySelectorAll('#proSources .prosrc[data-src="gitlab"]').length >= 1`, 10000, 'GitLab 卡片')
      const dis0 = await app.call(() => {
        const b = document.querySelector('#proSources .prosrc[data-src="gitlab"] [data-act="check"]')
        return !!b && b.disabled
      })
      assert.equal(dis0, true, '未勾选时 GitLab「检查」应禁用')
      await app.call(() => {
        const cb = document.querySelector('.prosrc[data-src="gitlab"] input[data-check]')
        if (!cb) throw new Error('GitLab 无获取项')
        cb.click(); return true
      })
      await app.waitFor(`(() => { const b = document.querySelector('#proSources .prosrc[data-src="gitlab"] [data-act="check"]'); return !!b && !b.disabled })()`, 6000, '勾选后「检查」启用')
      const g2 = (await app.invoke('proactive', 'sources')).find((s) => s.id === 'gitlab')
      assert.ok(g2.checks.some((c) => c.selected), '勾选应持久化')
      await app.screenshot('proactive-gitlab')

      // 复位
      await app.invoke('proactive', 'setChecks', { sourceId: 'gitlab', ids: null })
      try { fs.rmSync(glEnv, { force: true }) } catch {}
      await app.store('settings.set', { key: 'proactive:connected', value: '{}' })
    }
  },
  {
    name: '主动任务：待处理显示解决步骤与执行/忽略按钮，未知待办执行报错',
    async run(app, sb) {
      seedFakeClis(sb)
      const ts = Date.now()
      const title = 'PR-方案-' + ts
      const ing = await app.invoke('proactive', 'ingest', {
        sourceId: 'jira',
        items: [{
          externalId: 'JP-' + ts, title, summary: '需要开通 GitLab 权限',
          verify: '查了该项目权限列表，确实没有该用户',
          steps: ['调用 gitlab-cli 开通 read_api 权限', '回复需求人：已开通']
        }]
      })
      assert.equal(ing.created.length, 1, '应创建 1 个待办')
      const it = (await app.invoke('proactive', 'items')).find((x) => x.id === ing.created[0])
      assert.deepEqual(it.steps, ['调用 gitlab-cli 开通 read_api 权限', '回复需求人：已开通'], 'items 应透出解决步骤：' + JSON.stringify(it.steps))
      assert.ok(it.verify, 'items 应透出核实结论')

      // UI：卡片显示有序解决步骤 + 执行/忽略按钮
      await openProactive(app)
      await app.waitFor(`document.querySelectorAll('#proItems .pitem[data-task="${it.id}"] .pisteps li').length === 2`, 10000, '解决步骤列表')
      const btns = await app.call((id) => {
        const card = document.querySelector(`#proItems .pitem[data-task="${id}"]`)
        if (!card) return null
        return [...card.querySelectorAll('.piact [data-act]')].map((b) => b.getAttribute('data-act'))
      }, it.id)
      assert.deepEqual(btns, ['run', 'ignore'], '应有执行/忽略按钮：' + JSON.stringify(btns))
      await app.screenshot('proactive-plan')

      // 点卡片 → 独立对话框里同样展示解决步骤与执行/忽略
      await app.click(`#proItems .pitem[data-task="${it.id}"] .pit`)
      await app.waitFor(`!!document.querySelector('.zz-prodlg')`, 8000, '点卡片弹出独立对话框')
      await app.waitFor(`document.querySelectorAll('.zz-prodlg .ppsteps li').length === 2`, 6000, '对话框展示解决步骤')
      const dlgActs = await app.call(() => [...document.querySelectorAll('.zz-prodlg [data-act]')].map((b) => b.getAttribute('data-act')))
      assert.ok(dlgActs.includes('exec') && dlgActs.includes('ignore'), '对话框应有执行/忽略：' + JSON.stringify(dlgActs))
      await app.screenshot('proactive-dialog-plan')
      await app.click('.zz-prodlg [data-act="close"]')
      await app.waitFor(`!document.querySelector('.zz-prodlg')`, 6000, '关闭对话框')

      // 未知待办执行应报错（不触发真实执行回合）
      await assert.rejects(() => app.invoke('proactive', 'execute', { taskId: 'nope' }), /待办不存在/)
    }
  },
  {
    name: '主动任务：检查遇到未连接信息源直接跳过并提示去「连接」，不卡住',
    async run(app, sb) {
      seedFakeClis(sb)
      // 强制未登录 NIO：飞书即便 CLI 可跑，也因无法核对身份被判为未连接（而非误判已连接）。
      try { await app.invoke('auth', 'logout', { vendor: 'nio' }) } catch {}
      await app.invoke('proactive', 'setChecks', { sourceId: 'feishu', ids: null })
      const started = Date.now()
      const r = await app.invoke('proactive', 'check', { sourceId: 'feishu' })
      assert.ok(Date.now() - started < 20000, '检查未连接源应快速返回、不卡住')
      const res = (r.results || [])[0]
      assert.ok(res, '应返回飞书的检查结果：' + JSON.stringify(r))
      assert.equal(res.ok, false, '未连接应判失败/跳过（不应跑侦察回合）：' + JSON.stringify(res))
      assert.ok(/连接/.test(res.error || ''), '跳过原因应提示去「连接」重新认证：' + res.error)
    }
  },
  {
    name: '主动任务：两阶段核实中/自动丢弃不展示，ready 只展示执行动作',
    async run(app, sb) {
      const ts = Date.now()
      const mk = async (stage, ext, extra = {}) => {
        const dir = path.join(sb.work, 'pro-two-' + ext)
        fs.mkdirSync(dir, { recursive: true })
        const meta = { proactiveRole: 'item', source: 'jira', externalId: ext, summary: 'sum-' + ext, proactiveStage: stage, ...extra }
        const t = await app.store('tasks.create', {
          dto: { name: '两阶段-' + ext, type: 'proactive', scope: 'proactive', status: 'todo', path: dir, meta: JSON.stringify(meta) }
        })
        return { id: t.id, dir }
      }
      const dropped = await mk('dropped', 'drop-' + ts)
      const verifying = await mk('verifying', 'verifying-' + ts)
      const ready = await mk('ready', 'ready-' + ts, {
        actions: ['回复 A：已处理', '记录结果'], steps: ['回复 A：已处理', '记录结果'],
        verify: '核实依据 X', verifiedAt: Date.now()
      })
      try {
        const its = await app.invoke('proactive', 'items')
        const droppedIt = its.find((x) => x.id === dropped.id)
        const verifyingIt = its.find((x) => x.id === verifying.id)
        assert.ok(droppedIt && droppedIt.bucket === 'ignored', '自动丢弃项应进入忽略页签')
        assert.ok(verifyingIt && verifyingIt.bucket === 'active', '核实中项应留在进行中')
        const r = its.find((x) => x.id === ready.id)
        assert.ok(r && r.bucket === 'active', 'ready 项应展示在进行中')
        assert.deepEqual(r.steps, ['回复 A：已处理', '记录结果'], '展示的应是纯执行动作')
        assert.equal(r.verify, '核实依据 X')
        assert.equal(r.judged, true, '应标记有判断过程')
      } finally {
        for (const x of [dropped, verifying, ready]) {
          try { await app.store('tasks.delete', { id: x.id }) } catch {}
          fs.rmSync(x.dir, { recursive: true, force: true })
        }
      }
    }
  }
]
