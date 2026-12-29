import { createReadStream } from 'node:fs'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { authorized, verifiedMessage, promptId, Replies } from './relay.js'
import { sendReply } from './outbound.js'
import { voiceInput, VoiceError } from './voice.js'
import { QuestionRelay } from './questions.js'
import { downloadImage } from './image.js'

// Staging names are generated locally. Never interpret a body or filename as a command.
async function attachment(ctx, sessionId, wx, msg, signal) {
  const dir = await mkdtemp(join(tmpdir(), 'agentwechat-in-'))
  try {
    const image = msg.type === 3
    const path = image ? await downloadImage(wx, msg, dir, signal) : join(dir, 'attachment')
    if (!image) await wx.run('messages', 'media', msg.threadId, msg.id, '--output', path, '--wait', '30')
    signal.throwIfAborted()
    const info = await lstat(path)
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > 32 * 1024 * 1024) throw Error('attachment-size')
    const name = basename(String(msg.media?.fileName || msg.media?.filename || 'attachment')).replace(/[\x00-\x1f]/g, '').slice(0, 160)
    if (msg.type === 3 && info.size <= 10 * 1024 * 1024) {
      const bytes = await readFile(path)
      const head = bytes.subarray(0, 12).toString('hex')
      const mediaType = head.startsWith('ffd8ff') ? 'image/jpeg' : head.startsWith('89504e470d0a1a0a') ? 'image/png' :
        head.startsWith('47494638') ? 'image/gif' : head.startsWith('52494646') && head.endsWith('57454250') ? 'image/webp' : null
      if (mediaType) return [{ type: 'image', name, mediaType, data: bytes.toString('base64') }]
    }
    const data = createReadStream(path, { signal })
    try {
      const { receiptId } = await ctx.fileUploads.uploadStream({ sessionId, data, name, signal })
      return [{ type: 'file', receiptId }]
    } finally { data.destroy() }
  } finally {
    // Only remove the private, newly-created staging directory for this one download.
    await rm(dir, { recursive: true, force: true })
  }
}

export function bridge(ctx, { sessionId, accountId, peerId }, wx, signal, report) {
  const sessions = ctx.sessionController
  const replies = new Replies()
  const recent = new Set()
  const address = { kind: 'session', sessionId }
  let root
  const questions = new QuestionRelay({ sessions, address, pending: replies.pending, signal, report,
    send: (peer, text, ids, lifetime = signal) => sendReply({ wx, peer, text, ids, sessionId, signal: lifetime, report, plainText: true }) })

  function remember(id) {
    recent.add(id)
    if (recent.size > 1024) recent.delete(recent.values().next().value)
  }

  async function reply(peer, text, ids) {
    return sendReply({ wx, peer, text, ids, sessionId, root, signal, report })
  }

  async function incoming(event) {
    signal.throwIfAborted()
    if (!authorized(accountId, peerId, event)) return
    const { threadId, messageId } = event.data
    const msg = await wx.run('messages', 'get', threadId, messageId)
    signal.throwIfAborted()
    if (!verifiedMessage(accountId, peerId, event, msg)) return
    const id = promptId(sessionId, msg)
    if (recent.has(id) || replies.pending.has(id)) return
    if (await questions.consume(threadId, msg.type === 1 && typeof msg.body === 'string' ? msg.body : '', id)) {
      remember(id)
      return
    }
    let content
    if (msg.type === 1 && typeof msg.body === 'string' && msg.body.trim()) {
      content = [{ type: 'text', text: msg.body }]
    } else if (msg.type === 34) {
      try {
        content = await voiceInput(ctx, wx, msg, signal)
        report({ lastVoice: Date.now(), voiceStatus: 'recognized' })
      } catch (err) {
        signal.throwIfAborted()
        const failure = err instanceof VoiceError ? err : new VoiceError('failed')
        report({ voiceStatus: failure.code })
        return reply(threadId, failure.message, [id, 'voice-error'])
      }
    } else if (msg.type === 3 || (msg.type === 49 && Number(msg.appMessageType) === 6)) {
      try { content = await attachment(ctx, sessionId, wx, msg, signal) }
      catch {
        signal.throwIfAborted()
        if (msg.type === 3) return reply(threadId, '未能取得可用的原图或标准图，未转交 DSH。请勾选“原图”重发，或以文件发送（最大 32 MiB）。', [id, 'image-error'])
        return reply(threadId, '附件读取失败或超过 32 MiB，请换小文件或在 DSH 中上传。', [id, 'media'])
      }
    } else {
      return reply(threadId, '此类消息未转交 DSH，请直接发文字、语音、图片或普通文件。', [id, 'format'])
    }
    signal.throwIfAborted()
    replies.pending.set(id, threadId)
    try {
      const res = await sessions.prompt({ sessionId, requestId: id, mode: 'queue', content,
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }, signal)
      if (!res?.accepted) throw Error('not-admitted')
      remember(id)
      report({ lastAccepted: Date.now() })
    } catch {
      signal.throwIfAborted()
      // Admission may have succeeded even if its acknowledgement was lost.
      // Never retry a command with possible external side effects.
      remember(id)
      replies.pending.delete(id)
      await reply(threadId, '无法确认 DSH 已接收，请先在电脑上检查目标会话和任务状态，不要重复提交。', [id, 'unconfirmed'])
    }
  }

  async function follow() {
    const feed = sessions.follow({ address, maxMessages: 100, turnWindow: { minMessages: 1, minTurns: 2 } }, signal)
    for await (const frame of feed) {
      signal.throwIfAborted()
      if (frame.type === 'snapshot') {
        if (frame.header.id !== sessionId) throw Error('wrong-session')
        root = frame.header.cwd
        replies.turn = null
        report({ session: 'connected' })
      }
      const rows = frame.type === 'snapshot' ? frame.records : [frame]
      for (const row of rows) {
        if (row.type !== 'event') continue
        const out = replies.observe(row.event)
        if (!out) continue
        await reply(out.peer, out.text, out.ids)
        for (const id of out.ids) replies.pending.delete(id)
      }
    }
  }
  return { listen: listener(wx, accountId, incoming, report), follow, incoming, ask: questions.ask.bind(questions) }
}

export function listener(wx, accountId, incoming, report) {
  let cursor
  return async function listen() {
    const auth = await wx.run('auth', 'status')
    if (auth.id !== accountId || !auth.authenticated || auth.connection !== 'online') throw Error('offline')
    let after = cursor
    if (cursor === undefined) {
      // Establish a fresh boundary on activation. Never execute an old chat history.
      const page = await wx.run('events', 'list', '--limit', '2')
      cursor = page.nextCursor
      // Read the boundary itself once as a transport probe, not as a prompt.
      after = page.items.at(-2)?.cursor ?? cursor
    }
    if (typeof cursor !== 'string' || !cursor) throw Error('cursor')
    let probing = after !== cursor
    report({ wechat: probing ? 'connecting' : 'watching' })
    for await (const event of wx.stream(after)) {
      if (event.accountId !== accountId || typeof event.cursor !== 'string') throw Error('unexpected-stream')
      if (probing) {
        if (event.cursor !== cursor) throw Error('boundary-missed')
        probing = false
        report({ wechat: 'watching', verifiedStream: Date.now() })
        continue
      }
      if (event.cursor === cursor || event.data?.threadId === auth.ownUsername) {
        cursor = event.cursor
        continue
      }
      try { await incoming(event) } catch {
        // Bad attachments or a broken binding must not stall all admins.
        report({ incomingError: true })
      }
      cursor = event.cursor
    }
  }
}
