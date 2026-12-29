import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setImmediate as tick } from 'node:timers/promises'
import { partsOf, sendReply } from '../src/outbound.js'
import { bridge } from '../src/index.js'
import { QuestionRelay, parseChoice } from '../src/questions.js'
import { authorized, verifiedMessage, Replies, chunks } from '../src/relay.js'

// Synthetic identities only. The WeChat transport and DSH services are all fakes.
const accountId = 'demo-account'
const peer = 'demo-admin'
const config = { sessionId: 'dummy-session', accountId, peerId: peer }
const data = { origin: 'live', direction: 'incoming', threadId: peer, messageId: 'm' }
const event = { accountId, kind: 'message.committed', data, cursor: '12' }
const msg = { accountId, direction: 'incoming', id: 'm', peerId: peer, senderId: peer, threadId: peer,
  type: 1, body: '请检查这个项目\n$(echo test) 🧪', serverId: 's' }
const row = (type, data) => ({ type: 'event', event: { type, data, surfaceOp: 'append' } })
const start = row('turn/start', { turn: 2 })
const user = rpcId => row('user/message', { source: { kind: 'user', rpcId } })
const answer = row('assistant/message', { turn: 2, message: { content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text: '完成' }] } })
const end = row('turn/end', { turn: 2, reason: { kind: 'completed' } })
const signal = new AbortController().signal

const single = { id: 'color', header: '配色', question: '选一个颜色？', options: [
  { label: '蓝色 (Recommended)', description: '适合夜景' }, { label: '绿色' }, { label: '白色' }] }
const multi = { ...single, id: 'more', question: '还有哪些颜色？', multiSelect: true }
const free = { id: 'name', question: '名字是什么？' }
const agent = { id: config.sessionId }
function askRow(questions) {
  const args = questions.map(({ multiSelect, ...rest }) => ({ ...rest, multi_select: multiSelect }))
  const block = { type: 'tool-call', name: 'ask_user_question', id: 'call-1', arguments: JSON.stringify({ questions: args }) }
  return row('assistant/message', { turn: 2, message: { content: [{ type: 'reasoning', text: 'never-relay' }, block] } })
}

test('numbering, exact labels, custom text and skip preserve the DSH answer shape', () => {
  assert.deepEqual(parseChoice(single, '１'), { id: 'color', selected: ['蓝色 (Recommended)'] })
  assert.deepEqual(parseChoice(single, '绿色'), { id: 'color', selected: ['绿色'] })
  assert.deepEqual(parseChoice(multi, '1，３、1'), { id: 'more', selected: ['蓝色 (Recommended)', '白色'] })
  assert.deepEqual(parseChoice(single, '自定义： 淡紫色'), { id: 'color', selected: [], custom: '淡紫色' })
  assert.deepEqual(parseChoice(free, '夏日'), { id: 'name', selected: [], custom: '夏日' })
  assert.deepEqual(parseChoice(multi, '跳过'), { id: 'more', selected: [] })
  for (const bad of ['0', '4', '1,2', '2.1', '自定义：', '蓝', '']) assert.equal(parseChoice(single, bad), null)
})

