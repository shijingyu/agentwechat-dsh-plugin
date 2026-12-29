import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

// User-owned data lives outside the checkout and the DSH profile. Never
// accept a binding from a message, an attachment or the session's cwd.
export const configPath = join(homedir(), '.config', 'agentwechat-dsh-plugin', 'config.json')
export const isId = value => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(value)
const pathOK = value => typeof value === 'string' && isAbsolute(value) && !/[\x00-\x1f]/.test(value)

export function validate(config) {
  if (!isId(config?.accountId) || !pathOK(config.wxPath) || !pathOK(config.tokenFile) ||
      (config.ffmpeg !== undefined && !pathOK(config.ffmpeg))) throw Error('invalid connection settings')
  const url = new URL(config.server)
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw Error('expected local server')
  if (!Array.isArray(config.admins) || !config.admins.length) throw Error('at least one administrator required')
  const peers = new Set(), sessions = new Set()
  for (const { peerId, sessionId } of config.admins) {
    if (!isId(peerId) || !isId(sessionId) || peers.has(peerId) || sessions.has(sessionId)) {
      throw Error('invalid or duplicate admin/session')
    }
    peers.add(peerId)
    sessions.add(sessionId)
  }
  return config
}

export async function loadConfig(file = configPath) {
  const stat = await lstat(file)
  if (!stat.isFile() || stat.size > 65536 || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw Error('unsafe configuration file')
  }
  return validate(JSON.parse(await readFile(file, 'utf8')))
}

export async function saveConfig(config, file = configPath) {
  const text = JSON.stringify(validate(config), null, 2) + '\n'
  if (Buffer.byteLength(text) > 65536) throw Error('configuration too large')
  const previous = await loadConfig(file).catch(err => {
    if (err.code !== 'ENOENT') throw err
  })
  for (const { sessionId, peerId } of config.admins) {
    const prev = previous?.admins.find(admin => admin.sessionId === sessionId)
    if (prev && (previous.accountId !== config.accountId || prev.peerId !== peerId)) {
      throw Error('cannot transfer an existing session to another admin')
    }
  }
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${randomUUID()}.tmp`
  await writeFile(tmp, text, { flag: 'wx', mode: 0o600 })
  await rename(tmp, file)
}

// Alias lookup happens once at setup. Runtime only accepts the resolved ID,
// so a renamed contact or a re-assigned alias cannot inherit access.
export async function resolveAdmins(wx, names) {
  if (!names.length || !names.every(isId)) throw Error('invalid identifier')
  const matches = names.map(() => new Set())
  const cursors = new Set()
  let cursor
  do {
    if (cursors.has(cursor)) throw Error('repeated contact page')
    cursors.add(cursor)
    const page = await wx.run('contacts', 'list', '--limit', '100', ...(cursor ? ['--cursor', cursor] : []))
    for (const contact of page.items) {
      if (contact.relation !== 'friend' || contact.blocked !== false || !isId(contact.id)) continue
      names.forEach((name, i) => {
        if (contact.alias === name || contact.id === name) matches[i].add(contact.id)
      })
    }
    cursor = page.nextCursor
  } while (cursor)
  if (matches.some(set => set.size !== 1)) throw Error('missing or ambiguous contact')
  const ids = matches.map(set => [...set][0])
  if (new Set(ids).size !== ids.length) throw Error('duplicate contact')
  return ids
}
