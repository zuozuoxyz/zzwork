import assert from 'node:assert/strict'
import path from 'node:path'

export default [
  {
    name: '窗口与视图渲染',
    async run(app) {
      assert.equal(await app.text('.brand'), 'zzwork')
      assert.equal(await app.count('.abi[data-view]'), 4) // projects, board, notes, account
      assert.equal(await app.count('.panel'), 9)
      assert.ok(await app.exists('#tabbar .tab'))
      assert.ok(await app.exists('#stVersion'))
    }
  },
  {
    name: '安全隔离（contextIsolation / sandbox）',
    async run(app) {
      const env = await app.eval(`({
        hasBridge: typeof window.zzwork === 'object' && typeof window.zzwork.invoke === 'function',
        hasRequire: typeof window.require,
        hasProcess: typeof window.process
      })`)
      assert.equal(env.hasBridge, true)
      assert.equal(env.hasRequire, 'undefined')
      assert.equal(env.hasProcess, 'undefined')
    }
  },
  {
    name: 'SQLite 已连接且位于测试目录',
    async run(app, sb) {
      const info = await app.store('db.info')
      assert.equal(info.kind, 'sqlite')
      assert.ok(path.resolve(info.path).startsWith(path.resolve(sb.data)), info.path)
      assert.ok(path.basename(info.path).endsWith('zzwork.db'))
    }
  },
  {
    name: '默认本机环境存在',
    async run(app) {
      const envs = await app.store('envs.list')
      assert.ok(envs.some((e) => e.id === 'local' && e.kind === 'local'))
    }
  },
  {
    name: '侧栏导航默认详情：环境显示本机、空分类不显示详情',
    async run(app) {
      // 环境永远包含本机，从设置进入环境视图应默认打开本机详情
      await app.click('#abSet')
      await app.waitFor(() => !!document.querySelector('#panel-settings.on'), 5000, '设置侧栏打开')
      await app.click('#setEnvsRow')
      await app.waitFor(() => document.querySelector('#pane-item').classList.contains('on'), 5000, '环境详情页打开')
      const envText = await app.text('#itemBody')
      assert.ok(envText.includes('本机'), '应默认显示本机环境：' + envText.slice(0, 60))
      // 初创状态模型提供方为空：从设置进入模型不应打开详情页（不显示详情 tab）
      const providers = await app.store('providers.list')
      if (!providers.length) {
        await app.click('#abSet')
        await app.click('#setModelsRow')
        await app.waitFor(() => !document.querySelector('#pane-item').classList.contains('on'), 5000, '空分类不显示详情页')
      }
      await app.click('.abi[data-view="projects"]')
    }
  }
]
