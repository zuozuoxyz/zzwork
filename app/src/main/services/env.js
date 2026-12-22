// 环境服务：Skills/MCP 扫描入库、执行体探测/安装、连接测试、WSL 发行版
const fs = require('fs')
const os = require('os')
const path = require('path')
const { exec, execFile } = require('child_process')
const { scanSkills, scanSkillsRemote, scanMcp, listWslDistros, clearCache, GLOBAL_ENV, skillsRoot, skillRoots, globalMcpPath, parseRemotePath } = require('../../core/envs')
const { detectAgentVersions, clearDetectCache, KNOWN_AGENTS, envPathShell, windowsPathDirs, findAgentExe } = require('../../core/agentRunner')
const { runRemote } = require('../../core/sshconn')
const remotefs = require('./remotefs')
const secrets = require('./secrets')
const { getStore } = require('./store')
const nodeRuntime = require('./nodeRuntime')

function sshKey(envId) { return 'zzwork.ssh.' + envId }
// 远端 posix 路径 -> 本应用可路由的方案路径（SSH: ssh://id/path；WSL: UNC）
function remoteSchemePath(env, posix) {
  if (env.kind === 'ssh') return 'ssh://' + env.id + posix
  return '\\\\wsl$\\' + (env.config.distro || '') + String(posix).replace(/\//g, '\\')
}

// UI 传来的环境描述 -> 内部环境对象（附带密码）
function buildEnv(desc) {
  const d = desc || {}
  const cfg = d.config || {}
  const env = {
    id: d.id || '',
    kind: d.kind || 'local',
    distro: d.distro || cfg.distro,
    host: d.host || cfg.host,
    where: 'auto',
    config: {
      distro: d.distro || cfg.distro,
      host: d.host || cfg.host,
      user: d.user || cfg.user,
      port: d.port || cfg.port,
      keyPath: cfg.keyPath
    }
  }
  env.secret = env.kind === 'ssh' && env.id ? (secrets.get(sshKey(env.id)) || '') : ''
  return env
}

// 扫描结果入库：清掉扫描目录下已不存在的旧记录（含去重前的重复项），手动添加的条目不动
function isScannedSkillPath(p) {
  const s = String(p || '').replace(/\//g, '\\').toLowerCase()
  return s.includes('\\.zzwork\\skills\\') || s.includes('\\.agents\\skills\\') || s.includes('\\.claude\\skills\\')
}
function replaceEnvSkills(envId, list) {
  const S = getStore()
  const keep = new Set(list.map((x) => x.path))
  for (const old of S.listSkills(envId)) {
    if (!keep.has(old.path) && isScannedSkillPath(old.path)) {
      try { S.deleteSkill(old.id) } catch {}
    }
  }
  for (const x of list) {
    S.upsertSkill({ env_id: envId, name: x.name, path: x.path, source: 'user', description: x.description })
  }
}

async function scan(opts) {
  const withRemote = !opts || opts.remote !== false
  const S = getStore()
  clearCache()
  let skillCount = 0
  let mcpCount = 0
  try {
    const list = await scanSkills()
    replaceEnvSkills(GLOBAL_ENV, list)
    skillCount = list.length
  } catch (e) { console.error('[zzwork] skill 扫描失败: ' + e.message) }
  // WSL / SSH 环境各自扫描远端 skills，按环境 id 入库
  if (withRemote) {
    try {
      const remoteEnvs = (S.listEnvironments() || []).filter((e) => e.kind === 'wsl' || e.kind === 'ssh')
      for (const raw of remoteEnvs) {
        let cfg = raw.config
        if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg || '{}') } catch { cfg = {} } }
        const env = buildEnv({ id: raw.id, kind: raw.kind, config: cfg || {} })
        try {
          const list = await scanSkillsRemote(env)
          replaceEnvSkills(env.id, list.map((sk) => ({ ...sk, path: remoteSchemePath(env, sk.path) })))
          skillCount += list.length
        } catch (e) { console.error(`[zzwork] ${raw.name} skill 扫描失败: ` + e.message) }
      }
    } catch (e) { console.error('[zzwork] 远端 skill 扫描失败: ' + e.message) }
  }
  const activeId = S.getSetting('activeTaskId', '')
  const task = activeId && S.getTask(activeId)
  if (task) {
    try {
      const list = await scanMcp(task.path)
      for (const m of list) {
        S.upsertMcp({ env_id: GLOBAL_ENV, name: m.name, type: m.type, config: m.config, source: m.source, origin_path: m.origin_path })
      }
      mcpCount = list.length
    } catch (e) { console.error('[zzwork] mcp 扫描失败: ' + e.message) }
  }
  return { skills: skillCount, mcp: mcpCount }
}

