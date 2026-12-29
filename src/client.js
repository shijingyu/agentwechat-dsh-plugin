import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

const execute = promisify(execFile)

export function client({ wxPath, server, tokenFile, accountId, ffmpeg }, signal) {
  const base = ['--server', server, '--token-file', tokenFile, '--account', accountId, '--json']
  async function run(...args) {
    const { stdout } = await execute(wxPath, [...base, ...args], { signal, timeout: 45000, maxBuffer: 8 << 20 })
    return stdout.trim() ? JSON.parse(stdout) : null
  }

  async function* stream(after) {
    signal.throwIfAborted()
    const child = spawn(wxPath, [...base, 'events', 'watch', '--after', after], { stdio: ['ignore', 'pipe', 'ignore'] })
    const closed = new Promise(resolve => child.once('close', resolve))
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    // End the iterator even when wx is idle. Never wait indefinitely on a
    // child that ignores SIGTERM during a Host reload.
    const stop = () => {
      lines.close()
      child.stdout.destroy()
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }
    child.on('error', () => lines.close())
    signal.addEventListener('abort', stop, { once: true })
    try {
      for await (const line of lines) {
        signal.throwIfAborted()
        if (line.trim()) yield JSON.parse(line)
      }
    } finally {
      signal.removeEventListener('abort', stop)
      stop()
      const force = setTimeout(() => child.kill('SIGKILL'), 1500)
      try { await closed } finally { clearTimeout(force) }
    }
  }
  return { run, stream, ffmpeg }
}
