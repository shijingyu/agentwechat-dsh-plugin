import { execFile } from 'node:child_process'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const maxSeconds = 120

// AgentWechat's normal variant is playable audio. Do not request the raw SILK
// stream or use its transcript, including a transcript cached by WeChat.
async function recording(wx, msg, signal) {
  const dir = await mkdtemp(join(tmpdir(), 'agentwechat-voice-'))
  try {
    const input = join(dir, 'voice')
    const output = join(dir, 'input.wav')
    await wx.run('messages', 'media', msg.threadId, msg.id, '--quality', 'normal', '--output', input, '--wait', '30')
    signal.throwIfAborted()
    const info = await lstat(input)
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > 32 * 1024 * 1024) throw Error('invalid-size')
    // A seekable, bit-exact WAV has the 44-byte PCM header expected by DSH.
    // Decode one extra second to detect long messages instead of executing a fragment.
    await execute(wx.ffmpeg || 'ffmpeg', [
      '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file',
      '-format_whitelist', 'wav,mp3,ogg,amr,amrnb,amrwb,flac,aac,mov,matroska,webm,caf',
      '-i', input, '-map', '0:a:0', '-t', String(maxSeconds + 1), '-map_metadata', '-1',
      '-bitexact', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', output,
    ], { signal, timeout: 15000, maxBuffer: 65536, windowsHide: true, cwd: dir }).catch(err => {
      if (err.code === 'ENOENT') throw new VoiceError('missing-ffmpeg')
      throw err
    })
    const audio = await readFile(output, { signal })
    if (audio.length > 44 + maxSeconds * 32000) throw new VoiceError('too-long')
    if (audio.length < 46 || audio.length % 2 !== 0 || audio.toString('ascii', 0, 4) !== 'RIFF' ||
        audio.readUInt32LE(4) !== audio.length - 8 || audio.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
        audio.readUInt32LE(16) !== 16 || audio.readUInt16LE(20) !== 1 || audio.readUInt16LE(22) !== 1 ||
        audio.readUInt32LE(24) !== 16000 || audio.readUInt32LE(28) !== 32000 ||
        audio.readUInt16LE(32) !== 2 || audio.readUInt16LE(34) !== 16 ||
        audio.toString('ascii', 36, 40) !== 'data' || audio.readUInt32LE(40) !== audio.length - 44) {
      throw Error('invalid-wav')
    }
    return audio
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

const notices = new Map([
  ['missing-ffmpeg', '未找到 FFmpeg。请在电脑上安装或指定可执行文件路径，或改发文字。'],
  ['disabled', '请先在 DSH 的插件中启用“语音输入”，然后重发语音。'],
  ['unprepared', 'DSH 语音模型尚未就绪，请在电脑上完成语音输入设置后重发。'],
  ['sign-in-required', '请先在 DSH 登录 DeepSeek 或配置语音输入，再重发语音。'],
  ['api-key-invalid', 'DSH 语音服务鉴权失败，请检查语音输入设置。'],
  ['quota-exceeded', 'DSH 语音识别额度不足，请检查余额或改发文字。'],
  ['too-long', '语音超过 120 秒，未执行。请分段发送。'],
  ['invalid-audio', '未能读取完整语音，请重新录制或改发文字。'],
  ['empty', 'DSH 没有识别出文字，请再说一次或改发文字。'],
  ['timeout', 'DSH 语音识别超时，未执行。请稍后重发。'],
  ['failed', 'DSH 语音识别未完成，未执行。请稍后重发或改发文字。'],
])

export class VoiceError extends Error {
  constructor(code) {
    super(notices.get(code) ?? notices.get('failed'))
    this.code = notices.has(code) ? code : 'failed'
  }
}

export async function voiceInput(ctx, wx, msg, signal) {
  signal.throwIfAborted()
  const speech = ctx.get('speechToText')
  if (!speech) throw new VoiceError('disabled')
  const { providers, selection } = speech.snapshot()
  const state = providers.find(p => p.id === selection.providerId)?.preparation
  if (state?.phase === 'unavailable') throw new VoiceError(state.reason)
  if (!['ready', 'standby', 'waking'].includes(state?.phase)) throw new VoiceError('unprepared')
  let audio
  try { audio = await recording(wx, msg, signal) }
  catch (err) {
    signal.throwIfAborted()
    throw err instanceof VoiceError ? err : new VoiceError('invalid-audio')
  }
  signal.throwIfAborted()
  // Let DSH select and run its configured provider. Never fall back to a
  // different provider or silently switch local audio to a cloud service.
  const timeout = AbortSignal.timeout(60000)
  const request = AbortSignal.any([signal, timeout])
  try {
    const spec = speech.resolve({ audio, providerId: selection.providerId, language: selection.language })
    const result = await speech.transcribe(spec, request)
    request.throwIfAborted()
    if (typeof result?.text !== 'string' || !result.text.trim()) throw new VoiceError('empty')
    return [{ type: 'text', text: result.text.trim() }]
  } catch (err) {
    signal.throwIfAborted()
    throw new VoiceError(timeout.aborted ? 'timeout' : err?.code)
  }
}
