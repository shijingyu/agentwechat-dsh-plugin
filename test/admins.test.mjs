import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, chmod, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { loadConfig, resolveAdmins, saveConfig, validate } from '../src/config.js'
import { router } from '../src/index.js'

const admins = [{ peerId: 'alice', sessionId: 'room-a' }, { peerId: 'bob', sessionId: 'room-b' }]
const config = { accountId: 'demo', server: 'http://127.0.0.1:6174', wxPath: join(tmpdir(), 'demo-cli'),
  tokenFile: join(tmpdir(), 'example.token'), admins }

test('fail closed on missing, ambiguous, unsafe or cross-session bindings', () => {
  assert.equal(validate(config), config)
  for (const invalid of [undefined, [], [null], [{ peerId: '', sessionId: 'x' }], [admins[0], admins[0]],
    [{ peerId: 'group@chatroom', sessionId: 'x' }], [{ peerId: '*', sessionId: 'x' }],
    [admins[0], { ...admins[1], sessionId: 'room-a' }], [admins[0], { ...admins[1], peerId: 'alice' }]]) {
    assert.throws(() => validate({ ...config, admins: invalid }))
  }
  for (const extra of [{ server: 'http://example.com' }, { wxPath: './wx' }, { tokenFile: 'secret' }, { accountId: '' }]) {
    assert.throws(() => validate({ ...config, ...extra }))
  }
})

test('resolve exact aliases or contact IDs across pages, never names, remarks or blocked users', async () => {
  const friend = { relation: 'friend', blocked: false }
  const wx = { async run(...args) {
    assert.deepEqual(args.slice(0, 2), ['contacts', 'list'])
    if (args.includes('--cursor')) return { items: [{ ...friend, id: 'bob', alias: 'second' },
      { ...friend, id: 'duplicate', alias: 'shared' }, { ...friend, id: 'blocked', blocked: true }] }
    return { items: [{ ...friend, id: 'alice', alias: 'first', nickname: 'nick', remark: 'boss' },
      { ...friend, id: 'another', alias: 'shared' }, { ...friend, id: 'stranger', relation: 'unknown' }], nextCursor: 'page2' }
  } }
  assert.deepEqual(await resolveAdmins(wx, ['first', 'bob']), ['alice', 'bob'])
  for (const names of [[], ['alice', 'first'], ['shared'], ['nick'], ['boss'], ['stranger'], ['blocked'], ['first', 'missing']]) {
    await assert.rejects(resolveAdmins(wx, names))
  }
})

test('private atomic setup rejects malformed replacements and insecure permissions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'settings.json')
  await assert.rejects(loadConfig(file))
  await saveConfig(config, file)
  await assert.rejects(saveConfig({ ...config, admins: [] }, file))
  await assert.rejects(saveConfig({ ...config, admins: [{ ...admins[0], peerId: 'bob' }] }, file))
  await assert.rejects(saveConfig({ ...config, accountId: 'another' }, file))
  assert.deepEqual(await loadConfig(file), config)
  if (process.getuid) {
    assert.equal((await stat(file)).mode & 0o077, 0)
    await symlink(file, join(dir, 'link'))
    await assert.rejects(loadConfig(join(dir, 'link')))
    await chmod(file, 0o644)
    await assert.rejects(loadConfig(file))
  }
})