test('only verified text answers a live tool; no media uploads, duplicate answers or extra prompts', async t => {
  const stop = new AbortController(), sent = [], prompts = [], reports = []
  t.after(() => stop.abort())
  const questions = [{ ...single, question: '选颜色 ![图片](<a.jpg>)' }, multi, free]
  let message
  const wx = { async run(...a) {
    if (a[1] === 'get') return message
    assert.equal(a[1], 'send'); assert.equal(a[2], peer); assert.match(a[3], /^--text=/)
    sent.push(a[3]); return { state: 'accepted' }
  } }
  const sessionController = {
    async prompt(p) { prompts.push(p); return { accepted: true } },
    async events({ address }) {
      assert.equal(address.sessionId, config.sessionId)
      return { records: [start, row('user/message', { source: { kind: 'runtime-context' } }), user(prompts[0].requestId), askRow(questions)] }
    },
    async *follow() { yield start; yield user(prompts[0].requestId); yield askRow(questions); yield answer; yield end }
  }
  const relay = bridge({ sessionController }, config, wx, stop.signal, r => reports.push(r))
  async function input(id, body, extra = {}) {
    message = { ...msg, body, id, serverId: id, ...extra }
    await relay.incoming({ ...event, data: { ...data, messageId: id } })
    await tick()
  }
  await input('original', '出题')
  const result = relay.ask({ questions, agent, signal }, () => 'desktop')
  await tick()
  assert.match(sent[0], /1\/3 · 配色/); assert.match(sent[0], /1\. 蓝色 \(Recommended\) — 适合夜景/)
  assert(!sent[0].includes('never-relay')); assert.match(sent[0], /a.jpg/)
  await input('forged', '1', { senderId: 'wrong' }); assert.equal(sent.length, 1)
  await input('bad', '9'); assert.match(sent.at(-1), /没有提交/)
  await input('audio', '1', { type: 34 }); assert.match(sent.at(-1), /没有提交/)
  await input('first', '2'); assert.match(sent.at(-1), /2\/3.*配色/)
  await input('first', '2'); assert.match(sent.at(-1), /2\/3/)
  await input('second', '1,3'); assert.match(sent.at(-1), /3\/3/)
  await input('third', '夏日')
  assert.deepEqual(await result, { answers: [
    { id: 'color', selected: ['绿色'] }, { id: 'more', selected: ['蓝色 (Recommended)', '白色'] },
    { id: 'name', selected: [], custom: '夏日' }] })
  assert.equal(prompts.length, 1); assert.equal(reports.at(-1).choice, 'answered')
  await relay.follow(); assert.equal(sent.at(-1), '--text=完成')
  await input('late', '2'); assert.match(sent.at(-1), /已结束/); assert.equal(prompts.length, 1)
  await input('new', '跳过前一步，做下一步'); assert.equal(prompts.length, 2)
})

function harness(t, { questions = [single], send, timeoutMs = 1500 } = {}) {
  const host = new AbortController(), req = new AbortController()
  t.after(() => host.abort())
  const sent = [], reports = [], records = [start, user('wx'), askRow(questions)]
  const relay = new QuestionRelay({ sessions: { events: async () => ({ records }) }, address: { kind: 'session', sessionId: agent.id },
    pending: new Map([['wx', peer]]), signal: host.signal, report: r => reports.push(r.choice), timeoutMs,
    send: send ?? (async (_, text) => { sent.push(text) }) })
  const next = t.mock.fn(() => 'desktop')
  const ask = changes => relay.ask({ agent, questions, signal: req.signal, ...changes }, next)
  return { sent, reports, records, relay, ask, next, req, host }
}

test('approvals, plan reviews, timed questions, unrelated sessions and mixed turns stay in DSH', async t => {
  const h = harness(t)
  for (const change of [{ agent: undefined }, { agent: { id: 'other' } }, { wait: { timed: true, callId: 'call-1' } },
    { timeout: { id: 'deadline' } }, { questions: [{ ...single, intent: { kind: 'approval' } }] },
    { questions: [{ ...single, intent: { kind: 'plan-review' } }] }, { questions: [{ ...single, options: [] }] },
    { wait: { callId: 'other' } }]) assert.equal(await h.ask(change), 'desktop')
  for (const item of [user('desktop'), end, start, answer, row('user/message', { source: { kind: 'user', rpcId: 'wx', principal: 'other' } })]) {
    h.records.push(item); assert.equal(await h.ask(), 'desktop'); h.records.pop()
  }
  assert.equal(h.sent.length, 0)
})

test('desktop transfer abandons the partial batch; a different peer cannot choose', async t => {
  const h = harness(t, { questions: [single, multi] })
  const pending = h.ask(); await tick()
  assert.equal(await h.relay.consume('wrong', '1', 'a'), false)
  await h.relay.consume(peer, '跳过', 'b'); await tick(); assert.match(h.sent.at(-1), /2\/2/)
  await h.relay.consume(peer, '转桌面', 'c'); assert.equal(await pending, 'desktop')
  assert.equal(h.next.mock.callCount(), 1); assert.match(h.sent.at(-1), /未提交/)
})

test('timeout never selects an option and intercepts late labels or numbers', async t => {
  const h = harness(t, { timeoutMs: 10 })
  assert.equal(await h.ask(), 'desktop'); assert.equal(h.next.mock.callCount(), 1)
  for (const s of ['１', '绿色', '跳过']) assert(await h.relay.consume(peer, s, s))
  assert.match(h.sent.at(-1), /已结束/)
})

