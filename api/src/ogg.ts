/** Browsers record Opus in a WebM file. Studio software and Icecast sources use Ogg, so the packets move from one box to the other unchanged. */
const ID = { ebml: 0x1a45dfa3, segment: 0x18538067, tracks: 0x1654ae6b, entry: 0xae, priv: 0x63a2, codec: 0x86, cluster: 0x1f43b675, simple: 0xa3, group: 0xa0, block: 0xa1 }
const OPEN = new Set([ID.segment, ID.tracks, ID.entry, ID.cluster, ID.group])
const CRC = Uint32Array.from({ length: 256 }, (_, i) => { let r = i << 24; for (let k = 0; k < 8; k++) r = r & 0x80000000 ? r << 1 ^ 0x04c11db7 : r << 1; return r >>> 0 })

function vint(b: Buffer, p: number, keep: boolean): { size: number; value: number } | null {
  if (p >= b.length) return null
  const n = Math.clz32(b[p]!) - 23
  if (n > 8) throw new Error('This is not a WebM recording')
  if (p + n > b.length) return null
  let v = keep ? b[p]! : b[p]! & (0xff >> n), ones = !keep && v === 0xff >> n
  for (let i = 1; i < n; i++) { v = v * 256 + b[p + i]!; ones &&= b[p + i] === 0xff }
  return { size: n, value: ones ? -1 : v }
}
/** Samples at 48 kHz in one Opus packet. */
export function samples(p: Buffer): number {
  const c = p[0]! >> 3, one = c < 12 ? [480, 960, 1920, 2880][c & 3]! : c < 16 ? [480, 960][c & 1]! : [120, 240, 480, 960][c & 3]!, k = p[0]! & 3
  return one * (k === 0 ? 1 : k < 3 ? 2 : (p[1] ?? 1) & 63)
}

export class WebmToOgg {
  private rest: Buffer = Buffer.alloc(0); private serial = Math.floor(Math.random() * 2 ** 32); private page = 0; private granule = 0; private queue: Buffer[] = []; private head = false; private skip = 0; private known = false
  seconds = 0
  /** Returns finished pages; may be empty. */
  push(d: Buffer): Buffer {
    const out: Buffer[] = []
    this.rest = this.rest.length ? Buffer.concat([this.rest, d]) : d
    for (;;) {
      if (this.skip) { const n = Math.min(this.skip, this.rest.length); this.rest = this.rest.subarray(n); this.skip -= n; if (this.skip) break }
      const id = vint(this.rest, 0, true)
      if (!id) break
      if (!this.known) { if (id.value !== ID.ebml) throw new Error('This is not a WebM recording'); this.known = true }
      const len = vint(this.rest, id.size, false)
      if (!len) break
      const at = id.size + len.size
      if (OPEN.has(id.value)) { this.rest = this.rest.subarray(at); continue }
      if (len.value < 0 || len.value > 1e8) throw new Error('This is not a WebM recording')
      if (![ID.priv, ID.codec, ID.simple, ID.block].includes(id.value)) { this.rest = this.rest.subarray(at); this.skip = len.value; continue }
      if (this.rest.length < at + len.value) break
      const body = this.rest.subarray(at, at + len.value)
      this.rest = this.rest.subarray(at + len.value)
      if (id.value === ID.codec) { if (body.toString('latin1').replace(/\0+$/, '') !== 'A_OPUS') throw new Error('Only the Opus format is supported') }
      else if (id.value === ID.priv) {
        const tags = Buffer.from('OpusTags\x0b\0\0\0ORCA STREAM\0\0\0\0', 'latin1')
        out.push(this.write([body], 0, 2), this.write([tags], 0, 0)); this.head = true
      } else {
        if (!this.head) throw new Error('Only the Opus format is supported')
        const t = vint(body, 0, false)!, packet = Buffer.from(body.subarray(t.size + 3))
        if (body[t.size + 2]! & 6) throw new Error('This kind of WebM is not supported')
        if (!packet.length) continue
        this.queue.push(packet); this.granule += samples(packet); this.seconds = this.granule / 48_000
        if (this.queue.length >= 5) out.push(this.flush())
      }
    }
    return Buffer.concat(out)
  }
  private flush(): Buffer { const p = this.write(this.queue, this.granule, 0); this.queue = []; return p }
  end(): Buffer { return this.write(this.queue.splice(0), this.granule, 4) }
  private write(packets: Buffer[], granule: number, flags: number): Buffer {
    const lace: number[] = []
    for (const p of packets) { let n = p.length; while (n >= 255) { lace.push(255); n -= 255 } lace.push(n) }
    const h = Buffer.alloc(27 + lace.length)
    h.write('OggS', 0, 'latin1'); h[5] = flags; h.writeBigUInt64LE(BigInt(granule), 6); h.writeUInt32LE(this.serial >>> 0, 14); h.writeUInt32LE(this.page++, 18); h[26] = lace.length; h.set(lace, 27)
    const all = Buffer.concat([h, ...packets])
    let c = 0
    for (const x of all) c = (c << 8 ^ CRC[(c >>> 24 ^ x) & 255]!) >>> 0
    all.writeUInt32LE(c, 22)
    return all
  }
}
