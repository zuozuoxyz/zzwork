import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { setView } from './_helpers.mjs'

// 1×1 透明 PNG
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
)

// 手写最小 PDF（含一段文本，供 unpdf 抽取）
function pdfBytes(marker) {
  const body = `BT /F1 24 Tf 20 100 Td (${marker}) Tj ET`
  return [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
    `4 0 obj << /Length ${Buffer.byteLength(body)} >> stream`,
    body,
    'endstream endobj',
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    'trailer << /Root 1 0 R >>',
    '%%EOF'
  ].join('\n')
}

function docxBytes(marker) {
  const xml = `<?xml version="1.0"?><w:document xmlns:w="w"><w:body><w:p><w:r><w:t>${marker} 报告正文</w:t></w:r></w:p></w:body></w:document>`
  return Buffer.from(zipSync({ 'word/document.xml': strToU8(xml) }))
}

function flatten(tree) {
  const out = []
  const walk = (n) => { for (const x of n.notes) out.push(x); for (const d of n.dirs) walk(d) }
  walk(tree)
  return out
}

function seedVault(sandbox) {
  const vault = path.join(sandbox.data, 'notes')
  fs.mkdirSync(vault, { recursive: true })
  fs.writeFileSync(path.join(vault, '格式文本.txt'), '纯文本标记 TXTMARK 内容')
  fs.writeFileSync(path.join(vault, '表格.csv'), 'name,value\nCSVMARK,42\n')
  fs.writeFileSync(path.join(vault, '网页.html'), '<html><head><style>.x{color:red}</style></head><body><h1>HTMLMARK</h1><p>段落内容</p></body></html>')
  fs.writeFileSync(path.join(vault, '示意图.png'), PNG_1PX)
  fs.writeFileSync(path.join(vault, '报告.docx'), docxBytes('DOCXMARK'))
  fs.writeFileSync(path.join(vault, '说明.pdf'), pdfBytes('PDFMARK'))
  return vault
}

export default [
  {
    name: '笔记：多格式（文本/HTML/图片/PDF/Office）识别、检索、写后更新与导入',
    async run(app, sandbox) {
      const vault = seedVault(sandbox)
      await app.invoke('notes', 'ensureVault')

      // 树识别类型
      const notes = flatten(await app.invoke('notes', 'tree'))
      const byName = (n) => notes.find((x) => x.name === n)
      assert.equal(byName('格式文本').kind, 'text', 'txt 应为 text')
      assert.equal(byName('网页').kind, 'text', 'html 应为 text')
      assert.equal(byName('示意图').kind, 'image', 'png 应为 image')
      assert.equal(byName('报告').kind, 'office', 'docx 应为 office')
      assert.equal(byName('说明').kind, 'pdf', 'pdf 应为 pdf')

      // 检索命中各格式正文（html 已去标签；图片按文件名）
      const q = (s) => app.invoke('notes', 'wikiQuery', { q: s })
      const hit = async (s, name) => (await q(s)).results.some((x) => x.name === name)
      assert.ok(await hit('TXTMARK', '格式文本'), 'txt 正文应可检索')
      assert.ok(await hit('CSVMARK', '表格'), 'csv 正文应可检索')
      assert.ok(await hit('HTMLMARK', '网页'), 'html 去掉标签后正文应可检索')
      assert.ok(await hit('DOCXMARK', '报告'), 'docx 正文应可检索')
      assert.ok(await hit('PDFMARK', '说明'), 'pdf 正文应可检索')
      assert.ok(await hit('示意图', '示意图'), '图片应按文件名可检索')

      // 写文本后索引立即可用（noteChanged/updateIndexEntry）
      const p = byName('格式文本').path
      await app.invoke('notes', 'write', { path: p, content: '纯文本标记 TXTMARK 新词 NEWWORD' })
      assert.ok((await q('NEWWORD')).results.some((x) => x.path === p), '写入后应立即命中新词')

      // 主进程抽取接口
      const docxEx = await app.invoke('fs', 'extractText', { path: path.join(vault, '报告.docx') })
      assert.equal(docxEx.kind, 'office', 'extractText 应识别 office')
      assert.ok(String(docxEx.text).includes('DOCXMARK'), 'extractText 应抽出 docx 文本')
      const pdfEx = await app.invoke('fs', 'extractText', { path: path.join(vault, '说明.pdf') })
      assert.equal(pdfEx.kind, 'pdf', 'extractText 应识别 pdf')

      // 导入外部文件
      const srcDir = path.join(sandbox.pick, 'import-src')
      fs.mkdirSync(srcDir, { recursive: true })
      const src = path.join(srcDir, '外部笔记.txt')
      fs.writeFileSync(src, '导入标记 IMPORTMARK')
      const r = await app.invoke('notes', 'import', { paths: [src] })
      assert.equal((r.imported || []).length, 1, '应导入 1 个文件')
      const notes2 = flatten(await app.invoke('notes', 'tree'))
      assert.ok(notes2.some((x) => x.name === '外部笔记'), '导入后应出现在笔记库')
      assert.ok((await q('IMPORTMARK')).results.some((x) => x.name === '外部笔记'), '导入文件应可检索')
    }
  },
  {
    name: '笔记：多格式点击进入对应视图（文本可编辑、Office 只读预览、图片预览）',
    async run(app) {
      await setView(app, 'notes')
      await app.waitFor(`[...document.querySelectorAll('#notesList .noterow')].some(r => r.textContent.includes('格式文本'))`, 8000, '列表应含文本笔记')

      const open = async (label) => {
        await app.call((n) => {
          const row = [...document.querySelectorAll('#notesList .noterow')].find((r) => r.textContent.includes(n))
          if (!row) throw new Error('未找到笔记行：' + n)
          // 单击像文件一样在 tab 中打开对应视图
          row.click()
          return true
        }, label)
      }

      // 文本：进 Monaco 文件 tab，可编辑
      await open('格式文本')
      await app.waitFor(`(document.querySelector('#editorHost .view-lines')||{}).textContent?.includes('TXTMARK')`, 15000, '文本笔记应以 Monaco 打开')
      assert.ok(await app.call(() => !!document.querySelector('#editorHost .view-lines')), '文本笔记应为可编辑源码视图')

      // Office：只读抽取文本预览
      await open('报告')
      await app.waitFor(`(document.querySelector('#previewHost .docview')||{}).textContent?.includes('DOCXMARK')`, 15000, 'docx 应显示抽取文本')
      assert.equal(await app.call(() => { const e = document.querySelector('#editorHost'); return e ? getComputedStyle(e).display : 'missing' }), 'none', 'docx 预览时不应显示文本编辑器')

      // 图片：data URL 预览
      await open('示意图')
      await app.waitFor(`(() => { const i = document.querySelector('#previewHost .imgpane img'); return !!i && i.src.startsWith('data:image') })()`, 15000, '图片应以 data URL 预览')

      // PDF：iframe 走 zzwork-file 协议
      await open('说明')
      await app.waitFor(`(() => { const f = document.querySelector('#previewHost iframe'); return !!f && /zzwork-file:/.test(f.src) })()`, 15000, 'PDF 应以 zzwork-file iframe 预览')
    }
  }
]
