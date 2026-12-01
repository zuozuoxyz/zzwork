import assert from 'node:assert/strict'
import { setView } from './_helpers.mjs'

const readNote = (app, p) => app.invoke('notes', 'read', { path: p })
const changes = (app) => app.invoke('notes', 'changes')
const findChange = (list, name, op) => list.find((c) => c.name === name && (!op || c.op === op))

export default [
  {
    name: '笔记改动：隐藏会话的改动可列出、撤销恢复、确认移除、自身写入不记录',
    async run(app) {
      const vault = await app.invoke('notes', 'ensureVault')

      // 新建（改前不存在）→ 记录为待处理
      const c1 = await app.invoke('notes', 'applyOp', { op: 'create', title: '改动审查甲', content: '# 改动审查甲\n\n初始内容', fromName: '来源任务', fromTaskId: 'other-task' })
      assert.equal(c1.ok, true)
      let list = await changes(app)
      const r1 = findChange(list, '改动审查甲', 'create')
      assert.ok(r1, '新建应被记录为隐藏会话改动')
      assert.equal(r1.existed, false, '新建的记录应有 existed=false')
      assert.equal(r1.fromName, '来源任务')
      assert.ok(String(await readNote(app, c1.path)).includes('初始内容'))

      // 覆盖（改前存在）→ 记录 before/after，撤销可恢复
      await app.invoke('notes', 'applyOp', { op: 'overwrite', title: '改动审查甲', content: '# 改动审查甲\n\n覆盖内容', fromName: '来源任务', fromTaskId: 'other-task' })
      list = await changes(app)
      const r2 = findChange(list, '改动审查甲', 'overwrite')
      assert.ok(r2, '覆盖应被记录')
      assert.equal(r2.existed, true)
      assert.ok(String(r2.before).includes('初始内容') && String(r2.after).includes('覆盖内容'), '记录应含改前/改后正文')
      const u2 = await app.invoke('notes', 'undoChange', { id: r2.id })
      assert.equal(u2.ok, true, '撤销覆盖应成功')
      const restored = String(await readNote(app, c1.path))
      assert.ok(restored.includes('初始内容') && !restored.includes('覆盖内容'), '撤销后应恢复改前正文')
      assert.ok(!(await changes(app)).some((c) => c.id === r2.id), '撤销后该记录应移除')

      // 追加 → 撤销回到追加前
      await app.invoke('notes', 'applyOp', { op: 'append', title: '改动审查甲', content: '追加内容', fromName: '来源任务', fromTaskId: 'other-task' })
      assert.ok(String(await readNote(app, c1.path)).includes('追加内容'))
      const r3 = findChange(await changes(app), '改动审查甲', 'append')
      assert.ok(r3, '追加应被记录')
      await app.invoke('notes', 'undoChange', { id: r3.id })
      const restored2 = String(await readNote(app, c1.path))
      assert.ok(restored2.includes('初始内容') && !restored2.includes('追加内容'), '撤销追加应回到追加前')

      // 确认（保留改动）→ 记录移除、文件保留
      const r1b = findChange(await changes(app), '改动审查甲', 'create')
      assert.ok(r1b, '新建记录仍在')
      const cf = await app.invoke('notes', 'confirmChange', { id: r1b.id })
      assert.equal(cf.ok, true)
      assert.ok(!(await changes(app)).some((c) => c.id === r1b.id), '确认后记录应移除')
      assert.ok(await readNote(app, c1.path) !== null, '确认后文件仍存在')

      // 撤销「新建」→ 删除文件
      const c2 = await app.invoke('notes', 'applyOp', { op: 'create', title: '改动审查乙', content: '# 改动审查乙\n\n将被删除', fromName: '来源任务', fromTaskId: 'other-task' })
      const r4 = findChange(await changes(app), '改动审查乙', 'create')
      assert.ok(r4)
      await app.invoke('notes', 'undoChange', { id: r4.id })
      assert.equal(String(await readNote(app, c2.path)), '', '撤销新建应删除文件')

      // 笔记库自身写入（fromTaskId === vault.taskId）不记录
      await app.invoke('notes', 'applyOp', { op: 'create', title: '自身写入不记录', content: '# 自身写入', fromName: '笔记库', fromTaskId: vault.taskId })
      assert.ok(!(await changes(app)).some((c) => c.name === '自身写入不记录'), '任务自身 AI 写入不应记录为待确认')
    }
  },
  {
    name: '笔记改动：任务信息里查看、单条确认/撤销、一键确认',
    async run(app, sandbox) {
      // 预置两条不同来源的隐藏会话改动
      await app.invoke('notes', 'applyOp', { op: 'create', title: '界面确认甲', content: '# 界面确认甲\n\n确认后保留', fromName: '来源A', fromTaskId: 'other-task' })
      await app.invoke('notes', 'applyOp', { op: 'create', title: '界面撤销乙', content: '# 界面撤销乙\n\n撤销后删除', fromName: '来源B', fromTaskId: 'other-task' })

      await setView(app, 'notes')
      await app.click('#tabbar .tab[data-pane="info"]')
      await app.waitFor(`!!document.querySelector('#noteChanges')`, 8000, '任务信息应渲染改动区')
      await app.waitFor(`[...document.querySelectorAll('#noteChanges .nch-title')].some(t => t.textContent.includes('界面确认甲'))`, 8000, '改动列表应含确认甲')

      // 查看改动内容
      await app.call(() => {
        const card = [...document.querySelectorAll('#noteChanges .nch')].find((c) => ((c.querySelector('.nch-title') || {}).textContent || '').includes('界面确认甲'))
        card.querySelector('[data-act="toggle"]').click()
        return true
      })
      await app.waitFor(`(() => { const b = [...document.querySelectorAll('#noteChanges .nch')].find(c => ((c.querySelector('.nch-title')||{}).textContent||'').includes('界面确认甲')).querySelector('.nch-body'); return !!b && !b.hidden && b.textContent.includes('确认后保留') })()`, 6000, '应可查看改动内容')

      // 单条确认 → 记录移除，文件保留
      await app.call(() => {
        const card = [...document.querySelectorAll('#noteChanges .nch')].find((c) => ((c.querySelector('.nch-title') || {}).textContent || '').includes('界面确认甲'))
        card.querySelector('[data-act="confirm"]').click()
        return true
      })
      await app.waitFor(`![...document.querySelectorAll('#noteChanges .nch-title')].some(t => t.textContent.includes('界面确认甲'))`, 6000, '确认后该条应消失')
      assert.ok((await app.invoke('notes', 'list', { q: '界面确认甲' })).some((n) => n.name === '界面确认甲'), '确认后文件应保留')

      // 单条撤销 → 记录移除，文件删除
      await app.call(() => {
        const card = [...document.querySelectorAll('#noteChanges .nch')].find((c) => ((c.querySelector('.nch-title') || {}).textContent || '').includes('界面撤销乙'))
        card.querySelector('[data-act="undo"]').click()
        return true
      })
      await app.waitFor(`![...document.querySelectorAll('#noteChanges .nch-title')].some(t => t.textContent.includes('界面撤销乙'))`, 6000, '撤销后该条应消失')
      assert.equal((await app.invoke('notes', 'list', { q: '界面撤销乙' })).some((n) => n.name === '界面撤销乙'), false, '撤销新建应删除文件')

      // 一键全部确认
      await app.invoke('notes', 'applyOp', { op: 'create', title: '批量甲', content: '# 批量甲', fromName: '来源C', fromTaskId: 'other-task' })
      await app.invoke('notes', 'applyOp', { op: 'create', title: '批量乙', content: '# 批量乙', fromName: '来源C', fromTaskId: 'other-task' })
      await app.click('#tabbar .tab[data-pane="info"]')
      await app.waitFor(`[...document.querySelectorAll('#noteChanges .nch-title')].some(t => t.textContent.includes('批量甲'))`, 6000, '批量改动应出现')
      await app.click('#noteChangesConfirmAll')
      await app.waitFor(`document.querySelectorAll('#noteChanges .nch').length === 0`, 6000, '一键确认后列表应清空')
      assert.ok((await app.invoke('notes', 'changes')).length === 0, '全部确认后不应有待处理改动')
    }
  }
]
