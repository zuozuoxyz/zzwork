import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { unzipSync, strFromU8 } from 'fflate'

export default [
  {
    name: '数据迁移：导出 zip 含数据库/任务目录/清单，导入计划改写路径并落地任务目录',
    async run(app, sb) {
      const TMP = path.join(sb.data, 'backup-test')
      fs.rmSync(TMP, { recursive: true, force: true })
      fs.mkdirSync(TMP, { recursive: true })

      // 建一个工作任务目录：正常文件 + 重型目录（应被跳过）+ .zzwork 元数据
      const taskDir = path.join(TMP, 'src-task')
      fs.mkdirSync(path.join(taskDir, '.zzwork'), { recursive: true })
      fs.mkdirSync(path.join(taskDir, 'node_modules'), { recursive: true })
      fs.writeFileSync(path.join(taskDir, 'MARKER-导出.txt'), '备份标记内容')
      fs.writeFileSync(path.join(taskDir, '.zzwork', 'info.md'), '# 任务信息')
      fs.writeFileSync(path.join(taskDir, 'node_modules', 'skip.me'), 'should be skipped')

      const t = await app.store('tasks.create', { dto: { name: '备份任务', type: 'work', status: 'active', scope: 'long', path: taskDir } })
      assert.ok(t && t.id, '任务创建成功')

      // 1) 导出归档
      const zipPath = path.join(TMP, 'out.zip')
      const exp = await app.invoke('backup', 'export', { filePath: zipPath })
      assert.ok(exp && !exp.canceled && exp.file, '导出未取消且返回文件路径')
      assert.ok(fs.existsSync(zipPath), '归档文件已生成')
      assert.ok(exp.tasks >= 1, '至少导出当前任务目录')

      const files = unzipSync(new Uint8Array(fs.readFileSync(zipPath)))
      const names = Object.keys(files)
      assert.ok(names.includes('manifest.json'), '归档含 manifest.json')
      assert.ok(names.some((n) => /^data\/.*\.db$/.test(n)), '归档含数据库快照')

      const marker = names.find((n) => /\/MARKER-导出\.txt$/.test(n))
      assert.ok(marker, '任务目录标记文件已入包')
      assert.ok(marker.startsWith('tasks/'), '任务目录位于 tasks/ 下')
      assert.ok(names.some((n) => n.endsWith('/.zzwork/info.md')), '任务 .zzwork 元数据入包')
      assert.ok(!names.some((n) => n.includes('node_modules')), 'node_modules 等可再生目录被跳过')

      const manifest = JSON.parse(strFromU8(files['manifest.json']))
      const mt = (manifest.tasks || []).find((x) => x.id === t.id)
      assert.ok(mt && mt.included, 'manifest 记录了该任务目录')

      // 2) 导入计划（不触碰当前运行库）：解压 + 改写路径 + 落地任务目录
      const targetRoot = path.join(TMP, 'migrated')
      const plan = await app.invoke('backup', 'plan', { zipPath, targetRoot })
      assert.ok(plan && !plan.canceled, '导入计划生成成功')
      const moved = (plan.tasks || []).find((x) => x.id === t.id)
      assert.ok(moved, '计划包含目标任务')
      assert.ok(path.resolve(moved.to).startsWith(path.resolve(targetRoot)), '新路径位于目标目录下')
      assert.ok(fs.existsSync(path.join(moved.to, 'MARKER-导出.txt')), '任务文件已落到新目录')
      assert.ok(fs.existsSync(path.join(moved.to, '.zzwork', 'info.md')), '任务 .zzwork 已落地')
      assert.ok(!fs.existsSync(path.join(moved.to, 'node_modules')), 'node_modules 未被迁移')
      assert.equal(path.resolve(plan.workdir), path.resolve(targetRoot), '工作目录设为所选目标')

      fs.rmSync(TMP, { recursive: true, force: true })
    }
  }
]
