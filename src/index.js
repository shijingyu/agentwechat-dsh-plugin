import { watchFile, unwatchFile } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { bridge, listener } from './bridge.js'
import { client } from './client.js'
import { configPath, loadConfig, validate } from './config.js'

export { bridge }
export const inject = ['sessionController', 'fileUploads']

// One account stream, but no shared question slot, prompt queue or reply map.
export function router(ctx, config, wx, signal, report) {
  validate(config)
  const peers = new Map(), sessions = new Map()
  for (const { peerId, sessionId } of config.admins) {
    const relay = bridge(ctx, { accountId: config.accountId, peerId, sessionId }, wx, signal, report)
    peers.set(peerId, relay)
    sessions.set(sessionId, relay)
  }
  const incoming = event => peers.get(event?.data?.threadId)?.incoming(event)
  function ask(request, next) {
    const relay = sessions.get(request.agent?.id)
    return relay ? relay.ask(request, next) : next()
  }
  return { incoming, ask, listen: listener(wx, config.accountId, incoming, report),
    followers: [...sessions.values()].map(relay => relay.follow) }
}

async function supervise(run, signal, label) {
  let retry = 1000
  while (!signal.aborted) {
    const started = Date.now()
    try { await run() } catch { /* Do not log CLI arguments or private message bodies. */ }
    if (signal.aborted) break
    if (Date.now() - started > 60000) retry = 1000
    if (retry === 1000) console.warn(`[AgentWechat] ${label} disconnected; retrying.`)
    await delay(retry, undefined, { signal }).catch(() => {})
    retry = Math.min(30000, retry * 2)
  }
}

export function apply(ctx) {
  let active
  ctx.on('user-questions/request', (request, next) => active ? active.ask(request, next) : next(), { prepend: true })
  ctx.effect(() => {
    let disposed = false, current, tasks = [], revision = 0
    let pending = Promise.resolve()
    function stop() {
      active = undefined
      current?.abort()
    }
    async function drain() {
      const deadline = new AbortController()
      try {
        await Promise.race([Promise.allSettled(tasks), delay(3000, undefined, { signal: deadline.signal })])
      } finally { deadline.abort(); tasks = [] }
    }
    function refresh() {
      const observed = ++revision
      stop()
      pending = pending.then(async () => {
        await drain()
        if (disposed || observed !== revision) return
        const config = await loadConfig()
        if (disposed || observed !== revision) return
        current = new AbortController()
        const { signal } = current
        const wx = client(config, signal)
        active = router(ctx, config, wx, signal, status => {
          if (status.wechat === 'watching') console.info('[AgentWechat] Listening for verified direct messages.')
          if (status.incomingError) console.warn('[AgentWechat] Could not process a message; check the connection and session.')
          if (status.lastImageError) console.warn('[AgentWechat] Image delivery not confirmed.')
        })
        tasks = active.followers.map(run => supervise(run, signal, 'DSH session'))
        tasks.push(supervise(active.listen, signal, 'WeChat'))
      }).catch(() => {
        stop()
        console.warn('[AgentWechat] Relay inactive. Run npm run setup in the plugin directory; verify config permissions.')
      })
    }
    watchFile(configPath, { persistent: false, interval: 1500 }, refresh)
    refresh()
    return async () => {
      disposed = true
      unwatchFile(configPath, refresh)
      stop()
      await pending
      await drain()
    }
  })
}