test('one failing administrator cannot stall the event cursor or replay an uncertain prompt', async () => {
  const attempted = [], sent = [], errors = []
  const wx = { async run(cmd, op, peer, value) {
    if (cmd === 'auth') return { id: 'demo', authenticated: true, connection: 'online' }
    if (cmd === 'events') return { nextCursor: 'initial', items: [] }
    if (op === 'get' && value === 'broken') throw Error('failed retrieval')
    if (op === 'get') return { accountId: 'demo', direction: 'incoming', threadId: peer, peerId: peer,
      senderId: peer, type: 1, id: value, body: 'hi' }
    sent.push([peer, value]); return { state: 'accepted' }
  }, async *stream(after) {
    assert.equal(after, 'initial')
    for (const [cursor, threadId, messageId] of [['1', 'alice', 'broken'], ['2', 'alice', 'm'], ['3', 'alice', 'm'], ['4', 'bob', 'n']]) {
      yield { cursor, accountId: 'demo', kind: 'message.committed', data: { threadId, messageId, direction: 'incoming', origin: 'live' } }
    }
  } }
  const sessionController = { async prompt({ sessionId }) {
    attempted.push(sessionId)
    if (sessionId === 'room-a') throw Error('private error')
    return { accepted: true }
  } }
  const r = router({ sessionController }, config, wx, new AbortController().signal, change => {
    if (change.incomingError) errors.push(change)
  })
  await r.listen()
  assert.deepEqual(attempted, ['room-a', 'room-b']); assert.equal(errors.length, 1)
  assert.equal(sent.length, 1); assert.equal(sent[0][0], 'alice'); assert(!sent[0][1].includes('private'))
})

test('two parallel admins have independent questions, selections and final replies', async t => {
  const stop = new AbortController()
  t.after(() => stop.abort())
  const prompts = new Map(), sent = [], reads = []
  const wx = { async run(cmd, op, peer, value) {
    assert.equal(cmd, 'messages')
    if (op === 'get') {
      reads.push(peer)
      return { accountId: 'demo', direction: 'incoming', threadId: peer, peerId: peer, senderId: peer,
        type: 1, id: value, body: value }
    }
    assert.equal(op, 'send'); sent.push([peer, value]); return { state: 'accepted' }
  } }
  const row = (type, data) => ({ type: 'event', event: { type, surfaceOp: 'append', data } })
  const question = id => ({ id: 'q', question: `Choose for ${id}`, options: [{ label: 'A' }, { label: 'B' }] })
  function records(id) {
    const call = { type: 'tool-call', id: 'same-call', name: 'ask_user_question', arguments: JSON.stringify({ questions: [question(id)] }) }
    return [row('turn/start', { turn: 1 }), row('user/message', { source: { kind: 'user', rpcId: prompts.get(id).requestId } }),
      row('assistant/message', { turn: 1, message: { content: [call] } })]
  }
  const sessionController = {
    async prompt(p) { prompts.set(p.sessionId, p); return { accepted: true } },
    async events({ address }) { return { records: records(address.sessionId) } },
    async *follow({ address: { sessionId } }) {
      yield* records(sessionId)
      yield row('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: sessionId }] } })
      yield row('turn/end', { turn: 1, reason: { kind: 'completed' } })
    }
  }
  const r = router({ sessionController }, config, wx, stop.signal, () => {})
  const dm = (peer, body) => r.incoming({ accountId: 'demo', kind: 'message.committed', data: {
    threadId: peer, direction: 'incoming', origin: 'live', messageId: body } })
  await dm('outsider', 'hello'); await dm('group@chatroom', 'hello'); assert.equal(reads.length, 0)
  await Promise.all([dm('alice', 'hello'), dm('bob', 'hello')])
  assert.equal(prompts.size, 2); assert.notEqual(prompts.get('room-a').requestId, prompts.get('room-b').requestId)
  const asks = admins.map(({ sessionId: id }) => r.ask({ agent: { id }, questions: [question(id)] }, () => 'desktop'))
  await tick()
  assert.equal(sent.length, 2)
  assert(sent.some(([id, msg]) => id === 'alice' && msg.includes('room-a')))
  assert(sent.some(([id, msg]) => id === 'bob' && msg.includes('room-b')))
  await dm('bob', '2'); await dm('alice', '1')
  assert.deepEqual((await Promise.all(asks)).map(a => a.answers[0].selected), [['A'], ['B']])
  assert.equal(reads.length, 4)
  await Promise.all(r.followers.map(f => f()))
  assert.deepEqual(sent.slice(2).sort(), [['alice', '--text=room-a'], ['bob', '--text=room-b']])
  assert.equal(await r.ask({ agent: { id: 'different' } }, () => 'desktop'), 'desktop')
})
