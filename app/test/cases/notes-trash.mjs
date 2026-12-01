import assert from 'node:assert/strict'
import fs from 'node:fs'
import { setView } from './_helpers.mjs'

const names = (tree) => tree.notes.map((n) => n.name)

export default [
  {
    name: '笔记回收站：删除移入回收站、可恢复/彻底删除/清空（服务端）',
    async run(app) {
      await app.invoke('notes', 'ensureVault')
      const a = await app.invoke('notes', 'create', { name: '回收甲' })
      const b = await app.invoke('notes', 'create', { name: '回收乙' })
      await app.invoke('notes', 'write', { path: a.path, content: 'RECOVER 正文甲' })

      // 删除甲 → 不在树中，出现在回收站，原路径已移走
      await app.invoke('notes', 'delete', { path: a.path })
      let tree = await app.invoke('notes', 'tree')
      assert.ok(!names(tree).includes('回收甲'), '删除后不应在笔记树中')
      let tr = await app.invoke('notes', 'trash')
      const ea = tr.find((x) => x.name === '回收甲')
      assert.ok(ea && ea.id, '删除的笔记应出现在回收站')
      assert.equal(ea.isDir, false, '笔记项 isDir 应为 false')
      assert.equal(fs.existsSync(a.path), false, '原文件应已移走')

      // 恢复甲 → 回到树，内容保留，回收站移除
      const r = await app.invoke('notes', 'restoreTrash', { id: ea.id })
      assert.equal(r.name, '回收甲', '恢复应返回原名称')
      tree = await app.invoke('notes', 'tree')
      assert.ok(names(tree).includes('回收甲'), '恢复后应回到笔记树')
      assert.ok(String(await app.invoke('notes', 'read', { path: r.path })).includes('RECOVER'), '恢复后正文应保留')
      tr = await app.invoke('notes', 'trash')
      assert.ok(!tr.some((x) => x.id === ea.id), '恢复后回收站不应含该项')

      // 再删甲并彻底删除
      await app.invoke('notes', 'delete', { path: r.path })
      const ea2 = (await app.invoke('notes', 'trash')).find((x) => x.name === '回收甲')
      await app.invoke('notes', 'purgeTrash', { id: ea2.id })
      tree = await app.invoke('notes', 'tree')
      assert.ok(!names(tree).includes('回收甲'), '彻底删除后不应在树中')
      assert.ok(!(await app.invoke('notes', 'trash')).some((x) => x.name === '回收甲'), '彻底删除后回收站不应含该项')

      // 笔记本删除 → 回收站 → 恢复（含子笔记）
      const book = await app.invoke('notes', 'createNotebook', { name: '回收簿' })
      await app.invoke('notes', 'create', { name: '簿内笔记', dir: book.path })
      await app.invoke('notes', 'deleteNotebook', { path: book.path })
      tree = await app.invoke('notes', 'tree')
      assert.ok(!tree.dirs.some((d) => d.name === '回收簿'), '删除后笔记本不应在树中')
      const eb = (await app.invoke('notes', 'trash')).find((x) => x.name === '回收簿')
      assert.ok(eb && eb.isDir === true, '笔记本应作为目录项进入回收站')
      const rb = await app.invoke('notes', 'restoreTrash', { id: eb.id })
      tree = await app.invoke('notes', 'tree')
      const wb = tree.dirs.find((d) => d.name === '回收簿')
      assert.ok(wb, '恢复后笔记本应回到树')
      assert.ok(wb.notes.some((x) => x.name === '簿内笔记'), '恢复后子笔记应保留')
      assert.ok((await app.invoke('notes', 'wikiQuery', { q: '簿内' })).results.some((x) => x.name === '簿内笔记'), '恢复后应可被检索')

      // 清空回收站
      await app.invoke('notes', 'delete', { path: b.path })
      await app.invoke('notes', 'deleteNotebook', { path: rb.path })
      assert.ok((await app.invoke('notes', 'trash')).length >= 1, '清空前回收站应有条目')
      await app.invoke('notes', 'emptyTrash')
      assert.equal((await app.invoke('notes', 'trash')).length, 0, '清空后回收站应为空')
    }
  },
  {
    name: '笔记回收站：界面删除进回收站、展开恢复、彻底删除',
    async run(app) {
      await app.invoke('notes', 'ensureVault')
      try { await app.invoke('notes', 'emptyTrash') } catch {}
      await app.invoke('notes', 'create', { name: '界面回收' })

      await setView(app, 'notes')
      await app.waitFor(`[...document.querySelectorAll('#notesList .noterow')].some(r=>r.textContent.includes('界面回收'))`, 8000, '列表应含目标笔记')
      assert.ok(await app.call(() => !!document.querySelector('#notesTrash .ntrash-head')), '面板底部应有回收站入口')

      // 右键删除 → 进回收站（测试环境自动确认）
      await app.contextMenuText('#notesList .noterow', '界面回收', '删除')
      await app.waitFor(`![...document.querySelectorAll('#notesList .noterow')].some(r=>r.textContent.includes('界面回收'))`, 8000, '删除后不应在树中')
      await app.waitFor(`(document.querySelector('#notesTrash .ntrash-head .ds')||{}).textContent === '1'`, 8000, '回收站计数应为 1')

      // 展开回收站 → 出现条目，且出现可拖动分隔条
      await app.call(() => { document.querySelector('#notesTrash .ntrash-head').click(); return true })
      await app.waitFor(`[...document.querySelectorAll('#notesTrash .ntrash-item')].some(r=>r.textContent.includes('界面回收'))`, 8000, '展开后应显示回收站条目')
      assert.equal(await app.call(() => { const s = document.querySelector('#notesTrashSplit'); return !!s && !s.hidden }), true, '展开后应出现可拖动分隔条')

      // 恢复
      await app.call(() => {
        const row = [...document.querySelectorAll('#notesTrash .ntrash-item')].find((r) => r.textContent.includes('界面回收'))
        row.querySelector('[data-ntrash-act="restore"]').click(); return true
      })
      await app.waitFor(`[...document.querySelectorAll('#notesList .noterow')].some(r=>r.textContent.includes('界面回收'))`, 8000, '恢复后应回到笔记树')
      await app.waitFor(`(document.querySelector('#notesTrash .ntrash-head .ds')||{}).textContent === '0'`, 8000, '恢复后回收站计数应为 0')

      // 再删一次，展开并彻底删除
      await app.contextMenuText('#notesList .noterow', '界面回收', '删除')
      await app.waitFor(`(document.querySelector('#notesTrash .ntrash-head .ds')||{}).textContent === '1'`, 8000, '再次删除后计数应为 1')
      await app.waitFor(`[...document.querySelectorAll('#notesTrash .ntrash-item')].some(r=>r.textContent.includes('界面回收'))`, 8000, '应再次显示回收站条目')
      await app.call(() => {
        const row = [...document.querySelectorAll('#notesTrash .ntrash-item')].find((r) => r.textContent.includes('界面回收'))
        row.querySelector('[data-ntrash-act="purge"]').click(); return true
      })
      await app.waitFor(`(document.querySelector('#notesTrash .ntrash-head .ds')||{}).textContent === '0' && ![...document.querySelectorAll('#notesTrash .ntrash-item')].some(r=>r.textContent.includes('界面回收'))`, 8000, '彻底删除后回收站不应含该项')
    }
  }
]
