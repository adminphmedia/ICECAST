/** Writes marks of advertising breaks (ANSI/SCTE 35). The node reads them, see node/agent/src/scte35.ts. */
const CRC = Uint32Array.from({ length: 256 }, (_, n) => { let c = n << 24; for (let i = 0; i < 8; i++) c = c & 0x80000000 ? c << 1 ^ 0x04c11db7 : c << 1; return c >>> 0 })
function crc32(b: Uint8Array): number { let c = 0xffffffff; for (const x of b) c = (c << 8 ^ CRC[(c >>> 24 ^ x) & 255]!) >>> 0; return c }

/** A splice_insert section. Out = a break begins; in = the programme returns. */
export function spliceInsert(m: { eventId: number; out: boolean; seconds: number | null }): Buffer {
  const cmd: number[] = [], u32 = (v: number) => [v >>> 24 & 255, v >>> 16 & 255, v >>> 8 & 255, v & 255], timed = m.out && m.seconds !== null
  // The mark is sent at the moment it is valid, so it is an immediate one.
  cmd.push(...u32(m.eventId), 0x7f, (m.out ? 0x80 : 0) | 0x40 | (timed ? 0x20 : 0) | 0x10 | 0x0f)
  if (timed) { const t = Math.round(m.seconds! * 90000), hi = Math.floor(t / 2 ** 32) & 1; cmd.push(0x80 | 0x7e | hi, ...u32(t % 2 ** 32)) }
  cmd.push(0, 1, 0, 0)
  const body = [0, 0, 0, 0, 0, 0, 0, 0xff, 0xf0 | cmd.length >> 8, cmd.length & 255, 5, ...cmd, 0, 0], len = body.length + 4, head = Buffer.from([0xfc, 0x30 | len >> 8, len & 255, ...body])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(head)); return Buffer.concat([head, crc])
}
