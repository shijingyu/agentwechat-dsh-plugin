import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { client } from '../src/client.js'
import { isId, resolveAdmins, saveConfig, validate } from '../src/config.js'

const expand = path => path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
async function binary(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    const path = join(dir, name)
    try { await access(path, constants.X_OK); return path } catch { /* Try next directory. */ }
  }
}

const terminal = createInterface({ input: process.stdin, output: process.stdout })
const ask = async text => (await terminal.question(text)).trim()
let hint = '未在 PATH 找到 wx，请安装 AgentWechat CLI 并确认 wx --version 正常。'
try {
  console.log('AgentWechat → DSH | 设置管理员（将替换完整名单；取消则保留原配置）')
  console.log('仅填本机令牌文件路径，不要粘贴密钥。管理员能够使用所绑定会话的工具和额度。')
  const wxPath = await binary('wx')
  if (!wxPath) throw Error('missing wx')
  hint = '请检查输入的路径、账号 ID 和端口。'
  const accountId = await ask('AgentWechat 账号 ID（wx accounts list 中的 id）：')
  const port = (await ask('本机 AgentWechat 端口 [6174]：')) || '6174'
  if (!isId(accountId) || !/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) throw Error('invalid settings')
  const tokenFile = expand(await ask('令牌文件的绝对路径（可用 ~/）：'))
  if (!isAbsolute(tokenFile) || !(await stat(tokenFile)).isFile()) throw Error('invalid token file')
  const config = { wxPath, accountId, server: `http://127.0.0.1:${port}`, tokenFile, ffmpeg: await binary('ffmpeg'), admins: [] }
  if (!config.ffmpeg) console.warn('未找到 ffmpeg，语音暂不可用；其他功能不受影响。')
  const wx = client(config, new AbortController().signal)
  hint = '无法确认账号在线。检查 wx、API 权限、账号 ID、端口和令牌文件。'
  const auth = await wx.run('auth', 'status')
  if (auth.id !== accountId || !auth.authenticated || auth.connection !== 'online') throw Error('not online')
  hint = '请确认至少一个不重复的微信号或联系人 ID，且都是已添加的好友。昵称和备注无效。'
  const names = (await ask('管理员微信号或联系人 ID（多个用逗号分隔）：')).split(/[,，]/).map(s => s.trim())
  const ids = await resolveAdmins(wx, names)
  if (ids.includes(auth.ownUsername)) throw Error('self')
  for (const [i, peerId] of ids.entries()) {
    console.log(`管理员 ${i + 1}：${names[i]} → ${peerId}`)
    const sessionId = await ask('粘贴专属会话 ID（DSH 左侧会话 … → 复制 Session ID）：')
    config.admins.push({ peerId, sessionId })
  }
  hint = '每位管理员必须有不同且非空的 Session ID。请使用会话菜单中的“复制 Session ID”。'
  validate(config)
  console.log('核对以下绑定。不要复用含隐私的会话，也不要把管理员权限交给不信任的人。')
  for (const { peerId, sessionId } of config.admins) console.log(`${peerId} → ${sessionId}`)
  if (await ask(`确认将完整名单替换为上面 ${ids.length} 位管理员？输入 YES 保存：`) === 'YES') {
    hint = '请检查配置文件及目录权限，且不能把已绑定的会话转交另一管理员。'
    await saveConfig(config)
    console.log('名单已保存，尚未验证 DSH 会话。请等插件加载后再用管理员私聊发送“只回复：连接成功”。')
  } else console.log('已取消，配置未更改。')
} catch {
  console.error(`设置失败，未保存。${hint}`)
  process.exitCode = 1
} finally { terminal.close() }
