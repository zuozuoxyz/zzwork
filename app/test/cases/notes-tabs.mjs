import assert from 'node:assert/strict'
import { setView } from './_helpers.mjs'

const clickNoteRow = (app, name) => app.call((n) => {
  const row = [...document.querySelectorAll('#notesList .noterow')].find((r) => ((r.querySelector('.nm') || {}).textContent || '') === n)
  if (!row) throw new Error('未找到笔记行：' + n)
  row.click()
  return true
}, name)

const hasTab = (suffix) => `!!document.querySelector('#tabsScroll .tab[data-pane="note"][data-note$="${suffix}"]')`

export default [
  {
    name: '笔记像文件一样以 tab 打开：多开、切换、关闭并自动保存',
    async run(app) {
      await app.invoke('notes', 'ensureVault')
      const a = await app.invoke('notes', 'create', { name: '标签甲' })
      const b = await app.invoke('notes', 'create', { name: '标签乙' })
      await app.invoke('notes', 'write', { path: a.path, content: '# 标签甲\n\nMARKA 内容' })
      await app.invoke('notes', 'write', { path: b.path, content: '# 标签乙\n\nMARKB 内容' })

      await setView(app, 'notes')
      await app.waitFor(`[...document.querySelectorAll('#notesList .noterow .nm')].some(e=>e.textContent==='标签甲')`, 8000, '列表应含标签甲')

      await clickNoteRow(app, '标签甲')
      await app.waitFor(hasTab('标签甲.md'), 8000, '甲应以笔记 tab 打开')
      await app.waitFor(`document.querySelector('#pane-note').classList.contains('on') && ((document.querySelector('#noteEditor')||{}).textContent||'').includes('MARKA')`, 8000, '甲正文应载入富文本')
      assert.ok(await app.call(() => /<h1/i.test((document.querySelector('#noteEditor')||{}).innerHTML || '')), '标题应渲染为富文本（WYSIWYG）')

      // 右侧笔记栏已移除
      assert.equal(await app.call(() => !!document.querySelector('#aiNotes')), false, '不应再有右侧笔记栏')
      // 固定三 tab 在左侧 pinned 区，笔记 tab 进入可滚动区
      for (const p of ['info', 'session', 'ai']) {
        assert.ok(await app.call((pp) => !!document.querySelector(`#tabbar .tabs-pinned .tab[data-pane="${pp}"]`), p), '固定 tab 应在最左：' + p)
      }

      await clickNoteRow(app, '标签乙')
      await app.waitFor(hasTab('标签乙.md'), 8000, '乙应以笔记 tab 打开')
      await app.waitFor(`((document.querySelector('#noteEditor')||{}).textContent||'').includes('MARKB')`, 8000, '乙正文应载入')
      assert.ok(await app.call(() => document.querySelectorAll('#tabsScroll .tab[data-pane="note"]').length >= 2), '应可同时打开多个笔记 tab')

      // 点 tab 切回甲
      await app.call(() => { document.querySelector('#tabsScroll .tab[data-pane="note"][data-note$="标签甲.md"]').click(); return true })
      await app.waitFor(`((document.querySelector('#noteEditor')||{}).textContent||'').includes('MARKA')`, 8000, '切回甲应载入其正文')

      // 编辑甲 → 自动保存
      await app.call(() => {
        const e = document.querySelector('#noteEditor')
        const p = document.createElement('p')
        p.textContent = 'TABSAVE 标记'
        e.appendChild(p)
        e.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })
      await app.waitFor(`(async () => { const t = await window.zzwork.invoke('notes', 'read', { path: ${JSON.stringify(a.path)} }); return String(t).includes('TABSAVE') })()`, 8000, '编辑应自动保存到磁盘')

      // 关闭乙 tab（× 按钮）
      await app.call(() => { document.querySelector('#tabsScroll .tab[data-pane="note"][data-note$="标签乙.md"]').querySelector('.x').click(); return true })
      await app.waitFor(`!document.querySelector('#tabsScroll .tab[data-pane="note"][data-note$="标签乙.md"]')`, 6000, '关闭后乙 tab 应消失')

      // 清理：关闭甲 tab 并删除测试笔记
      await app.call(() => { const t = document.querySelector('#tabsScroll .tab[data-pane="note"][data-note$="标签甲.md"]'); if (t) t.querySelector('.x').click(); return true })
      await app.invoke('notes', 'delete', { path: a.path })
      await app.invoke('notes', 'delete', { path: b.path })
    }
  },
  {
    name: '笔记：打开的笔记在工具栏左侧显示归属笔记本，可点击重新选择',
    async run(app) {
      await app.invoke('notes', 'ensureVault')
      const book = await app.invoke('notes', 'createNotebook', { name: '归属簿' })
      const n = await app.invoke('notes', 'create', { name: '归属笔记', dir: book.path })

      await setView(app, 'notes')
      await app.waitFor(`[...document.querySelectorAll('#notesList .noterow')].some(r=>r.textContent.includes('归属笔记'))`, 8000, '列表应含归属笔记')
      await clickNoteRow(app, '归属笔记')
      await app.waitFor(`document.querySelector('#pane-note').classList.contains('on')`, 8000, '笔记编辑区显示')
      await app.waitFor(`(document.querySelector('#noteBookName')||{}).textContent === '归属簿'`, 8000, '工具栏左侧应显示归属笔记本名')
      assert.ok(await app.call(() => { const b = document.querySelector('#noteBookBtn'); return !!b && getComputedStyle(b).display !== 'none' }), '归属按钮应可见')

      // 点击归属按钮 → 弹出笔记本选择菜单（含根目录与各笔记本）
      await app.call(() => { document.querySelector('#noteBookBtn').click(); return true })
      await app.waitFor(`!!document.querySelector('#ctx-host .zz-ctx')`, 4000, '应弹出笔记本选择菜单')
      assert.ok(await app.call(() => {
        const labels = [...document.querySelectorAll('#ctx-host .zz-ctx button')].map((b) => b.textContent)
        return labels.some((t) => t.includes('笔记库（根目录）')) && labels.some((t) => t.includes('归属簿'))
      }), '菜单应含根目录与笔记本')
      await app.call(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true })

      try { await app.invoke('notes', 'delete', { path: n.path }) } catch {}
      try { await app.invoke('notes', 'deleteNotebook', { path: book.path }) } catch {}
    }
  },
  {
    name: '笔记：新建弹框内同时选择归属笔记本与名称',
    async run(app) {
      await app.invoke('notes', 'ensureVault')
      const book = await app.invoke('notes', 'createNotebook', { name: '弹框簿' })

      await setView(app, 'notes')
      await app.waitFor(`!!document.querySelector('#notesNewBtn')`, 8000, '新建按钮存在')
      await app.click('#notesNewBtn')
      await app.waitFor(`!!document.querySelector('#modal-host .zz-modal #f_name') && !!document.querySelector('#modal-host #f_dir')`, 4000, '应弹出含名称与笔记本选择的对话框')

      await app.call((bookPath) => {
        const name = document.querySelector('#f_name')
        name.value = '弹框笔记'
        name.dispatchEvent(new Event('input', { bubbles: true }))
        const sel = document.querySelector('#f_dir')
        sel.value = bookPath
        sel.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      }, book.path)
      await app.call(() => { document.querySelector('#modal-host [data-act="ok"]').click(); return true })

      await app.waitFor(`[...document.querySelectorAll('#notesList .noterow')].some(r=>r.textContent.includes('弹框笔记'))`, 8000, '列表应出现新笔记')
      const tree = await app.invoke('notes', 'tree')
      const bk = tree.dirs.find((d) => d.name === '弹框簿')
      assert.ok(bk && bk.notes.some((x) => x.name === '弹框笔记'), '新笔记应落在所选笔记本内')

      const list = await app.invoke('notes', 'list', { q: '弹框笔记' })
      const f = list.find((x) => x.name === '弹框笔记')
      if (f) await app.invoke('notes', 'delete', { path: f.path })
      try { await app.invoke('notes', 'deleteNotebook', { path: book.path }) } catch {}
    }
  }
]
