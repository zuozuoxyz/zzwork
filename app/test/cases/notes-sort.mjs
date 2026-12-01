import assert from 'node:assert/strict'
import { setView } from './_helpers.mjs'

const names = (tree) => tree.notes.map((n) => n.name)
const before = (arr, a, b) => {
  const i = arr.indexOf(a), j = arr.indexOf(b)
  return i >= 0 && j >= 0 && i < j
}

export default [
  {
    name: '笔记排序：服务端按笔记本持久化笔记/笔记本顺序并反映到 tree',
    async run(app) {
      await app.invoke('notes', 'ensureVault')
      const a = await app.invoke('notes', 'create', { name: '排序甲' })
      const b = await app.invoke('notes', 'create', { name: '排序乙' })
      const c = await app.invoke('notes', 'create', { name: '排序丙' })

      await app.invoke('notes', 'reorder', { parentRel: '', kind: 'note', tokens: ['排序丙.md', '排序甲.md', '排序乙.md'] })
      let tree = await app.invoke('notes', 'tree')
      let ns = names(tree)
      assert.ok(before(ns, '排序丙', '排序甲') && before(ns, '排序甲', '排序乙'), 'tree 笔记顺序应为 丙→甲→乙，实际：' + ns.join(','))

      await app.invoke('notes', 'createNotebook', { name: '簿甲' })
      await app.invoke('notes', 'createNotebook', { name: '簿乙' })
      await app.invoke('notes', 'reorder', { parentRel: '', kind: 'dir', tokens: ['簿乙', '簿甲'] })
      tree = await app.invoke('notes', 'tree')
      const ds = tree.dirs.map((d) => d.name)
      assert.ok(before(ds, '簿乙', '簿甲'), 'tree 笔记本顺序应为 簿乙→簿甲，实际：' + ds.join(','))

      // 未列出的新笔记应追加在已记录顺序之后（不丢失）
      const d = await app.invoke('notes', 'create', { name: '排序丁' })
      tree = await app.invoke('notes', 'tree')
      ns = names(tree)
      assert.ok(before(ns, '排序乙', '排序丁') || !before(ns, '排序丁', '排序乙'), '新笔记不应插入已排序项之前')
      assert.ok(ns.includes('排序丁'), '新笔记应仍在列表中')

      // 清理
      for (const p of [a.path, b.path, c.path, d.path]) await app.invoke('notes', 'delete', { path: p })
      for (const name of ['簿甲', '簿乙']) {
        const book = tree.dirs.find((x) => x.name === name)
        if (book) await app.invoke('notes', 'deleteNotebook', { path: book.path, force: true })
      }
    }
  },
  {
    name: '笔记排序：界面拖动改变同级顺序并落盘',
    async run(app) {
      await app.invoke('notes', 'ensureVault')
      const a = await app.invoke('notes', 'create', { name: '拖拽甲' })
      const b = await app.invoke('notes', 'create', { name: '拖拽乙' })
      await app.invoke('notes', 'reorder', { parentRel: '', kind: 'note', tokens: ['拖拽甲.md', '拖拽乙.md'] })

      await setView(app, 'notes')
      await app.waitFor(`['拖拽甲','拖拽乙'].every(n => [...document.querySelectorAll('#notesList .noterow .nm')].some(e=>e.textContent===n))`, 8000, '列表应含拖拽笔记')

      // 把「拖拽乙」拖到「拖拽甲」之前（拖到目标上半区）
      await app.call(() => {
        const find = (n) => [...document.querySelectorAll('#notesList .noterow')].find((r) => ((r.querySelector('.nm') || {}).textContent || '') === n)
        const A = find('拖拽甲'), B = find('拖拽乙')
        if (!A || !B) throw new Error('未找到拖拽笔记行')
        const cy = A.getBoundingClientRect().top + 1
        B.dispatchEvent(new DragEvent('dragstart', { bubbles: true }))
        A.dispatchEvent(new DragEvent('dragover', { bubbles: true, clientY: cy }))
        A.dispatchEvent(new DragEvent('drop', { bubbles: true, clientY: cy }))
        B.dispatchEvent(new DragEvent('dragend', { bubbles: true }))
        return true
      })

      await app.waitFor(`(() => { const ns = [...document.querySelectorAll('#notesList .noterow .nm')].map(e=>e.textContent); return ns.indexOf('拖拽乙') >= 0 && ns.indexOf('拖拽乙') < ns.indexOf('拖拽甲') })()`, 8000, '拖拽后乙应排在甲之前')

      const tree = await app.invoke('notes', 'tree')
      const ns = names(tree)
      assert.ok(before(ns, '拖拽乙', '拖拽甲'), '落盘顺序应为 乙→甲，实际：' + ns.join(','))

      await app.invoke('notes', 'delete', { path: a.path })
      await app.invoke('notes', 'delete', { path: b.path })
    }
  }
]
