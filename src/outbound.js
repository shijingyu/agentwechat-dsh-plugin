import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chunks, digest } from './relay.js'

// Only inline images in the final answer are requests to transmit bytes. Never
// upload a link in a code sample, fetch a URL or follow a link out of the project.
export function partsOf(text) {
  const parts = []
  let plain = '', fence = '', card = null
  function finishCard() {
    if (card === null) return
    let title = ''
    try {
      const parsed = JSON.parse(card)
      if (typeof parsed.title === 'string') {
        title = Array.from(parsed.title.replace(/[\x00-\x1f\s]+/g, ' ').trim()).slice(0, 60).join('')
      }
    } catch { /* Never pass an unreadable action payload or its arguments to chat. */ }
    plain += `【DSH 操作${title ? '：' + title : ''}】请在电脑端 DSH 打开这条消息，查看并决定是否操作。\n`
    card = null
  }
  function flush() {
    for (const value of chunks(plain.trim())) parts.push({ text: value })
    plain = ''
  }
  for (const line of text.split(/\r?\n/)) {
    const marker = line.match(/^\s*(```+|~~~+)/)?.[1]
    if (marker && !fence) {
      fence = marker
      if (/^action-card(?:\s|$)/i.test(line.trim().slice(marker.length).trim())) card = ''
      continue
    }
    if (marker && marker.startsWith(fence) && line.trim() === marker) { finishCard(); fence = ''; continue }
    if (card !== null) { card += line + '\n'; continue }
    if (fence) { plain += line + '\n'; continue }
    const pattern = /`([^`]+)`|(!?)\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|([^()\n]+))\s*\)/g
    let start = 0
    const clean = s => s.replace(/\*\*([^*]+)\*\*/g, '$1')
    const source = line.replace(/^#{1,6}\s+/, '')
    for (const m of source.matchAll(pattern)) {
      plain += clean(source.slice(start, m.index))
      start = m.index + m[0].length
      if (m[1]) { plain += m[1]; continue }
      const target = (m[4] || m[5]).trim()
      if (/^https?:\/\//i.test(target)) {
        plain += (m[3] ? m[3] + '：' : '') + target
      } else if (m[2]) {
        flush()
        parts.push({ image: target })
      } else plain += m[3]
    }
    plain += clean(source.slice(start)) + '\n'
  }
  finishCard()
  flush()
  return parts
}

async function localImage(root, target) {
  if (!root || !isAbsolute(root)) throw Error('no-workspace')
  const path = /^file:\/\//i.test(target) ? fileURLToPath(target) : decodeURIComponent(target)
  // No network shares, device paths or alternate data streams on Windows.
  if (process.platform === 'win32' && (/^[\\/]{2}/.test(path) || /^[\\/]{2}/.test(root) ||
      path.replace(/^[A-Za-z]:[\\/]/, '').includes(':'))) throw Error('invalid-path')
  const file = resolve(root, path)
  const rel = relative(root, file)
  if (!rel || isAbsolute(rel) || rel.split(sep).some(s => s.startsWith('.')) || /[\x00-\x1f]/.test(file)) throw Error('invalid-path')
  const base = await realpath(root)
  if (await realpath(file) !== resolve(base, rel)) throw Error('symlink')
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size < 12 || info.size > 32 * 1024 * 1024) throw Error('invalid-size')
    const head = Buffer.alloc(12)
    await handle.read(head, 0, head.length, 0)
    const signature = head.toString('hex')
    const ext = extname(file).toLowerCase()
    if ((['.jpeg', '.jpg'].includes(ext) && signature.startsWith('ffd8ff')) ||
        (ext === '.png' && signature.startsWith('89504e470d0a1a0a')) ||
        (ext === '.webp' && signature.startsWith('52494646') && signature.endsWith('57454250')) ||
        (ext === '.gif' && /^47494638(37|39)61/.test(signature))) return file
    throw Error('invalid-image')
  } finally { await handle.close() }
}

export async function sendReply({ wx, peer, text, ids, sessionId, root, signal, report = () => {}, plainText = false }) {
  const key = digest(JSON.stringify([sessionId, peer, ids]))
  const seen = new Set()
  async function send(suffix, ...args) {
    signal.throwIfAborted()
    const receipt = await wx.run('messages', 'send', peer, ...args, '--idempotency-key', `dsh-${key}-${suffix}`, '--wait', '30')
    if (receipt?.state !== 'accepted') throw Error('send-not-accepted')
  }
  const parts = plainText ? chunks(text).map(text => ({ text })) : partsOf(text)
  for (const [i, part] of parts.entries()) {
    if (part.text) {
      await send(i, '--text=' + part.text)
      continue
    }
    let file
    try { file = await localImage(root, part.image) } catch {
      await send(`missing-${i}`, '--text=图片不存在、格式不支持或不在当前项目内，未发送。')
      continue
    }
    if (seen.has(file)) continue
    seen.add(file)
    try {
      await send(`image-${i}`, '--image', file, '--image-quality', 'original')
      report({ lastImage: Date.now() })
    } catch {
      signal.throwIfAborted()
      report({ lastImageError: Date.now() })
      await send(`error-${i}`, '--text=未能确认图片发送成功，请检查微信，未收到可让我重发。')
    }
  }
  report({ lastReply: Date.now() })
}
