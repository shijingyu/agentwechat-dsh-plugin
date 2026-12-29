import { join } from 'node:path'

// wx 4.18: `best` can return a cached thumbnail while the full image is
// downloading. Ask for an explicit variant and verify what was actually saved.
function missingVariant(error) {
  try { return JSON.parse(error.stderr)?.error?.code === 'media_variant_unavailable' }
  catch { return false }
}

export async function downloadImage(wx, msg, dir, signal) {
  for (const quality of ['original', 'standard']) {
    signal.throwIfAborted()
    // An unsuccessful attempt can leave a file; wx never overwrites output.
    const path = join(dir, quality)
    let receipt
    try {
      receipt = await wx.run('messages', 'media', msg.threadId, msg.id,
        '--quality', quality, '--output', path, '--wait', '30')
    } catch (error) {
      signal.throwIfAborted()
      if (quality === 'original' && missingVariant(error)) continue
      throw error
    }
    signal.throwIfAborted()
    if (receipt?.kind !== 'image' || receipt.state !== 'available' ||
        receipt.accountId !== msg.accountId || receipt.messageId !== msg.id) throw Error('unverified image')
    if (quality === 'original' && receipt.actualVariant === 'thumbnail') continue
    if (!['original', 'standard'].includes(receipt.actualVariant)) throw Error('unverified image quality')
    return path
  }
  throw Error('no usable image')
}