// 真实连接测试：WSL 启动发行版执行命令；SSH 用密码（ssh2）或系统密钥登录
function testConnection(env) {
  if (env.kind === 'local') return Promise.resolve({ ok: true, message: '本机环境' })
  if (env.kind === 'wsl') {
    const distro = /^[\w.-]+$/.test(String(env.config.distro || '')) ? env.config.distro : ''
    if (!distro) return Promise.resolve({ ok: false, message: 'WSL 发行版名无效' })
    return new Promise((resolve) => {
      execFile('wsl.exe', ['-d', distro, '--', 'sh', '-lc', 'printf ZZOK'],
        { timeout: 15000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
          if (!err && String(stdout).includes('ZZOK')) return resolve({ ok: true, message: 'WSL 连接正常 · ' + distro })
          const detail = String(stderr || (err && err.message) || '').trim().slice(0, 500)
          resolve({ ok: false, message: 'WSL 连接失败：' + (detail || '无法启动发行版 ' + distro) })
        })
    })
  }
  if (env.kind === 'ssh') {
    if (!env.config.host) return Promise.resolve({ ok: false, message: '未配置 SSH 主机' })
    return runRemote(env, env.secret, 'printf ZZOK', 15000).then((r) => {
      if (r.ok && String(r.stdout).includes('ZZOK')) {
        const who = (env.config.user ? env.config.user + '@' : '') + env.config.host
        return { ok: true, message: 'SSH 连接正常 · ' + who }
      }
      const detail = String(r.error || r.stderr || '').trim().slice(0, 500)
      return { ok: false, message: detail || 'SSH 连接失败' }
    })
  }
  return Promise.resolve({ ok: true, message: '' })
}

const INSTALL_PKGS = Object.fromEntries(KNOWN_AGENTS.filter((a) => a.pkg).map((a) => [a.id, a.pkg]))

// 新手指引在「本机」下探测/安装时不带环境 id；补上实际的本机环境 id，
// 这样 force 探测结果能写进 chat 共用的 zz:detect 缓存，安装完执行体后立即可用。
function withLocalEnvId(env) {
  if (!env || env.id || env.kind !== 'local') return env
  try {
    const local = (getStore().listEnvironments() || []).find((e) => e.kind === 'local')
    if (local && local.id) env.id = local.id
  } catch {}
  return env
}

