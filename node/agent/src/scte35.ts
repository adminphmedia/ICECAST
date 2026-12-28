/** Reads marks of advertising breaks as television and radio networks use them (ANSI/SCTE 35). Only the parts that say where a break starts and ends. */
const CRC = Uint32Array.from({ length: 256 }, (_, n) => { let c = n << 24; for (let i = 0; i < 8; i++) c = c & 0x80000000 ? c << 1 ^ 0x04c11db7 : c << 1; return c >>> 0 })
export function crc32(b: Uint8Array): number { let c = 0xffffffff; for (const x of b) c = (c << 8 ^ CRC[(c >>> 24 ^ x) & 255]!) >>> 0; return c }

export type Mark = { eventId: number; out: boolean; seconds: number | null; cancelled: boolean }
/** Provider and distributor advertisements and breaks: the even number begins, the following one ends. */
const STARTS = new Set([0x22, 0x30, 0x32, 0x34, 0x36, 0x38, 0x3a, 0x44, 0x46])
export function readSplice(b: Uint8Array): Mark | null {
  if (b.length < 15 || b[0] !== 0xfc) return null
  const len = ((b[1]! & 15) << 8 | b[2]!) + 3
  if (len > b.length || b[4]! & 0x80 || crc32(b.subarray(0, len)) !== 0) return null   // encrypted or damaged
  const v = new DataView(b.buffer, b.byteOffset, len), time33 = (p: number) => ((b[p]! & 1) * 2 ** 32 + v.getUint32(p + 1)) / 90000
  const cmdLen = (b[11]! & 15) << 8 | b[12]!, type = b[13]!
  let p = 14
  if (type === 5) {
    const eventId = v.getUint32(p); p += 4
    if (b[p++]! & 0x80) return { eventId, out: false, seconds: null, cancelled: true }
    const flags = b[p++]!, out = !!(flags & 0x80), whole = !!(flags & 0x40), timed = !!(flags & 0x20), now = !!(flags & 0x10)
    if (whole && !now) p += b[p]! & 0x80 ? 5 : 1
    if (!whole) { const n = b[p++]!; for (let i = 0; i < n; i++) { p++; if (!now) p += b[p]! & 0x80 ? 5 : 1 } }
    return { eventId, out, seconds: timed ? time33(p) : null, cancelled: false }
  }
  if (type !== 6) return null
  p = cmdLen === 0xfff ? 14 + (b[14]! & 0x80 ? 5 : 1) : 14 + cmdLen
  const end = p + 2 + v.getUint16(p); p += 2
  while (p + 2 <= end) {
    const tag = b[p]!, n = b[p + 1]!, next = p + 2 + n
    if (tag === 2 && n >= 11 && v.getUint32(p + 2) === 0x43554549) {
      let k = p + 6; const eventId = v.getUint32(k); k += 4
      if (b[k++]! & 0x80) return { eventId, out: false, seconds: null, cancelled: true }
      const f = b[k++]!, parts = !(f & 0x80), timed = !!(f & 0x40); if (parts) k += 1 + b[k]! * 6
      let seconds: number | null = null; if (timed) { seconds = (b[k]! * 2 ** 32 + v.getUint32(k + 1)) / 90000; k += 5 }
      k++; k += 1 + b[k]!
      const kind = b[k]!
      if (STARTS.has(kind)) return { eventId, out: true, seconds, cancelled: false }
      if (STARTS.has(kind - 1)) return { eventId, out: false, seconds: null, cancelled: false }
    }
    p = next
  }
  return null
}
/** Marks written in an HLS list, in any of the common ways. The id tells repeated marks apart. */
export function readHlsMarks(text: string): (Mark & { id: string })[] {
  const out: (Mark & { id: string })[] = [], bin = (s: string) => /^0x/i.test(s) ? Buffer.from(s.slice(2), 'hex') : Buffer.from(s, 'base64')
  let seq = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)?.[1] ?? 0), oat: Mark | null = null
  for (const l of text.split(/\r?\n/)) {
    if (l && !l.startsWith('#')) { seq++; oat = null; continue }
    let m: RegExpExecArray | null
    if (m = /^#EXT-OATCLS-SCTE35:\s*(\S+)/.exec(l)) oat = readSplice(bin(m[1]!))
    else if (m = /^#EXT-X-CUE-OUT(?!-CONT)(?::(?:DURATION=)?"?([\d.]+))?/.exec(l)) out.push({ id: `out${seq}`, eventId: oat?.eventId ?? seq, out: true, seconds: m[1] ? Number(m[1]) : oat?.seconds ?? null, cancelled: false })
    else if (/^#EXT-X-CUE-IN/.test(l)) out.push({ id: `in${seq}`, eventId: seq, out: false, seconds: null, cancelled: false })
    else if (l.startsWith('#EXT-X-DATERANGE:') || l.startsWith('#EXT-X-SCTE35:')) {
      const a = (k: string) => new RegExp(`[:,]${k}=(?:"([^"]*)"|([^,]*))`).exec(l)?.slice(1).find(x => x !== undefined), o = a('SCTE35-OUT') ?? a('CUE'), i = a('SCTE35-IN'), id = a('ID') ?? String(seq)
      const s = o ?? i; if (!s) continue
      const x = readSplice(bin(s)), planned = Number(a('PLANNED-DURATION') ?? a('DURATION') ?? NaN)
      out.push({ id: `${id}${i ? 'in' : 'out'}`, eventId: x?.eventId ?? seq, out: x ? x.out : !i, seconds: x?.seconds ?? (Number.isFinite(planned) ? planned : null), cancelled: x?.cancelled ?? false })
    }
  }
  return out
}