test('send error or plugin disable delegates exactly once', async t => {
  const a = harness(t, { send: async () => { throw Error('offline') } })
  assert.equal(await a.ask(), 'desktop'); assert.equal(a.next.mock.callCount(), 1)
  const b = harness(t); const pending = b.ask(); await tick(); b.host.abort()
  assert.equal(await pending, 'desktop'); assert.equal(b.next.mock.callCount(), 1)
})

test('DSH cancellation while sending or waiting does not answer or reopen the question', async t => {
  for (const send of [undefined, () => new Promise(() => {})]) {
    const h = harness(t, { send }); const pending = h.ask(); await tick(); h.req.abort()
    await assert.rejects(pending, { name: 'AbortError' }); assert.equal(h.next.mock.callCount(), 0)
    assert.equal(h.reports.at(-1), 'cancelled'); assert.equal(h.relay.active, null)
  }
})

test('desktop action cards become readable notices, never JSON or executable actions', () => {
  const card = ['请查看', '```action-card', '{"title":"语音输入","details":{"name":"private"}}', '```', '结束'].join('\n')
  const parts = partsOf(card)
  assert.equal(parts.length, 1); assert.match(parts[0].text, /语音输入.*电脑端 DSH/)
  assert(!parts[0].text.includes('private')); assert.match(parts[0].text, /结束$/)
  assert(!partsOf('```action-card\nsecret')[0].text.includes('secret'))
})

test('admin only, no echo, no group or forged message', () => {
  assert(authorized(accountId, peer, event))
  assert(verifiedMessage(accountId, peer, event, msg))
  assert(!authorized(accountId, 'other-admin', event))
  assert(!verifiedMessage(accountId, 'other-admin', event, msg))
  for (const change of [{ threadId: 'fake' }, { threadId: 'g@chatroom' }, { origin: 'history' }, { direction: 'outgoing' }, { accountId: 'wrong' }]) {
    assert(!authorized(accountId, peer, { ...event, data: { ...data, ...change } }))
  }
  assert(!authorized(accountId, peer, { ...event, accountId: 'other' }))
  for (const change of [{ senderId: 'fake' }, { accountId: 'fake' }, { peerId: 'fake' }, { threadId: 'other-admin' },
    { id: 'other' }, { recalled: true }, { revoked: true }, { direction: 'outgoing' }]) {
    assert(!verifiedMessage(accountId, peer, event, { ...msg, ...change }))
  }
})

test('fresh boundary, reconnect, duplicate, same-session prompt, reply once, no desktop leak', async () => {
  const sent = [], prompts = [], cursors = []
  const wx = {
    async run(...args) {
      if (args[0] === 'auth') return { id: accountId, authenticated: true, connection: 'online' }
      if (args[0] === 'events') return { nextCursor: '11', items: [{ cursor: '10' }, { cursor: '11' }] }
      if (args[1] === 'get') return msg
      if (args[1] === 'send') { sent.push(args); return { state: 'accepted' } }
      assert.fail()
    },
    async *stream(cursor) {
      cursors.push(cursor)
      if (cursor === '10') {
        yield { ...event, cursor: '11' }
        assert.equal(prompts.length, 0)
        yield event
      } else yield { ...event, cursor: '13' }
    }
  }
  const sessionController = {
    async prompt(p) { prompts.push(p); return { accepted: true } },
    async *follow({ address }) {
      assert.equal(address.sessionId, config.sessionId)
      yield { type: 'snapshot', header: { id: config.sessionId }, records: [start, user('desktop'), answer, end] }
      yield start; yield user(prompts[0].requestId); yield answer; yield end
    }
  }
  const b = bridge({ sessionController }, config, wx, signal, () => {})
  await b.listen(); await b.listen(); await b.follow(); await b.follow()
  assert.deepEqual(cursors, ['10', '12'])
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].mode, 'queue')
  assert.equal(prompts[0].sessionId, config.sessionId)
  assert.deepEqual(prompts[0].content, [{ type: 'text', text: msg.body }])
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].slice(0, 4), ['messages', 'send', peer, '--text=完成'])
})