async function detect(envDesc) {
  const env = withLocalEnvId(buildEnv(envDesc))
  const persist = (list) => {
    if (!env.id) return
    try { getStore().setSetting('zz:detect:' + env.id, JSON.stringify({ list, at: Date.now() })) } catch {}
  }
  // 远端环境先真实连一次，连不上时把原因带回 UI，而不是静默显示 0 个执行体
  if (env.kind !== 'local') {
    const t = await testConnection(env)
    if (!t.ok) {
      return {
        ids: [],
        error: t.message,
        list: [
          ...KNOWN_AGENTS.map((a) => ({ id: a.id, name: a.name || a.id, ok: false, pkg: a.pkg || '', current: '' }))
        ]
      }
    }
  }
  const versions = await detectAgentVersions(env, !!envDesc.force)
  const ids = Object.keys(versions)
  // 本机探测偶发为空（并发子进程 / --version 超时）：若已有可用缓存，保留缓存，
  // 别把「全部已安装」误显示成「全部未安装」。手动刷新（force）时以真实结果为准。
  if (env.kind === 'local' && !envDesc.force && !ids.length) {
    let prev = null
    try {
      const raw = getStore().getSetting('zz:detect:' + env.id, '')
      if (raw) { const d = JSON.parse(raw); if (d && Array.isArray(d.list)) prev = d.list }
    } catch {}
    if (prev && prev.some((a) => a.ok)) {
      return { ids: prev.filter((a) => a.ok).map((a) => a.id), list: prev, cached: true }
    }
  }
  const list = [
    ...KNOWN_AGENTS.map((a) => ({ id: a.id, name: a.name || a.id, ok: ids.includes(a.id), pkg: a.pkg || '', current: versions[a.id] || '' }))
  ]
  persist(list)
  return { ids, list }
}

