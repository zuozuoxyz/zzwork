// 文件树 Git 状态装饰：repoStatus 返回「任务目录相对」的改动条目（供文件树显示颜色 + M 等字母）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'

const require = createRequire(import.meta.url)
const changes = require('../../src/main/services/changes.js')

async function withTaskDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zzgit-'))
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

export default [
  {
    name: '文件树 Git 状态：修改/新增/删除/未跟踪均被识别（本地仓库）',
    run: () => withTaskDir(async (dir) => {
      const g = initRepo(dir)
      fs.writeFileSync(path.join(dir, 'mod.txt'), 'one\n')
      fs.writeFileSync(path.join(dir, 'del.txt'), 'gone\n')
      g(['add', '.'])
      g(['commit', '-q', '-m', 'init'])

      // 回合后：改 mod.txt、删 del.txt、新建 untracked.txt
      fs.writeFileSync(path.join(dir, 'mod.txt'), 'one two\n')
      fs.unlinkSync(path.join(dir, 'del.txt'))
      fs.writeFileSync(path.join(dir, 'untracked.txt'), 'new\n')

      const task = { path: dir }
      const env = { kind: 'local', unixPath: dir }
      const res = await changes.repoStatus(task, env, dir)
      assert.equal(res.isGit, true, '应识别为 git 仓库')
      const byRel = Object.fromEntries(res.entries.map((e) => [e.rel, String(e.code).trim()]))

      assert.equal(byRel['mod.txt'], 'M', '修改文件状态码应为 M')
      assert.equal(byRel['del.txt'], 'D', '删除文件应标记为 D')
      assert.ok(String(byRel['untracked.txt']).includes('?'), '未跟踪文件应为 ??')
    })
  },
  {
    name: '文件树 Git 状态：任务目录是仓库子目录时只返回本目录内、且相对本目录的路径',
    run: () => withTaskDir(async (dir) => {
      const g = initRepo(dir)
      const sub = path.join(dir, 'sub')
      fs.mkdirSync(sub)
      fs.writeFileSync(path.join(dir, 'root.txt'), 'root\n')
      fs.writeFileSync(path.join(sub, 'inner.txt'), 'inner\n')
      g(['add', '.'])
      g(['commit', '-q', '-m', 'init'])

      // 同时改仓库根文件与子目录文件
      fs.writeFileSync(path.join(dir, 'root.txt'), 'root changed\n')
      fs.writeFileSync(path.join(sub, 'inner.txt'), 'inner changed\n')

      const task = { path: sub }
      const env = { kind: 'local', unixPath: sub }
      const res = await changes.repoStatus(task, env, sub)
      assert.equal(res.isGit, true)
      const rels = res.entries.map((e) => e.rel)
      assert.ok(rels.includes('inner.txt'), '子目录内改动应以 task 相对路径出现')
      assert.ok(!rels.includes('root.txt') && !rels.includes('sub/inner.txt'), '仓库根 / 带前缀的路径不应出现')
    })
  },
  {
    name: '文件树 Git 状态：非 Git 目录返回 isGit=false，不报错',
    run: () => withTaskDir(async (dir) => {
      fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n')
      const task = { path: dir }
      const env = { kind: 'local', unixPath: dir }
      const res = await changes.repoStatus(task, env, dir)
      assert.equal(res.isGit, false)
      assert.deepEqual(res.entries, [])
    })
  }
]