test('mixed turns, tool calls and interrupted turns never forward private text', () => {
  for (const tail of [[user('desktop'), answer, end], [answer, row('turn/end', { turn: 2, reason: { kind: 'aborted' } })],
    [row('assistant/message', { turn: 2, message: { content: [{ type: 'text', text: '完成' }, { type: 'tool-call' }] } }), end]]) {
    const replies = new Replies()
    replies.pending.set('wx', peer)
    const out = [start, user('wx'), ...tail].map(r => replies.observe(r.event)).at(-1)
    assert(out.text.includes('DSH') && !out.text.includes('完成'))
  }
})

async function incomingImage(variants) {
  const prompts = [], sent = [], attempts = [], paths = []
  const wx = { async run(...args) {
    if (args[1] === 'get') return { ...msg, type: 3 }
    if (args[1] === 'send') { sent.push(args[3]); return { state: 'accepted' } }
    assert.equal(args[1], 'media')
    const variant = args[args.indexOf('--quality') + 1]
    const path = args[args.indexOf('--output') + 1]
    attempts.push(variant); paths.push(path)
    const actual = variants[attempts.length - 1]
    await writeFile(path, Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.from(String(actual))]), { flag: 'wx' })
    if (actual instanceof Error) throw actual
    return { accountId, messageId: msg.id, state: 'available', kind: 'image', variant, actualVariant: actual }
  } }
  const sessionController = { async prompt(p) { prompts.push(p); return { accepted: true } } }
  await bridge({ sessionController }, config, wx, signal, () => {}).incoming(event)
  assert(paths.every(p => !existsSync(p)))
  const images = prompts.map(p => Buffer.from(p.content[0].data, 'base64').subarray(3).toString())
  return { attempts, images, sent }
}

test('inbound images request original explicitly and pass its bytes unchanged', async () => {
  assert.deepEqual(await incomingImage(['original']), { attempts: ['original'], images: ['original'], sent: [] })
})

test('missing originals fall back to standard with a separate staging file, never best', async () => {
  const unavailable = Object.assign(Error('not available'), { stderr: '{"error":{"code":"media_variant_unavailable"}}\n' })
  for (const first of [unavailable, 'thumbnail']) {
    assert.deepEqual(await incomingImage([first, 'standard']), {
      attempts: ['original', 'standard'], images: ['standard'], sent: [] })
  }
})

test('reject thumbnail-only, unknown quality and transport failures, without submitting a prompt', async () => {
  for (const variants of [['thumbnail', 'thumbnail'], [undefined], [Error('private')]]) {
    const result = await incomingImage(variants)
    assert.equal(result.attempts.length, variants.length); assert.equal(result.images.length, 0)
    assert.equal(result.sent.length, 1); assert.match(result.sent[0], /原图/); assert(!result.sent[0].includes('private'))
  }
})

test('media uses a DSH receipt, not message XML or a remote path', async () => {
  const prompts = []
  const wx = { async run(...args) {
    if (args[1] === 'get') return { ...msg, type: 49, appMessageType: 6, media: { filename: '../../demo.txt' } }
    assert.equal(args[1], 'media')
    assert(!args.includes('--quality'))
    await writeFile(args[args.indexOf('--output') + 1], 'demo')
  } }
  const ctx = {
    sessionController: { async prompt(p) { prompts.push(p); return { accepted: true } } },
    fileUploads: { async uploadStream({ name, data }) {
      assert.equal(name, 'demo.txt'); let content = ''; for await (const b of data) content += b
      assert.equal(content, 'demo'); return { receiptId: 'receipt' }
    } }
  }
  await bridge(ctx, config, wx, signal, () => {}).incoming(event)
  assert.deepEqual(prompts[0].content, [{ type: 'file', receiptId: 'receipt' }])
})

test('split by byte size without breaking Unicode', () => {
  const text = '中🙂A'.repeat(700)
  assert.equal(chunks(text).join(''), text)
  assert(chunks(text).every(p => Buffer.byteLength(p) <= 1800 && p.isWellFormed()))
})

// Only the transcoding cases require FFmpeg. The rest run on a bare Node installation.
const ffmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 5000 })
const requiresFFmpeg = { skip: ffmpeg.error?.code === 'ENOENT' ? 'FFmpeg not on PATH' : false }

