import assert from 'node:assert/strict'
import { startFakeAI } from '../harness.mjs'
import { setView, createTaskUI } from './_helpers.mjs'

// 笔记 + llmwiki：笔记库建模为隐藏内部任务，复用三面板与对话；笔记原文做检索（保存即更新）。
export default [
  {
    name: '笔记：笔记库为隐藏内部任务，不出现在项目树',
    async run(app) {
      const v = await app.invoke('notes', 'ensureVault')
      assert.ok(v && v.taskId, 'ensureVault 应返回 taskId')
      assert.ok(v.path, 'ensureVault 应返回目录')
      const t = await app.store('tasks.get', { id: v.taskId })
      assert.ok(t, '笔记库任务应存在')
      assert.equal(t.scope, 'note', '笔记库 scope 应为 note')
      assert.ok((await app.store('tasks.list')).some((x) => x.id === v.taskId), '笔记库应在任务列表内')

      await setView(app, 'projects')
      assert.equal(await app.exists(`.row[data-task="${v.taskId}"]`), false, '项目树不应出现笔记库')
    }
  },
  {
    name: '笔记：新建/列表/读取/检索/概要与实时更新',
    async run(app) {
      const r = await app.invoke('notes', 'create', { name: '番茄工作法' })
      assert.ok(r && r.path, '新建应返回路径')
      assert.equal(r.name, '番茄工作法', '新建标题应一致')

      const list = await app.invoke('notes', 'list', { q: '' })
      assert.ok(list.some((n) => n.path === r.path), '列表应含新笔记')

      const body = '# 番茄工作法\n\n专注 25 分钟，休息 5 分钟。'
      await app.invoke('notes', 'write', { path: r.path, content: body })
      assert.equal(await app.invoke('notes', 'read', { path: r.path }), body, '读取应与写入一致')

      let wq = await app.invoke('notes', 'wikiQuery', { q: '番茄' })
      assert.ok((wq.results || []).some((x) => x.name === '番茄工作法'), '检索应命中该笔记')
      assert.ok((wq.results || []).every((x) => x.path && typeof x.excerpt === 'string'), '检索结果应含文件路径与片段')
      // limit 参数可返回更多（供面板搜索列出相关文件）
      const wqAll = await app.invoke('notes', 'wikiQuery', { q: '番茄', limit: 60 })
      assert.ok((wqAll.results || []).length >= (wq.results || []).length, 'limit 应可放宽返回数量')

      // 保存即更新：再次写入后立即能检索到新内容
      await app.invoke('notes', 'write', { path: r.path, content: body + '\n\n补充：四轮后长休 15-30 分钟。' })
      wq = await app.invoke('notes', 'wikiQuery', { q: '长休' })
      assert.ok((wq.results || []).some((x) => /长休/.test(x.excerpt)), '写入后应立即命中新内容')

      const sum = await app.invoke('notes', 'summary')
      assert.ok(typeof sum === 'string' && sum.includes('番茄工作法'), '概要应含笔记标题')

      assert.ok((await app.invoke('notes', 'list', { q: '番茄' })).some((n) => n.path === r.path), '搜索命中')
      assert.ok(!(await app.invoke('notes', 'list', { q: '不存在的关键字xyz' })).some((n) => n.path === r.path), '不匹配应被过滤')
    }
  },
  {
    name: '笔记：笔记本（目录）新建/嵌套/移动/重命名/删除',
    async run(app) {
      // 根下建笔记本
      const book = await app.invoke('notes', 'createNotebook', { name: '工作' })
      assert.ok(book && book.path, '应返回笔记本目录')
      // 笔记本内建子笔记本
      const sub = await app.invoke('notes', 'createNotebook', { name: '周报', dir: book.path })
      assert.ok(sub.path.startsWith(book.path), '子笔记本应位于父笔记本内')

      // 笔记本内建笔记
      const n = await app.invoke('notes', 'create', { name: '本周计划', dir: sub.path })
      assert.equal(n.folder.split('/').slice(-2).join('/'), '工作/周报', '笔记应位于嵌套笔记本内')

      // 树结构
      let tree = await app.invoke('notes', 'tree')
      const wb = tree.dirs.find((d) => d.name === '工作')
      assert.ok(wb, '树应含「工作」笔记本')
      const zb = wb.dirs.find((d) => d.name === '周报')
      assert.ok(zb, '「工作」内应含「周报」子笔记本')
      assert.ok(zb.notes.some((x) => x.path === n.path), '「周报」应含该笔记')

      // 面板应渲染笔记本树（可折叠）
      await setView(app, 'notes')
      await app.waitFor(`[...document.querySelectorAll('#notesList .bookrow')].some(r => r.textContent.includes('工作'))`, 8000, '面板应渲染笔记本行')
      assert.ok(await app.call(() => [...document.querySelectorAll('#notesList .bookrow')].some(r => r.textContent.includes('周报'))), '展开时应渲染子笔记本')
      await app.call(() => {
        const row = [...document.querySelectorAll('#notesList .bookrow')].find((r) => r.textContent.includes('工作'))
        row.click(); return true
      })
      await app.waitFor(`![...document.querySelectorAll('#notesList .bookrow')].some(r => r.textContent.includes('周报'))`, 8000, '折叠后子笔记本应隐藏')
      await app.call(() => {
        const row = [...document.querySelectorAll('#notesList .bookrow')].find((r) => r.textContent.includes('工作'))
        row.click(); return true
      })

      // 一键收起 / 展开
      await app.click('#notesCollapseAllBtn')
      await app.waitFor(`![...document.querySelectorAll('#notesList .bookrow')].some(r => r.textContent.includes('周报'))`, 8000, '一键收起后子笔记本应隐藏')
      await app.click('#notesExpandAllBtn')
      await app.waitFor(`[...document.querySelectorAll('#notesList .bookrow')].some(r => r.textContent.includes('周报'))`, 8000, '一键展开后子笔记本应显示')

      // 移动到根
      const moved = await app.invoke('notes', 'move', { path: n.path, dir: null })
      assert.equal(moved.folder, '', '移动后应在根目录')
      assert.equal(await app.invoke('notes', 'read', { path: moved.path }), '# 本周计划\n\n', '移动后内容不变')

      // 重命名笔记本
      const ren = await app.invoke('notes', 'renameNotebook', { path: sub.path, name: '周报归档' })
      assert.equal(ren.name, '周报归档', '重命名后名称应更新')

      // 删除（空）笔记本
      await app.invoke('notes', 'deleteNotebook', { path: ren.path, force: true })
      tree = await app.invoke('notes', 'tree')
      const wb2 = tree.dirs.find((d) => d.name === '工作')
      assert.ok(wb2 && !wb2.dirs.some((d) => d.name === '周报归档'), '删除后子笔记本应消失')

      // 笔记本路径越界应被拒绝
      let threw = false
      try { await app.invoke('notes', 'create', { name: '越界', dir: 'C:/Windows' }) } catch { threw = true }
      assert.ok(threw, '越界目录应被拒绝')

      // 清理：删除“工作”笔记本与移出的笔记
      await app.invoke('notes', 'deleteNotebook', { path: book.path, force: true })
      await app.invoke('notes', 'delete', { path: moved.path })
    }
  },
  {
    name: '笔记：活动栏入口、左侧列表与编辑区 tab 及三面板',
    async run(app) {
      await setView(app, 'notes')
      await app.waitFor(`(() => { const p = document.querySelector('#panel-notes'); return !!p && p.classList.contains('on') })()`, 8000, '笔记侧栏显示')
      // 未选择任何笔记时编辑区显示 AI 对话，而不是空白的新建笔记页
      await app.waitFor(`document.querySelector('#pane-ai').classList.contains('on')`, 8000, '未选笔记时应显示 AI 对话')

      await app.waitFor(`[...document.querySelectorAll('#notesList .noterow')].some(r => r.textContent.includes('番茄工作法'))`, 8000, '列表应含笔记')

      await app.call(() => {
        const row = [...document.querySelectorAll('#notesList .noterow')].find((r) => r.textContent.includes('番茄工作法'))
        if (!row) throw new Error('未找到笔记行')
        // 单击像文件一样在 tab 中打开（富文本所见即所得）
        row.click()
        return true
      })
      await app.waitFor(`(() => { const p = document.querySelector('#pane-note'); return !!p && p.classList.contains('on') })()`, 8000, '打开笔记后显示笔记编辑区')
      await app.waitFor(`(() => { const e = document.querySelector('#noteEditor'); return !!e && e.isContentEditable && e.textContent.includes('专注 25 分钟') })()`, 8000, '编辑区应以富文本载入笔记正文')
      assert.ok(await app.call(() => /<h1/i.test(document.querySelector('#noteEditor').innerHTML)), '标题应渲染为富文本（WYSIWYG）')

      // 富文本编辑 → 自动序列化为 Markdown 落盘
      await app.call(() => {
        const e = document.querySelector('#noteEditor')
        const p = document.createElement('p')
        p.innerHTML = '加粗测试 <strong>重要</strong> 完成'
        e.appendChild(p)
        e.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })
      await app.waitFor(`(async () => {
        const list = await window.zzwork.invoke('notes', 'list', { q: '番茄工作法' })
        const n = list.find((x) => x.name === '番茄工作法')
        if (!n) return false
        const body = await window.zzwork.invoke('notes', 'read', { path: n.path })
        return body.includes('**重要**')
      })()`, 8000, '富文本编辑应序列化为 Markdown 并保存')

      assert.ok(await app.call(() => !!document.querySelector('#tabbar .tab[data-pane="note"]')), '应有笔记 tab')
      for (const p of ['info', 'session', 'ai']) {
        assert.ok(await app.call((pp) => !!document.querySelector(`#tabbar .tab[data-pane="${pp}"]`), p), '应有固定 tab: ' + p)
      }

      await app.click('#tabbar .tab[data-pane="ai"]')
      await app.waitFor(`document.querySelector('#pane-ai').classList.contains('on')`, 8000, 'AI 对话面板应可打开')
      await app.click('#tabbar .tab[data-pane="note"]')
      await app.waitFor(`document.querySelector('#pane-note').classList.contains('on')`, 8000, '可切回笔记')

      // 搜索走 llmwiki（wikiQuery）：显示相关笔记文件与片段
      await app.setValue('#notesSearch', '番茄')
      await app.waitFor(`[...document.querySelectorAll('#notesList .searchres')].some(r => r.textContent.includes('番茄工作法'))`, 8000, '搜索应显示相关笔记文件')
      assert.ok(await app.call(() => { const r = document.querySelector('#notesList .searchres'); return !!r && !!r.querySelector('.sr-exc') }), '搜索结果显示相关片段')
      await app.setValue('#notesSearch', '')
      await app.waitFor(`[...document.querySelectorAll('#notesList .noterow')].some(r => r.textContent.includes('番茄工作法'))`, 8000, '清空搜索后回到笔记本树')
    }
  },
  {
    name: '笔记：跨任务 @@NOTE（新建/追加/覆盖）落盘并记录到笔记库隐藏会话',
    async run(app) {
      const from = '跨任务来源'
      const c = await app.invoke('notes', 'applyOp', { op: 'create', title: '跨任务笔记', content: '# 跨任务笔记\n\n第一段内容', fromName: from, fromTaskId: 'other-task' })
      assert.equal(c.ok, true, 'create 应成功')
      assert.equal(c.action, 'create', '动作应为 create')
      assert.equal(c.name, '跨任务笔记', '标题一致')
      assert.ok((await app.invoke('notes', 'wikiQuery', { q: '跨任务' })).results.some((x) => x.name === '跨任务笔记'), '写入即可检索')

      const a = await app.invoke('notes', 'applyOp', { op: 'append', title: '跨任务笔记', content: '第二段追加', fromName: from, fromTaskId: 'other-task' })
      assert.equal(a.action, 'append', '应为追加')
      const afterAppend = await app.invoke('notes', 'read', { path: c.path })
      assert.ok(afterAppend.includes('第一段内容') && afterAppend.includes('第二段追加'), '追加应保留旧内容并附加新内容')

      const o = await app.invoke('notes', 'applyOp', { op: 'overwrite', title: '跨任务笔记', content: '# 覆盖标题\n\n整篇新内容', fromName: from, fromTaskId: 'other-task' })
      assert.equal(o.action, 'overwrite', '应为覆盖')
      assert.equal(await app.invoke('notes', 'read', { path: c.path }), '# 覆盖标题\n\n整篇新内容', '覆盖后内容应为新正文')

      const v = await app.invoke('notes', 'ensureVault')
      const sessions = await app.store('sessions.list', { taskId: v.taskId })
      const ops = sessions.find((s) => s.kind === 'ask' && (() => { try { return JSON.parse(s.meta || '{}').notesOps === true } catch { return false } })())
      assert.ok(ops, '笔记库应存在「笔记操作」隐藏会话')
      const msgs = await app.store('messages.list', { taskId: v.taskId, sessionId: ops.id })
      assert.ok(msgs.some((m) => m.role === 'user' && m.content.includes(from)), '隐藏会话应记录来源任务')
      assert.ok(msgs.some((m) => m.role === 'assistant' && m.content.includes('跨任务笔记')), '隐藏会话应记录操作结果')
    }
  },
  {
    name: '笔记：任务信息仅保留执行体/模型/Skills',
    async run(app) {
      await setView(app, 'notes')
      await app.waitFor(`(() => { const t = [...document.querySelectorAll('#tabbar .tab')].find(x => x.dataset.pane === 'info'); if (t) t.click(); return document.querySelector('#pane-info').classList.contains('on') })()`, 8000, '信息面板显示')
      await app.waitFor(`!!document.querySelector('#infoBody #agentSel')`, 8000, '执行体下拉已渲染')
      const has = await app.call(() => ({
        agent: !!document.querySelector('#infoBody #agentSel'),
        model: !!document.querySelector('#infoBody #modelSel'),
        skills: !!document.querySelector('#infoBody #skillToggles'),
        group: !!document.querySelector('#infoBody #groupSel'),
        keyinfo: !!document.querySelector('#infoBody #keyinfoBox'),
        term: !!document.querySelector('#infoBody #termBatches'),
        sessions: !!document.querySelector('#infoBody #sessionsList')
      }))
      assert.equal(has.agent && has.model && has.skills, true, '应保留执行体/模型/Skills')
      assert.equal(has.group || has.keyinfo || has.term || has.sessions, false, '其余配置不应出现')
    }
  },
  {
    name: '笔记：会话管理仅保留会话记录',
    async run(app) {
      await setView(app, 'notes')
      await app.waitFor(`(() => { const t = [...document.querySelectorAll('#tabbar .tab')].find(x => x.dataset.pane === 'session'); if (t) t.click(); return document.querySelector('#pane-session').classList.contains('on') })()`, 8000, '会话面板显示')
      await app.waitFor(`document.querySelector('.seswrap') && document.querySelector('.seswrap').classList.contains('vault')`, 8000, '会话面板进入笔记库精简态')
      const disp = await app.call(() => {
        const vis = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el).display : 'missing' }
        return {
          prompt: vis('#sesPromptBlock'), changes: vis('#sesChangesBlock'), divider: vis('#sesDivider'), cvs: vis('.sescvs'),
          history: vis('#sessionHistory')
        }
      })
      assert.equal(disp.prompt, 'none', '提示词块应隐藏')
      assert.equal(disp.changes, 'none', '改动块应隐藏')
      assert.equal(disp.divider, 'none', '分隔条应隐藏')
      assert.equal(disp.cvs, 'none', '右栏应隐藏')
      assert.notEqual(disp.history, 'none', '会话记录应可见')
    }
  },
  {
    name: '笔记：其他任务只能建议，由笔记智能体决定并落盘',
    async run(app) {
      const server = await startFakeAI({
        delay: 10,
        respond(parsed) {
          const msgs = (parsed && parsed.messages) || []
          const sys = String((msgs[0] && msgs[0].content) || '')
          const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
          const lu = lastUser ? String(lastUser.content || '') : ''
          if (sys.includes('当前任务「笔记库」')) {
            // 笔记智能体：首轮决定写入（新建），收到操作结果后收尾
            if (lu.includes('笔记操作结果')) return ['已完成笔记更新。']
            return ['已评估，值得记录。@@NOTE{"op":"create","title":"建议沉淀的结论","content":"关键结论 XYZ"}@@']
          }
          // 普通任务：只能建议，不能决定 op
          if (lu.includes('笔记建议结果')) return ['好的，已建议笔记智能体处理。']
          return ['建议把结论加入笔记。@@NOTESUGGEST{"title":"建议沉淀的结论","content":"关键结论 XYZ"}@@']
        }
      })
      const pid = await app.store('providers.upsert', { provider: { name: '建议提供方', type: 'openai_compatible', base_url: server.url } })
      await app.store('models.upsert', { model: { name: '建议模型', model_id: 'fake-1', type: 'openai_compatible', base_url: server.url, provider_id: pid, is_default: 1 } })
      const mid = (await app.store('models.list')).find((x) => x.provider_id === pid).id
      await app.invoke('secrets', 'set', { key: 'zzwork.key.provider.' + pid, value: 'sk-fake' })

      const v = await app.invoke('notes', 'ensureVault')
      await app.store('tasks.update', { id: v.taskId, patch: { agent_id: 'builtin', model_id: mid } })

      let t = null
      try {
        t = await createTaskUI(app, { name: '建议方D', type: 'work' })
        await app.store('tasks.update', { id: t.id, patch: { agent_id: 'builtin', model_id: mid } })
        const init = await app.invoke('chat', 'init', { taskId: t.id })
        const sent = await app.invoke('chat', 'send', { taskId: t.id, sessionId: init.session.id, text: '把这个结论加入知识笔记' })
        await app.waitFor(`(async () => {
          const r = await window.zzwork.invoke('store', 'runs.get', { id: ${JSON.stringify(sent.runId)} })
          return !!(r && r.status !== 'running')
        })()`, 40000, '建议方运行结束')

        // 笔记智能体已落盘
        const wq = await app.invoke('notes', 'wikiQuery', { q: '关键结论' })
        assert.ok((wq.results || []).some((x) => x.name === '建议沉淀的结论'), '笔记智能体应已新建该笔记')

        // 建议方最终回复不含协议标记
        const msgs = await app.store('messages.list', { taskId: t.id })
        const last = [...msgs].reverse().find((m) => m.role === 'assistant')
        assert.ok(last && !String(last.content).includes('@@NOTESUGGEST'), '建议标记不应进入对话内容：' + (last && last.content))

        // 隐藏会话记录：建议 + 笔记智能体的决定
        const sessions = await app.store('sessions.list', { taskId: v.taskId })
        const ops = sessions.find((s) => s.kind === 'ask' && (() => { try { return JSON.parse(s.meta || '{}').notesOps === true } catch { return false } })())
        assert.ok(ops, '应有笔记操作隐藏会话')
        const opsMsgs = await app.store('messages.list', { taskId: v.taskId, sessionId: ops.id })
        assert.ok(opsMsgs.some((m) => m.role === 'user' && m.content.includes('建议方D')), '隐藏会话应记录来源任务')
      } finally {
        await server.close()
        try { if (t) await app.store('tasks.delete', { id: t.id }) } catch {}
        try { await app.store('providers.delete', { id: pid }) } catch {}
      }
    }
  }
]