// 本机 npm 解析：GUI 启动的 Electron 往往拿不到用户 shell 里的 nvm/fnm/homebrew PATH，
// 直接 exec('npm ...') 会报 /bin/sh: npm: command not found。这里主动找一遍常见安装位置，
// 再退回登录 shell 的 command -v npm。
let npmCache = { at: 0, path: '' }
// npm 全局 bin（执行体安装目标）在 GUI 启动的应用里不一定在 PATH 中：
// 安装成功后记住该目录并加入当前进程 PATH，同时持久化供下次启动补入。
const AGENT_BIN_KEY = 'env:agentBin'
function savedAgentBins() {
  try {
    const list = JSON.parse(getStore().getSetting(AGENT_BIN_KEY, '[]'))
    return Array.isArray(list) ? list.filter((p) => typeof p === 'string' && p) : []
  } catch { return [] }
}
function applyAgentBin(dir) {
  if (!dir) return
  const cur = String(process.env.PATH || '')
  if (!cur.split(path.delimiter).includes(dir)) process.env.PATH = dir + path.delimiter + cur
}
function rememberAgentBin(dir) {
  if (!dir) return
  applyAgentBin(dir)
  try {
    const list = savedAgentBins()
    if (!list.includes(dir)) {
      list.unshift(dir)
      getStore().setSetting(AGENT_BIN_KEY, JSON.stringify(list.slice(0, 8)))
    }
  } catch {}
}
function applySavedAgentBins() {
  for (const dir of savedAgentBins().reverse()) {
    try { if (fs.existsSync(dir)) applyAgentBin(dir) } catch {}
  }
}
// 安装/更新成功后丢弃「可用执行体」缓存（内存 + 持久化）：否则接下来一轮对话
// 仍按安装前的列表判断，Claude Code 会被当成不可用，直到重启或缓存过期。
function clearDetectSettings() {
  try {
    const S = getStore()
    const ids = new Set(['local'])
    for (const e of S.listEnvironments() || []) if (e && e.id) ids.add(e.id)
    for (const id of ids) S.setSetting('zz:detect:' + id, '')
  } catch {}
}
function npmCandidatePaths() {
  const home = os.homedir()
  const out = []
  const add = (p) => { if (p) out.push(p) }
  const scan = (root, sub) => {
    try {
      for (const d of fs.readdirSync(root, { withFileTypes: true })) {
        if (d.isDirectory()) add(path.join(root, d.name, sub, process.platform === 'win32' ? 'npm.cmd' : 'npm'))
      }
    } catch {}
  }
  if (process.platform === 'win32') {
    // 进程 PATH 与注册表 PATH 中所有目录（Node 装在 D 盘、PATH 改过但未重新登录也能命中）
    for (const dir of windowsPathDirs()) {
      add(path.join(dir, 'npm.cmd'))
      add(path.join(dir, 'npm.exe'))
    }
    // 应用内自动安装的 Node：npm.cmd 在 node 目录根部，必须显式加入候选，
    // 不能只依赖进程 PATH（GUI 启动/路径大小写都可能导致 exec 找不到）
    try {
      const nd = nodeRuntime.installedDir() || nodeRuntime.managedDir()
      add(path.join(nd, 'npm.cmd'))
      add(path.join(nd, 'npm'))
    } catch {}
    if (process.env.APPDATA) add(path.join(process.env.APPDATA, 'npm', 'npm.cmd'))
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (base) add(path.join(base, 'nodejs', 'npm.cmd'))
    }
  } else {
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      if (dir) add(path.join(dir, 'npm'))
    }
    for (const base of [
      path.join(home, '.local', 'node', 'bin'),
      path.join(home, '.local', 'bin'),
      path.join(home, '.npm-global', 'bin'),
      path.join(home, '.volta', 'bin'),
      path.join(home, 'Library', 'pnpm'),
      path.join(home, '.local', 'share', 'pnpm'),
      path.join(home, '.asdf', 'shims'),
      '/opt/homebrew/bin',
      '/usr/local/bin'
    ]) add(path.join(base, 'npm'))
    try { add(path.join(nodeRuntime.managedDir(), 'bin', 'npm')) } catch {}
    scan(path.join(home, '.nvm', 'versions', 'node'), 'bin')
    scan(path.join(home, 'Library', 'Application Support', 'fnm', 'node-versions'), 'installation/bin')
    scan(path.join(home, '.local', 'share', 'fnm', 'node-versions'), 'installation/bin')
  }
  return [...new Set(out.filter(Boolean))]
}
function npmWorks(p) {
  return new Promise((resolve) => {
    if (!p) return resolve(false)
    if (p !== 'npm' && p !== 'npm.cmd' && !fs.existsSync(p)) return resolve(false)
    const done = (err, stdout) => resolve(!err && !!String(stdout || '').trim())
    if (process.platform === 'win32') {
      exec(`"${p}" --version`, { timeout: 4000, windowsHide: true }, done)
    } else {
      execFile(p, ['--version'], { timeout: 4000, windowsHide: true }, done)
    }
  })
}
function shellNpm() {
  return new Promise((resolve) => {
    if (process.platform === 'win32') return resolve('')
    const shell = process.env.SHELL || '/bin/zsh'
    const run = (flag) => new Promise((res) => {
      execFile(shell, [flag, 'command -v npm'], { timeout: 6000, windowsHide: true, maxBuffer: 256 * 1024 }, (err, stdout) => {
        if (err) return res('')
        const lines = String(stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        const hit = [...lines].reverse().find((s) => /(^|\/)npm$/.test(s) || /npm\.cmd$/i.test(s))
        res(hit && hit !== 'npm' ? hit : '')
      })
    })
    run('-lc').then((p) => p || run('-lic')).then(resolve).catch(() => resolve(''))
  })
}
async function resolveNpm() {
  if (npmCache.path && Date.now() - npmCache.at < 60 * 1000) return npmCache.path
  let found = ''
  for (const p of npmCandidatePaths()) {
    if (await npmWorks(p)) { found = p; break }
  }
  if (!found) found = await shellNpm()
  if (!found && await npmWorks('npm')) found = 'npm'
  // 未找到时不缓存，用户装好 Node 后点重试应立即重新探测
  npmCache = found ? { at: Date.now(), path: found } : { at: 0, path: '' }
  return found
}

// 给安装向导用：系统已有 Node/npm 就不提示自动安装（不只看 zzwork 托管的那份）
async function nodeStatus() {
  const npm = await resolveNpm()
  if (!npm) return { ok: false, npm: '', managed: nodeRuntime.installedDir() }
  let dir = ''
  try {
    dir = (npm === 'npm' || npm === 'npm.cmd') ? '' : (process.platform === 'win32' ? path.dirname(npm) : path.dirname(path.dirname(npm)))
  } catch {}
  return { ok: true, npm, dir, managed: nodeRuntime.installedDir() }
}

// Windows 排查：把 PATH、npm/claude 实际解析结果、安装目录都带回来，供用户复制反馈
function execText(cmd, timeout = 8000) {
  return new Promise((resolve) => {
    exec(cmd, { timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || '').trim(), err: String(stderr || (err && err.message) || '').trim() })
    })
  })
}
async function diagnose() {
  const npm = await resolveNpm()
  const candidates = npmCandidatePaths().map((p) => ({ path: p, exists: (() => { try { return fs.existsSync(p) } catch { return false } })() }))
  const whereOf = async (n) => process.platform === 'win32' ? execText(`where ${n}`) : { ok: false, out: '', err: 'not windows' }
  const [whereNode, whereNpm, whereClaude, prefix, root] = await Promise.all([
    whereOf('node'), whereOf('npm'), whereOf('claude'),
    npm ? execText(`"${npm}" prefix -g`) : { ok: false, out: '', err: 'npm not found' },
    npm ? execText(`"${npm}" root -g`) : { ok: false, out: '', err: 'npm not found' }
  ])
  let agents = null
  try { agents = await detectAgentVersions({ kind: 'local' }, true) } catch (e) { agents = { error: String((e && e.message) || e) } }
  let claudeExe = ''
  try { claudeExe = await findAgentExe('claude-code') } catch {}
  return {
    platform: process.platform,
    arch: process.arch,
    appVersion: (() => { try { return require('electron').app.getVersion() } catch { return '' } })(),
    env: {
      APPDATA: process.env.APPDATA || '', LOCALAPPDATA: process.env.LOCALAPPDATA || '',
      ProgramFiles: process.env.ProgramFiles || '', USERPROFILE: process.env.USERPROFILE || ''
    },
    pathDirs: windowsPathDirs(),
    rawPath: process.env.PATH || '',
    managedNode: nodeRuntime.installedDir() || nodeRuntime.managedDir(),
    npm,
    npmCandidates: candidates,
    where: { node: whereNode, npm: whereNpm, claude: whereClaude },
    npmPrefix: prefix,
    npmRoot: root,
    agents,
    claudeExe
  }
}

