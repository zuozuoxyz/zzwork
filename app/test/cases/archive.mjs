import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createTaskUI, selectTask, setView } from './_helpers.mjs'

// 归档 = 已完成的「非看板」任务：完成后移出任务树、进底部「归档」区、不能对话（隐藏 ask 除外）、
// 仍留在任务列表（可被 @ 提及）、可恢复到进行中；需求便签显示代码任务分区；会话主会话不可删。
export default [
  {
    name: '归档：完成后移出任务树并进入归档区，仍可被 @ 提及',
    async run(app) {
      const t = await createTaskUI(app, { name: '归档任务A', type: 'work' })
      await selectTask(app, '归档任务A')
      await app.selectValue('#statusSel', 'done')
      await app.waitFor(`![...document.querySelectorAll('.row[data-task]')].some(r=>r.textContent.includes('归档任务A'))`, 8000, '完成后应离开任务树')
      assert.ok((await app.store('tasks.list')).some((x) => x.id === t.id), '归档任务仍在任务列表（可被 @ 提及）')
      await app.click('.row.archive-head')
      await app.waitFor(`[...document.querySelectorAll('[data-archive-task]')].some(r=>r.textContent.includes('归档任务A'))`, 8000, '应出现在归档区')
      assert.ok(await app.exists('.row.archive-head'), '任务列表底部应有归档区入口')
    }
  },
  {
    name: '归档任务：主会话不能继续对话',
    async run(app) {
      const t = (await app.store('tasks.list')).find((x) => x.name === '归档任务A')
      assert.equal(t.status, 'done', '前置：任务应处于归档')
      const r = await app.invoke('chat', 'send', { taskId: t.id, text: '还能继续吗' })
      assert.equal(r.sessionId, undefined, '归档任务主会话发送应被拒绝（返回无 sessionId）')
    }
  },
  {
    name: '归档任务可恢复到进行中',
    async run(app) {
      const t = (await app.store('tasks.list')).find((x) => x.name === '归档任务A')
      if (!(await app.exists(`[data-archive-task="${t.id}"]`))) await app.click('.row.archive-head')
      await app.waitFor(`!!document.querySelector('[data-archive-task="${t.id}"] [data-archive-act="restore"]')`, 6000, '归档项带恢复按钮')
      await app.click(`[data-archive-task="${t.id}"] [data-archive-act="restore"]`)
      await app.waitFor(`[...document.querySelectorAll('.row[data-task]')].some(r=>r.textContent.includes('归档任务A'))`, 8000, '恢复后应回到任务树')
      const after = await app.store('tasks.get', { id: t.id })
      assert.equal(after.status, 'active', '恢复后状态应为进行中')
    }
  },
  {
    name: '需求便签：代码任务显示在代码分区，已完成 work 仍在已完成列',
    async run(app) {
      const workdir = await app.store('workdir.get')
      const codeDir = path.join(workdir, 'arch-code'); fs.mkdirSync(codeDir, { recursive: true })
      const workDir = path.join(workdir, 'arch-work'); fs.mkdirSync(workDir, { recursive: true })
      const code = await app.store('tasks.create', { dto: { name: '归档代码任务', type: 'code', status: 'active', scope: 'long', path: codeDir } })
      const work = await app.store('tasks.create', { dto: { name: '归档工作任务', type: 'work', status: 'done', scope: 'long', path: workDir } })

      await setView(app, 'projects')
      await app.click('#openInboxBtn')
      await app.waitFor(`document.querySelector('#pane-inbox').classList.contains('on')`, 5000, '便签打开')
      assert.equal(await app.call(() => { const c = document.querySelector('#pane-inbox .codepane'); return c ? c.style.display : '' }), '', '代码任务分区应显示')
      await app.waitFor(`!!document.querySelector('#inboxCodeTasks .ibcard[data-task="${code.id}"]')`, 8000, '代码任务应显示在代码任务分区')
      await app.waitFor(`!!document.querySelector('#inboxBoard .ibcolb[data-col="done"] .ibcard[data-task="${work.id}"]')`, 8000, '已完成 work 仍应显示在已完成列')
      await app.click('.abi[data-view="projects"]')
    }
  },
  {
    name: '会话：主会话不可删，其余新会话可删',
    async run(app) {
      const t = await createTaskUI(app, { name: '会话删任务', type: 'work' })
      await app.invoke('chat', 'init', { taskId: t.id }) // 确保主会话存在
      await app.store('sessions.create', { dto: { taskId: t.id, title: '第二会话' } })
      await selectTask(app, '会话删任务')
      await app.click('.tab[data-pane="ai"]')
      await app.waitFor(`document.querySelectorAll('#aiSessionList .chsess-item').length >= 2`, 8000, '会话 chips 应出现')
      const chips = await app.call(() => [...document.querySelectorAll('#aiSessionList .chsess-item')].map((b) => ({ del: b.getAttribute('data-session-deletable'), text: b.textContent })))
      assert.equal(chips[0].del, null, '主会话 chip 不可删：' + JSON.stringify(chips))
      assert.ok(chips.some((x) => x.del === '1'), '其余新会话 chip 应可删：' + JSON.stringify(chips))
    }
  },
  {
    name: '归档任务：会话管理提示词/画板/功能图禁止对话',
    async run(app) {
      const workdir = await app.store('workdir.get')
      const codeDir = path.join(workdir, 'ro-code'); fs.mkdirSync(codeDir, { recursive: true })
      const t = await createTaskUI(app, { name: '归档只读任务', type: 'code', path: codeDir })
      await selectTask(app, '归档只读任务') // 先在进行中态选中（仍在任务树）
      await app.selectValue('#statusSel', 'done')
      // 归档后从归档区重新选中，触发 renderSession 以只读渲染
      await app.waitFor(`!!document.querySelector('.row.archive-head')`, 8000, '应有归档入口')
      if (!(await app.call((id) => !!document.querySelector(`[data-archive-task="${id}"]`), t.id))) await app.click('.row.archive-head')
      await app.waitFor(`!!document.querySelector('[data-archive-task="${t.id}"]')`, 8000, '归档项应出现')
      await app.click(`[data-archive-task="${t.id}"]`)
      await app.click('.tab[data-pane="session"]')
      await app.waitFor(`document.querySelector('#pane-session').classList.contains('on')`, 8000, '会话管理面板应打开')
      await app.waitFor(`(() => { const p = document.querySelector('#sessionPrompt'); return !!p && p.getAttribute('contenteditable') === 'false' })()`, 8000, '提示词编辑器应只读')
      assert.equal(await app.call(() => document.querySelector('#sessionPromptSend').disabled), true, '提示词发送应禁用')
      await app.waitFor(`document.querySelector('#featureMapHost').classList.contains('fm-ro')`, 8000, '功能图应只读')
      assert.ok(await app.call(() => {
        const i = document.querySelector('#featureMapHost .fm-input')
        return !!i && getComputedStyle(i).display === 'none'
      }), '功能图提问/发送条应隐藏')
      await app.click('#rightSeg [data-panel="board"]')
      assert.ok(await app.call(() => document.querySelector('#boardHost').classList.contains('bd-ro')), '画板应挂只读标记')
      assert.ok(await app.call(() => {
        const i = document.querySelector('#boardHost .bd-input')
        return !!i && getComputedStyle(i).display === 'none'
      }), '画板发送给 AI 的输入条应隐藏')
    }
  }
]
