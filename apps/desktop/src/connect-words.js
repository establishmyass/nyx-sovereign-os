/** Native connection screen. This page opens before a server or a web locale is available. */
const errors = new Map([
  ['Type the address of your server.', '请输入服务器地址。'],
  ['Remove hidden characters and backslashes from the server address.', '请移除地址中的隐藏字符和反斜杠。'],
  ["That doesn't look like an address. It is what you open in your browser, such as nyx.example.com.", '请输入有效的域名，例如 nyx.example.com。'],
  ['Leave the name and password out of the address.', '请从地址中移除用户名和密码。'],
  ["This address isn't encrypted, so others in the network could read along. Use one that starts with https://.", '此地址不加密，同一网络中的其他人可能看到通信内容。请使用 https:// 开头的地址。'],
  ['An address starts with https://.', '请输入 https:// 开头的地址。'],
  ["Something answers there, but it isn't Nyx.", '该地址可访问，但没有找到 Nyx 服务。请核对域名。'],
  ["The certificate of this address isn't valid, so the app can't be sure that it is your server.", '证书无效，无法确认服务器身份。请检查域名和 HTTPS 证书。'],
  ['Nobody answers at this address. Is the server running?', '无法连接，请检查服务器是否运行以及域名是否正确。'],
  ['The server changed. Try again.', '服务器已更换，请重试。'],
  ['Could not clear the previous session. Restart Nyx and try again.', '无法清除上一次登录信息。请重启 Nyx 后重试。'],
  ["Nyx can't be reached right now. Check the address and your connection.", '暂时无法连接 Nyx，请检查地址和网络。'],
  ['Only the public address was kept. Check the domain before using your private link on the next screen.', '只保留了公开地址。请先核对域名，再到下一页使用首次登录的私密链接。'],
])

/** @param {string} message @param {boolean} zh */
export function connectionProblem(message, zh) {
  if (!message || !zh) return message
  return errors.get(message) ?? '无法连接服务器。请核对地址和网络后重试。'
}
