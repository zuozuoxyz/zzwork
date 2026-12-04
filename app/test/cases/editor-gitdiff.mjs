// 编辑器最左侧 git 行内改动：按文件就近找仓库（含子目录子仓），返回新增/修改/删除行区间
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { selectTask, ensureTask } from './_helpers.mjs'

const require = createRequire(import.meta.url)
const changes = require('../../src/main/services/changes.js')

async function withTaskDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zzediff-'))
  try { return await fn(dir) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

function initRepo(dir) {
  const g = (args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', windowsHide: true })
  g(['init', '-q'])
  g(['config', 'user.email', 't@t.t'])
  g(['config', 'user.name', 't'])
  g(['config', 'commit.gpgsign', 'false'])
  return g
}

const local = (dir) => ({ kind: 'local', unixPath: dir })

export default [
  {
    name: '编辑器改动：新增行归为绿（added），替换行归为蓝（modified）+ 红锚点',
    run: () => withTaskDir(async (dir) => {
      const g = initRepo(dir)
      const file = path.join(dir, 'a.txt')
      fs.writeFileSync(file, 'a\nb\nc\n')
      g(['add', '.']); g(['commit', '-q', '-m', 'init'])
      const task = { path: dir }

      // 纯插入一行 → 绿
      const ins = await changes.fileDiff(task, local(dir), file, 'a\nb\nX\nc\n')
      assert.equal(ins.isGit, true, '应识别为 git 仓库')
      assert.equal(ins.tracked, true)
      assert.ok(ins.added.some(([s, e]) => s <= 3 && e >= 3), '插入的第 3 行应为 added（绿）')
      assert.equal(ins.modified.length, 0, '纯插入不应有 modified')

      // 替换一行 → 蓝 + 红锚点
      const mod = await changes.fileDiff(task, local(dir), file, 'a\nB\nc\n')
      assert.ok(mod.modified.some(([s, e]) => s <= 2 && e >= 2), '替换的第 2 行应为 modified（蓝）')
      assert.ok(mod.deleted.includes(2), '替换处应有删除红锚点')
    })
  },
  {
    name: '编辑器改动：未跟踪新文件整篇按新增；非 git 目录返回 isGit=false',
    run: () => withTaskDir(async (dir) => {
      const g = initRepo(dir)
      fs.writeFileSync(path.join(dir, 'seed.txt'), 'x\n')
      g(['add', '.']); g(['commit', '-q', '-m', 'init'])
      const task = { path: dir }
      const untracked = path.join(dir, 'new.txt')
      const r = await changes.fileDiff(task, local(dir), untracked, 'hello\nworld\n')
      assert.equal(r.isGit, true)
      assert.equal(r.tracked, false)
      assert.equal(r.wholeFile, true, '未跟踪文件应整篇按新增处理')

      const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'zzplain-'))
      try {
        fs.writeFileSync(path.join(plain, 'a.txt'), 'a\n')
        const n = await changes.fileDiff({ path: plain }, local(plain), path.join(plain, 'a.txt'), 'a\nb\n')
        assert.equal(n.isGit, false, '非 git 目录不应给改动装饰')
      } finally { fs.rmSync(plain, { recursive: true, force: true }) }
    })
  },
  {
    name: '编辑器改动：任务根不是仓库、但有子文件夹是仓库时也能算出改动',
    run: () => withTaskDir(async (dir) => {
      // 根目录不是 git 仓，sub/ 才是
      const sub = path.join(dir, 'sub')
      fs.mkdirSync(sub)
      const g = initRepo(sub)
      const file = path.join(sub, 'x.txt')
      fs.writeFileSync(file, 'one\ntwo\n')
      g(['add', '.']); g(['commit', '-q', '-m', 'init'])

      const task = { path: dir }
      const r = await changes.fileDiff(task, local(dir), file, 'one\nTWO\nthree\n')
      assert.equal(r.isGit, true, '子目录仓库中的文件也应有改动')
      assert.equal(r.tracked, true)
      assert.ok((r.modified.length + r.added.length) > 0, '应至少识别出一处改动')
    })
  },
  {
    name: '文件树改动：repoStatusDeep 聚合子目录仓库条目（相对任务根路径）',
    run: () => withTaskDir(async (dir) => {
      const sub = path.join(dir, 'nested')
      fs.mkdirSync(sub)
      const g = initRepo(sub)
      fs.writeFileSync(path.join(sub, 'f.txt'), 'v1\n')
      g(['add', '.']); g(['commit', '-q', '-m', 'init'])
      fs.writeFileSync(path.join(sub, 'f.txt'), 'v2\n')

      const res = await changes.repoStatusDeep({ path: dir }, local(dir), dir)
      assert.equal(res.isGit, true, '根非仓库但含子仓时应识别为 git')
      const rels = res.entries.map((e) => e.rel)
      assert.ok(rels.includes('nested/f.txt'), '子仓改动应以任务根相对路径出现')
    })
  },
  {
    name: '编辑器界面：打开 git 仓中被改动的文件，最左侧渲染出改动竖条',
    async run(app) {
      await ensureTask(app, 'git装饰任务')
      const t = (await app.store('tasks.list')).find((x) => x.name === 'git装饰任务')
      const g = initRepo(t.path)
      const file = path.join(t.path, 'g.txt')
      fs.writeFileSync(file, 'line1\nline2\nline3\n')
      g(['add', '.']); g(['commit', '-q', '-m', 'init'])
      // 让工作区相对 HEAD 有改动：替换一行 + 追加一行
      fs.writeFileSync(file, 'line1\nLINE2 changed\nline3\nline4\n')

      await selectTask(app, 'git装饰任务')
      await app.click('#ftRefresh')
      await app.waitFor(`[...document.querySelectorAll('#filesTree .fr')].some(r=>r.title==='g.txt')`, 8000, '文件出现在树中')
      await app.call(() => {
        const row = [...document.querySelectorAll('#filesTree .fr')].find((r) => r.title === 'g.txt')
        if (!row) throw new Error('未找到 g.txt')
        row.click()
        return true
      })
      await app.waitFor(`document.querySelector('#pane-file').classList.contains('on')`, 10000, '文件面板打开')
      await app.waitFor(`[...document.querySelectorAll('.tab[data-file]')].some((t) => t.textContent.includes('g.txt'))`, 10000, 'g.txt tab 打开')
      // 改动竖条只在模型加载并拿到 fileDiff 结果后才渲染，等于间接证明文件已打开
      await app.waitFor(
        `document.querySelectorAll('#editorHost .cdiff-mod-gutter, #editorHost .cdiff-add-gutter, #editorHost .cdiff-del-gutter').length > 0`,
        12000, '最左侧出现改动竖条'
      )
      fs.rmSync(file, { force: true })
    }
  }
]