// Synthetic stereo PCM fixture; no microphone, WeChat messages or cloud calls.
function sampleWave(seconds = 1) {
  const size = seconds * 8000 * 4
  const wave = Buffer.alloc(44 + size)
  wave.write('RIFF'); wave.writeUInt32LE(36 + size, 4); wave.write('WAVEfmt ', 8)
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(2, 22)
  wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(32000, 28)
  wave.writeUInt16LE(4, 32); wave.writeUInt16LE(16, 34)
  wave.write('data', 36); wave.writeUInt32LE(size, 40)
  return wave
}

function voiceBridge({ bytes = sampleWave(), ready = 'ready', enabled = true, transcript = '  查询今天的天气  ', cancel, fail = false } = {}) {
  const calls = [], prompts = [], sent = [], files = [], requests = []
  const speech = {
    snapshot: () => ({ selection: { providerId: 'dsh-selected', language: 'zh' }, providers: [{ id: 'dsh-selected', preparation: { phase: ready } }] }),
    resolve(req) { requests.push(req); return { audio: req.audio, provider: 'pinned' } },
    async transcribe(spec, s) {
      assert.equal(spec.provider, 'pinned'); assert(!s.aborted)
      if (fail) throw Error('private provider diagnostics')
      cancel?.abort()
      return { text: transcript }
    },
  }
  const ctx = {
    get(name) { assert.equal(name, 'speechToText'); return enabled ? speech : undefined },
    sessionController: { async prompt(p) { prompts.push(p); return { accepted: true } } },
  }
  const wx = { async run(...args) {
    calls.push(args[1])
    if (args[1] === 'get') return { ...msg, type: 34, body: '<xml/>', transcript: { text: '不要采用微信的文本' } }
    if (args[1] === 'media') {
      assert.deepEqual(args.slice(2, 6), [peer, 'm', '--quality', 'normal'])
      const file = args[args.indexOf('--output') + 1]; files.push(file); await writeFile(file, bytes); return
    }
    if (args[1] === 'send') { sent.push(args[3]); return { state: 'accepted' } }
    assert.fail('unexpected wx command')
  } }
  const b = bridge(ctx, config, wx, cancel?.signal ?? signal, () => {})
  return { b, calls, prompts, sent, files, requests }
}

test('verified voice -> FFmpeg -> canonical WAV -> only DSH transcript as a single prompt', requiresFFmpeg, async () => {
  const v = voiceBridge()
  await v.b.incoming({ ...event, data: { ...data, threadId: 'stranger' } })
  assert.deepEqual(v.calls, [])
  await v.b.incoming(event); await v.b.incoming(event)
  assert.deepEqual(v.calls, ['get', 'media', 'get'])
  assert.equal(v.requests.length, 1)
  const { audio, providerId, language } = v.requests[0]
  assert.equal(providerId, 'dsh-selected'); assert.equal(language, 'zh')
  // One second of mono PCM16 at 16 kHz, with no metadata chunks before the samples.
  assert.equal(audio.length, 32044)
  assert.equal(audio.toString('ascii', 0, 4), 'RIFF')
  assert.equal(audio.readUInt32LE(4), audio.length - 8)
  assert.equal(audio.toString('ascii', 8, 16), 'WAVEfmt ')
  assert.equal(audio.readUInt32LE(16), 16)
  assert.equal(audio.readUInt16LE(20), 1)
  assert.equal(audio.readUInt16LE(22), 1)
  assert.equal(audio.readUInt32LE(24), 16000)
  assert.equal(audio.readUInt32LE(28), 32000)
  assert.equal(audio.readUInt16LE(32), 2)
  assert.equal(audio.readUInt16LE(34), 16)
  assert.equal(audio.toString('ascii', 36, 40), 'data')
  assert.equal(audio.readUInt32LE(40), audio.length - 44)
  assert.equal(v.prompts.length, 1); assert.equal(v.prompts[0].sessionId, config.sessionId)
  assert.deepEqual(v.prompts[0].content, [{ type: 'text', text: '查询今天的天气' }])
  assert(!v.files.some(f => existsSync(f)))
})

