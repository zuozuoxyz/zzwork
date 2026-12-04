// 退出确认的共享状态：用户点确认退出、或「更新后重启」时置位，
// 让主窗口 close 拦截放行，避免重复弹确认框、或卡住自动更新后的退出。
let allowed = false

module.exports = {
  allowQuit() { allowed = true },
  isAllowed() { return allowed }
}
