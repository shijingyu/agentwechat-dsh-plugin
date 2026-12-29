import { digest } from './relay.js'

const desktop = '转桌面'
const expired = '这道题已结束或已转到 DSH 桌面，未提交这条选择。'
const numberList = /^\d+(?:[\s,，、]+\d+)*$/
const normalize = value => value.trim().replace(/[０-９]/g, c => String(c.charCodeAt(0) - 0xff10))

export function formatQuestion(q, index, total) {
  const options = q.options ?? []
  const title = q.header ? ` · ${q.header}` : ''
  const lines = [`【DSH 等你回答 ${index + 1}/${total}${title}】`, q.question]
  if (q.detail) lines.push(q.detail)
  for (const [i, opt] of options.entries()) {
    lines.push(`${i + 1}. ${opt.label}${opt.description ? ' — ' + opt.description : ''}`)
  }
  lines.push('', options.length ? (q.multiSelect ? '多选：回复编号，用逗号分隔。' : '单选：回复一个编号或选项名称。') : '请直接回复你的答案。')
  if (options.length) lines.push('其他答案请回复“自定义：内容”。')
  lines.push('可回复“跳过”或“转桌面”。10 分钟未答将转到桌面，不代选。')
  return lines.join('\n')
}

export function parseChoice(q, value) {
  const raw = value.trim(), input = normalize(raw)
  const options = q.options ?? []
  if (!raw) return null
  if (raw === '跳过') return { id: q.id, selected: [] }
  if (/^自定义[:：]/.test(raw) || !options.length) {
    const custom = raw.replace(/^自定义[:：]/, '').trim()
    return custom ? { id: q.id, selected: [], custom } : null
  }
  if (numberList.test(input)) {
    const numbers = [...new Set(input.split(/[\s,，、]+/).map(Number))]
    if ((!q.multiSelect && numbers.length !== 1) || numbers.some(n => n < 1 || n > options.length)) return null
    return { id: q.id, selected: numbers.map(n => options[n - 1].label) }
  }
  const matches = options.filter(o => o.label.trim() === raw)
  return matches.length === 1 ? { id: q.id, selected: [matches[0].label] } : null
}

// The live question waterfall can run before the asynchronous follow stream
// catches up. Verify the durable turn rather than guessing from the last DM.
function originatingCall(records, pending, request) {
  const events = records.map(r => r.event).filter(Boolean)
  const start = events.findLastIndex(e => e.type === 'turn/start')
  if (start < 0) return
  let peer, rpcId, call
  for (const e of events.slice(start + 1)) {
    if (e.type === 'turn/end') return
    if (e.surfaceOp !== 'append') continue
    if (e.type === 'user/message') {
      const src = e.data.source
      if (src?.kind === 'runtime-context') continue
      if (src?.kind !== 'user' || src.principal || !pending.has(src.rpcId)) return
      const sender = pending.get(src.rpcId)
      if (!sender || (peer && peer !== sender)) return
      peer = sender
      rpcId = src.rpcId
    }
    if (e.type === 'assistant/message') {
      const calls = e.data.message.content.filter(p => p.type === 'tool-call' && p.name === 'ask_user_question')
      call = calls.length === 1 ? calls[0] : undefined
    }
  }
  if (!peer || !call?.id || (request.wait && request.wait.callId !== call.id)) return
  const args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments
  const asked = args?.questions
  if (asked?.length !== request.questions.length || !request.questions.every((q, i) => {
    const item = asked[i]
    return item?.id === q.id && item.question === q.question && item.header === q.header && item.detail === q.detail &&
      !!item.multi_select === !!q.multiSelect && (item.options?.length ?? 0) === (q.options?.length ?? 0) &&
      (q.options ?? []).every((o, j) => item.options[j].label === o.label && item.options[j].description === o.description)
  })) return
  return { peer, rpcId, callId: call.id }
}

export class QuestionRelay {
  constructor({ sessions, address, pending, send, signal, report = () => {}, timeoutMs = 600000 }) {
    Object.assign(this, { sessions, address, pending, send, signal, report, timeoutMs })
  }

  async ask(request, next) {
    const { agent, questions, signal } = request
    if (agent?.id !== this.address.sessionId || this.signal.aborted || signal?.aborted ||
        !this.pending.size || this.active || request.timeout || request.wait?.timed ||
        !questions?.length || questions.some(q => q.intent != null)) return next()
    const lifetime = signal ? AbortSignal.any([signal, this.signal]) : this.signal
    let source
    try {
      const page = await this.sessions.events({ address: this.address, maxMessages: 200,
        turnWindow: { minMessages: 1, minTurns: 1 } }, lifetime)
      source = originatingCall(page.records, this.pending, request)
    } catch { signal?.throwIfAborted(); return next() }
    signal?.throwIfAborted()
    if (!source || this.active || this.signal.aborted) return next()
    const answers = []
    for (const [index, q] of questions.entries()) {
      const slot = { ...source, q, ready: false, ...Promise.withResolvers() }
      this.active = slot
      const cancel = () => slot.resolve(null)
      lifetime.addEventListener('abort', cancel, { once: true })
      let timer, answer
      try {
        const sent = this.send(slot.peer, formatQuestion(q, index, questions.length),
          ['question', slot.rpcId, slot.callId, index], lifetime)
        await Promise.race([sent, slot.promise])
        if (!lifetime.aborted) {
          slot.ready = true
          this.report({ choice: 'waiting' })
          timer = setTimeout(cancel, this.timeoutMs)
          answer = await slot.promise
        }
      } catch { /* On transport failure let DSH handle the original request. */ }
      finally {
        clearTimeout(timer)
        lifetime.removeEventListener('abort', cancel)
        this.active = null
        this.closed = { peer: slot.peer, until: Date.now() + 120000, labels: (q.options ?? []).map(o => o.label.trim()) }
      }
      if (signal?.aborted) this.report({ choice: 'cancelled' })
      signal?.throwIfAborted()
      if (!answer || this.signal.aborted) {
        this.report({ choice: 'desktop' })
        if (slot.ready && !this.signal.aborted) {
          void Promise.resolve().then(() => this.send(slot.peer, '本组答案未提交，请在电脑端 DSH 回答。',
            ['desktop', slot.rpcId, slot.callId, index])).catch(() => {})
        }
        return next()
      }
      answers.push(answer)
    }
    this.report({ choice: 'answered' })
    return { answers }
  }

  async consume(peer, value, id) {
    const slot = this.active
    const raw = value?.trim() ?? ''
    const notice = text => this.send(peer, text, ['question-help', digest(id)])
    if (!slot) {
      if (this.closed?.peer === peer && Date.now() < this.closed.until &&
          (numberList.test(normalize(raw)) || raw === '跳过' || raw === desktop || /^自定义[:：]/.test(raw) || this.closed.labels.includes(raw))) {
        await notice(expired)
        return true
      }
      return false
    }
    if (slot.peer !== peer) return false
    if (!slot.ready) {
      await notice('请等题目发送完，再回复选项。')
      return true
    }
    if (raw === desktop) {
      slot.resolve(null)
      return true
    }
    const answer = parseChoice(slot.q, raw)
    if (!answer) {
      await notice('没有提交。请检查选项编号，或回复“自定义：内容”“跳过”“转桌面”。')
      return true
    }
    slot.resolve(answer)
    return true
  }
}
