import { createHash } from 'node:crypto'

export const digest = value => createHash('sha256').update(value).digest('hex')

export function authorized(account, peer, event) {
  const d = event?.data
  return event?.accountId === account && event.kind === 'message.committed' &&
    d?.direction === 'incoming' && d.origin === 'live' &&
    (!('accountId' in d) || d.accountId === account) &&
    typeof d.messageId === 'string' && !!d.messageId.trim() &&
    typeof d.threadId === 'string' && !d.threadId.includes('@') &&
    !!account && !!peer && d.threadId === peer
}

export function verifiedMessage(account, peer, event, msg) {
  if (!authorized(account, peer, event)) return false
  const { threadId, messageId } = event.data
  return msg?.accountId === account && msg.id === messageId && msg.direction === 'incoming' &&
    msg.threadId === threadId && msg.peerId === threadId && msg.senderId === threadId &&
    !msg.recalled && !msg.revoked
}

export function promptId(sessionId, msg) {
  return 'wx-' + digest(JSON.stringify([sessionId, msg.accountId, msg.threadId, msg.serverId || msg.id]))
}

// Never send the latest assistant output merely because the session became idle.
// Bind each completed turn to a submission that this instance actually made.
export class Replies {
  pending = new Map()
  turn = null

  observe(event) {
    const d = event.data
    if (event.type === 'turn/start') {
      this.turn = { number: d.turn, ids: new Set(), mixed: false, text: '' }
      return
    }
    const t = this.turn
    if (!t) return
    if (event.type === 'user/message' && event.surfaceOp === 'append') {
      const src = d.source
      if (src?.kind === 'user' && this.pending.has(src.rpcId) && !src.principal) t.ids.add(src.rpcId)
      else if (src?.kind !== 'runtime-context') t.mixed = true
    }
    if (d.turn !== t.number) return
    if (event.type === 'assistant/message' && event.surfaceOp === 'append') {
      const parts = d.message?.content ?? []
      t.text = d.interrupted || parts.some(p => p.type === 'tool-call') ? '' :
        parts.filter(p => p.type === 'text').map(p => p.text).join('')
    }
    if (event.type !== 'turn/end') return
    this.turn = null
    const ids = [...t.ids]
    if (!ids.length) return
    const peer = this.pending.get(ids[0])
    const text = t.mixed ? '这一轮还包含桌面输入，请在 DSH 查看答复。' :
      d.reason?.kind !== 'completed' || !t.text.trim() ? '这一轮没有可回传的完整文字答复，请在 DSH 查看状态。' : t.text
    return { peer, ids, text }
  }
}

export function chunks(text) {
  // Split on Unicode code points, staying below the WeChat text byte limit.
  const result = []
  let part = '', size = 0
  for (const c of text) {
    const bytes = Buffer.byteLength(c)
    if (size + bytes > 1800) {
      result.push(part)
      size = 0
      part = ''
    }
    part += c
    size += bytes
  }
  if (part) result.push(part)
  return result
}