test('voice disabled or not ready: no audio requested, no task submitted', async () => {
  for (const options of [{ enabled: false }, { ready: 'unprepared' }]) {
    const v = voiceBridge(options); await v.b.incoming(event)
    assert.deepEqual(v.calls, ['get', 'send']); assert.equal(v.prompts.length, 0)
    assert.match(v.sent[0], /语音输入/)
  }
})

test('empty, broken, overlong or failed speech never becomes a prompt or a WeChat ASR request', requiresFFmpeg, async () => {
  for (const options of [{ transcript: ' ' }, { fail: true }, { bytes: Buffer.from('invalid') }, { bytes: sampleWave(121) }]) {
    const v = voiceBridge(options); await v.b.incoming(event)
    assert.deepEqual(v.calls, ['get', 'media', 'send']); assert.equal(v.prompts.length, 0)
    assert.equal(v.requests.length, options.bytes ? 0 : 1)
    assert(!v.sent[0].includes('private')); assert(!v.files.some(f => existsSync(f)))
  }
})

test('cancellation after recognition suppresses both submission and reply', requiresFFmpeg, async () => {
  const v = voiceBridge({ cancel: new AbortController() })
  await assert.rejects(v.b.incoming(event), { name: 'AbortError' })
  assert.deepEqual(v.calls, ['get', 'media']); assert(!v.prompts.length)
})

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'relay-image-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, '原 图(1).png')
  await writeFile(path, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'))
  return { root, path }
}

test('full relay converts a local preview into a native original image between plain text messages', async t => {
  const { root, path } = await fixture(t)
  const sent = [], changes = []
  let id
  const wx = { async run(...args) {
    if (args[1] === 'get') return msg
    sent.push(args); return { state: 'accepted' }
  } }
  const sessionController = {
    async prompt(p) { id = p.requestId; return { accepted: true } },
    async *follow() {
      const before = sent.length
      yield { type: 'snapshot', header: { id: config.sessionId, cwd: root }, records: [] }
      yield start; yield user(id)
      const text = `**生成好了**\n![预览](<${path}>)\n![重复](<${pathToFileURL(path)}>)\n请查收`
      yield row('assistant/message', { turn: 2, message: { content: [{ type: 'text', text }] } })
      assert.equal(sent.length, before); yield end
    }
  }
  const b = bridge({ sessionController }, config, wx, signal, x => changes.push(x))
  await b.incoming(event); await b.follow(); await b.follow()
  assert.equal(sent.length, 3)
  assert.equal(sent[0][3], '--text=生成好了')
  assert.deepEqual(sent[1].slice(0, 7), ['messages','send',peer,'--image',path,'--image-quality','original'])
  assert.equal(sent[2][3], '--text=请查收')
  assert.equal(new Set(sent.map(a => a[a.indexOf('--idempotency-key') + 1])).size, 3)
  assert(changes.some(c => c.lastImage))
})

test('never upload symlinks, out-of-project files, non-images, code samples or ordinary links', async t => {
  const { root, path } = await fixture(t)
  await symlink(path, join(root, 'other.png'))
  await writeFile(join(root, 'fake.jpg'), 'not an image, private test')
  const sent = []
  const wx = { async run(...args) { sent.push(args); return { state: 'accepted' } } }
  const text = '![bad](other.png) ![bad](fake.jpg) ![bad](../secret.png) ![missing](missing.jpg)'
  await sendReply({ wx, peer, root, text, ids: ['x'], sessionId: 't', signal, report() {} })
  assert.equal(sent.length,4)
  assert(sent.every(a => a[3].startsWith('--text=') && !a[3].includes('![') && !a[3].includes('.png')))
  assert(partsOf('```\n![test](demo.png)\n```\n[doc](<file.jpg>)\n![remote](https://example.org/a.png)').every(p => !p.image))
})

test('unknown wx image outcome reports failure, never sends a path or raw markup', async t => {
  const { root, path } = await fixture(t)
  const sent = []
  const wx = { async run(...args) { sent.push(args); return { state: args[3] === '--image' ? 'needs_review' : 'accepted' } } }
  await sendReply({ wx, peer, root, text: `![demo](<${path}>)`, ids: ['x'], sessionId: 't', signal, report() {} })
  assert.equal(sent.length, 2); assert.match(sent[1][3], /^--text=未能确认/)
  assert(!sent[1][3].includes(path))
})
