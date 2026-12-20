// core -> main 的远程文件能力桥接：core 不能直接 require main/services（打包后路径会失效），
// 由主进程启动时注入 remotefs 实现。
let impl = null

function setRemoteFs(v) { impl = v || null }
function remoteFs() {
  if (!impl) throw new Error('远程文件服务尚未初始化')
  return impl
}

module.exports = { setRemoteFs, remoteFs }