// 一键安装：npm 全局安装（本机 / WSL / SSH）；包名只来自白名单
// 远端必须用补全后的 PATH：裸 sh -lc 会落到系统旧版 node（如 Ubuntu 的 v10）且全局目录通常无写权限
const NODE_ENV_HINT = /EACCES|Unsupported engine|Not compatible with your version of node/i
function installResult(ok, code, out) {
  let output = String(out || '')
  if (!ok && NODE_ENV_HINT.test(output)) {
    output += '\n\n提示：远端当前 Node/npm 版本过旧或无全局写权限。请先通过 nvm/fnm 安装 Node ≥ 22（并确保其在 PATH 中），再重试安装。'
  }
  return { ok, code, output: output.slice(-4000) }
}
function install(envDesc, agentId, opts) {
  return installWithRetry(envDesc, agentId, opts && opts.proxy)
}
// 更新已安装执行体：显式装 latest，复用安装的远程/代理/错误归一化逻辑
function update(envDesc, agentId, opts) {
  return installWithRetry(envDesc, agentId, opts && opts.proxy, '@latest', true)
}

// 代理重试：直连安装失败（常见于内网/网络受限下载二进制）时，带上 net:proxy 再试一次。
// npm 会读取 HTTP(S)_PROXY / npm_config_proxy；远端用 env 前缀注入后走补全 PATH 的 shell。
function proxyEnv(proxy) {
  const p = String(proxy || '').trim()
  if (!p) return null
  return {
    HTTP_PROXY: p, HTTPS_PROXY: p, http_proxy: p, https_proxy: p,
    npm_config_proxy: p, npm_config_https_proxy: p
  }
}
function posixProxyPrefix(proxy) {
  const p = String(proxy || '').trim()
  if (!p) return ''
  const q = p.replace(/'/g, "'\\''")
  return `export HTTP_PROXY='${q}' HTTPS_PROXY='${q}' http_proxy='${q}' https_proxy='${q}' npm_config_proxy='${q}' npm_config_https_proxy='${q}'; `
}
async function installAttempt(env, base, proxy) {
  if (env.kind === 'ssh') {
    if (!env.config.host) return Promise.resolve({ ok: false, code: 1, output: 'SSH 主机名无效' })
    return runRemote(env, env.secret, posixProxyPrefix(proxy) + envPathShell(base), 300000).then((r) => {
      if (r.ok) { clearDetectCache(); clearDetectSettings() }
      const out = String(r.stdout || '') + String(r.stderr || '')
      return installResult(r.ok, r.code, out || r.error || '')
    })
  }
  if (env.kind === 'wsl') {
    const distro = /^[\w.-]+$/.test(String(env.config.distro || '')) ? env.config.distro : ''
    if (!distro) return Promise.resolve({ ok: false, code: 1, output: 'WSL 发行版名无效' })
    return new Promise((resolve) => {
      execFile('wsl.exe', ['-d', distro, '--', 'sh', '-c', posixProxyPrefix(proxy) + envPathShell(base)],
        { timeout: 300000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (!err) { clearDetectCache(); clearDetectSettings() }
          resolve(installResult(!err, err ? (err.code || 1) : 0, String(stdout || '') + String(stderr || '')))
        })
    })
  }
  const npm = await resolveNpm()
  if (!npm) {
    return installResult(false, 'npm_missing', [
      '未检测到 Node.js/npm（/bin/sh: npm: command not found）。',
      '请先安装 Node.js 22 或更高版本：',
      '- 推荐用 nvm/fnm 安装，或从 https://nodejs.org/ 下载安装包',
      '- 安装后在终端执行 npm -v 确认可用，再回到这里重试',
      '如果 Node 已安装但仍报错，请确认它已加入当前用户的 PATH（nvm 需要写入 shell 配置）。'
    ].join('\n'))
  }
  const cmd = base.replace(/^npm\b/, `"${npm.replace(/"/g, '\\"')}"`)
  const npmDir = (npm === 'npm' || npm === 'npm.cmd') ? '' : path.dirname(npm)
  const penv = proxyEnv(proxy)
  const childEnv = { ...process.env, ...(penv || {}) }
  if (npmDir) childEnv.PATH = npmDir + path.delimiter + (process.env.PATH || '')
  return new Promise((resolve) => {
    exec(cmd, {
      timeout: 300000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      env: childEnv
    }, (err, stdout, stderr) => {
      const done = () => resolve(installResult(!err, err ? (err.code || 1) : 0, String(stdout || '') + String(stderr || '')))
      if (err) return done()
      clearDetectCache()
      clearDetectSettings()
      npmCache = { at: 0, path: '' }
      // npm 全局 bin 通常与 npm 同目录（POSIX：<prefix>/bin/npm；Windows：%APPDATA%\\npm\\npm.cmd）。
      // 立即加入 PATH，后续探测/对话无需重启即可找到刚装好的 claude；再按 npm 的全局
      // prefix 补一次，覆盖用户在 .npmrc 里自定义了 prefix 的情况。
      if (path.isAbsolute(npm)) rememberAgentBin(path.dirname(npm))
      // 始终问一次 npm 的全局 prefix：Node 装在 D 盘、custom prefix、或 PATH 里的
      // npm 是裸命令时，只有 prefix 能告诉我们 claude.cmd 真正落在哪。
      exec(`"${npm}" prefix -g`, { timeout: 8000, windowsHide: true, maxBuffer: 1024 * 1024 }, (e2, out2) => {
        const prefix = String(out2 || '').trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() || ''
        if (!e2 && prefix && path.isAbsolute(prefix)) {
          rememberAgentBin(process.platform === 'win32' ? prefix : path.join(prefix, 'bin'))
        } else if (process.platform === 'win32' && process.env.APPDATA) {
          rememberAgentBin(path.join(process.env.APPDATA, 'npm'))
        }
        done()
      })
    })
  })
}

function installWithRetry(envDesc, agentId, proxy, tag = '', isUpdate = false) {
  const pkg = INSTALL_PKGS[agentId]
  if (!pkg) {
    return Promise.resolve({ ok: false, output: isUpdate ? '该执行体暂不支持一键更新，请手动更新。' : '该执行体暂不支持一键安装，请手动安装。' })
  }
  const env = buildEnv(envDesc)
  const base = `npm install -g ${pkg}${tag}`
  const px = String(proxy || '').trim()
  return installAttempt(env, base, '').then(async (r) => {
    if (r.ok || !px || r.code === 'npm_missing') return r
    const r2 = await installAttempt(env, base, px)
    if (r2.ok) return r2
    return { ...r2, output: (String(r2.output || '') + '\n\n已用代理 ' + px + ' 重试，仍失败。').slice(-4000) }
  })
}

// ---- 最新版本：在目标环境里执行 `npm view <pkg> version`（沿用该环境的 registry/代理），缓存 1 小时 ----
const latestCache = new Map()
const LATEST_TTL = 60 * 60 * 1000

function semverOf(s) {
  const m = String(s || '').match(/(\d+)\.(\d+)\.(\d+)/)
  return m ? `${m[1]}.${m[2]}.${m[3]}` : ''
}
function envKeyOf(env) {
  return env.kind === 'wsl' ? 'wsl:' + (env.distro || '')
    : env.kind === 'ssh' ? 'ssh:' + (env.id || (((env.config && env.config.user) || '') + '@' + ((env.config && env.config.host) || '')))
      : 'local'
}
function netProxy() {
  try { return String(getStore().getSetting('net:proxy', '') || '').trim() } catch { return '' }
}
function execOut(cmd, timeout = 20000) {
  const px = proxyEnv(netProxy())
  return new Promise((resolve) => {
    exec(cmd, {
      timeout, windowsHide: true, maxBuffer: 1024 * 1024,
      ...(px ? { env: { ...process.env, ...px } } : {})
    }, (err, stdout, stderr) => resolve(String(stdout || '') + String(stderr || '')))
  })
}
function wslRaw(distro, cmd, timeout = 20000) {
  const d = /^[\w.-]+$/.test(String(distro || '')) ? distro : ''
  if (!d) return Promise.resolve('')
  return new Promise((resolve) => {
    execFile('wsl.exe', ['-d', d, '--', 'sh', '-c', cmd], { timeout, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => resolve(String(stdout || '')))
  })
}
async function npmLatest(env, agentId) {
  const pkg = INSTALL_PKGS[agentId]
  if (!pkg) return ''
  if (env.kind === 'ssh' && !env.config.host) return ''
  const key = envKeyOf(env) + '|' + agentId
  const hit = latestCache.get(key)
  if (hit && Date.now() - hit.at < LATEST_TTL) return hit.version
  const q = posixProxyPrefix(netProxy())
  let out = ''
  try {
    if (env.kind === 'ssh') {
      const r = await runRemote(env, env.secret || '', q + envPathShell(`npm view ${pkg} version`), 25000)
      out = String(r.stdout || '') + String(r.stderr || '')
    } else if (env.kind === 'wsl') {
      out = await wslRaw(env.config.distro, q + envPathShell(`npm view ${pkg} version`), 25000)
    } else {
      out = await execOut(`npm view ${pkg} version`, 25000)
    }
  } catch {}
  const ver = semverOf(out)
  if (ver) latestCache.set(key, { at: Date.now(), version: ver })
  return ver
}
// UI 只对已安装且有 npm 包名的执行体询问最新版本
async function latestVersions(payload) {
  const env = buildEnv(payload || {})
  const ids = Array.isArray(payload && payload.agents) ? payload.agents : []
  const out = {}
  await Promise.all(ids.map(async (id) => {
    const v = await npmLatest(env, id)
    if (v) out[id] = v
  }))
  return out
}

function readSkill(file) {
  const hit = getStore().listSkills().find((s) => s.path === file)
  if (!hit) throw new Error('未登记的 Skill 文件')
  const rp = parseRemotePath(hit.path)
  if (rp) return remotefs.readFile(rp.envId, rp.remotePath)
  const st = fs.statSync(hit.path)
  if (st.size > 512 * 1024) return fs.readFileSync(hit.path, 'utf8').slice(0, 512 * 1024)
  return fs.readFileSync(hit.path, 'utf8')
}

// 远端 HOME 目录（用于新建任务时给出默认目录）
function homeDir(envDesc) {
  const env = buildEnv(envDesc)
  if (env.kind === 'wsl') {
    const distro = /^[\w.-]+$/.test(String(env.config.distro || '')) ? env.config.distro : ''
    if (!distro) return Promise.resolve({ ok: false, home: '' })
    return new Promise((resolve) => {
      execFile('wsl.exe', ['-d', distro, '--', 'sh', '-c', 'echo $HOME'],
        { timeout: 10000, windowsHide: true }, (err, stdout) => resolve({ ok: !err, home: String(stdout || '').trim() }))
    })
  }
  if (env.kind === 'ssh') {
    return runRemote(env, env.secret, 'echo $HOME', 10000).then((r) => ({ ok: r.ok, home: String(r.stdout || '').trim() }))
  }
  return Promise.resolve({ ok: false, home: '' })
}

module.exports = {
  scan,
  detect,
  test: (p) => testConnection(buildEnv(p || {})),
  install,
  update,
  homeDir,
  sshKey,
  register(ipcMain) {
    // 上次自动安装的 Node / 执行体：启动时先补进 PATH，后面的探测/安装/执行体启动都能用
    try { nodeRuntime.applyInstalledPath() } catch {}
    try { applySavedAgentBins() } catch {}
    ipcMain.handle('zz:env:scan', (_e, p) => scan(p || {}))
    ipcMain.handle('zz:env:detect', (_e, p) => detect(p || {}))
    ipcMain.handle('zz:env:test', (_e, p) => testConnection(buildEnv(p || {})))
    ipcMain.handle('zz:env:install', (_e, p) => install(p || {}, p && p.agentId, { proxy: p && p.proxy }))
    ipcMain.handle('zz:env:nodeStatus', () => nodeStatus())
    ipcMain.handle('zz:env:diagnose', () => diagnose())
    ipcMain.handle('zz:env:installNode', (_e, p) => nodeRuntime.install({ proxy: p && p.proxy }))
    ipcMain.handle('zz:env:update', (_e, p) => update(p || {}, p && p.agentId, { proxy: p && p.proxy }))
    ipcMain.handle('zz:env:latest', (_e, p) => latestVersions(p || {}))
    ipcMain.handle('zz:env:wsl', () => listWslDistros())
    ipcMain.handle('zz:env:home', (_e, p) => homeDir(p || {}))
    ipcMain.handle('zz:env:clearCache', () => { clearCache(); return true })
    ipcMain.handle('zz:env:readSkill', (_e, p) => readSkill(p.path))
    ipcMain.handle('zz:env:paths', () => ({ skillsRoot: skillsRoot(), skillRoots: skillRoots(), mcpJson: globalMcpPath(), globalEnv: GLOBAL_ENV }))
  }
}
