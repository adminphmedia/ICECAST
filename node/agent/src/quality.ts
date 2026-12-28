import type { SourceQuality } from '../../../api/src/live.ts'

export type Seen = { up: boolean; drops?: number; l?: number; r?: number; peak?: number }
const db = (v: number) => v > 0 ? 20 * Math.log10(v) : -120
/** How good the sound of a source is, 0 to 100, and what is wrong with it. Judged from the last half a minute. */
export class Quality {
  private seen: { l: number; r: number; clip: boolean }[] = []; private bytes: { at: number; n: number }[] = []; private low = 0; private fine = 0; poor = false
  private now: () => number
  constructor(now: () => number = Date.now) { this.now = now }
  update(s: Seen, o: { minScore: number; holdSeconds: number; returnSeconds: number }, wire?: { bytesIn: number; declaredKbps: number | null }, links?: { up: number; all: number }): SourceQuality {
    const at = this.now()
    if (!s.up) { this.seen = []; this.bytes = []; return { score: null, reasons: [], poor: this.poor } }
    this.seen = [...this.seen.slice(-5), { l: db(s.l ?? 0), r: db(s.r ?? 0), clip: (s.peak ?? 0) >= 0.999 }]
    if (wire) { if ((this.bytes.at(-1)?.n ?? 0) > wire.bytesIn) this.bytes = []; this.bytes = [...this.bytes.filter(b => at - b.at < 30_000), { at, n: wire.bytesIn }] }
    const reasons: SourceQuality['reasons'] = [], loud = this.seen.filter(x => Math.max(x.l, x.r) > -60), most = (f: (x: typeof loud[0]) => boolean) => loud.length >= 3 && loud.filter(f).length > loud.length * 0.6
    let score = 100
    const off = (n: number, type: SourceQuality['reasons'][0]['type'], value: number) => { score -= n; reasons.push({ type, points: n, value: Math.round(value * 10) / 10 }) }
    if (s.drops) off(Math.min(60, s.drops * 12), 'drops', s.drops)
    if (most(x => Math.max(x.l, x.r) < -38)) off(45, 'low-level', Math.max(...loud.map(x => Math.max(x.l, x.r))))
    if (most(x => Math.abs(x.l - x.r) > 20 && Math.min(x.l, x.r) < -50)) off(45, 'channel-missing', loud.at(-1)!.l < loud.at(-1)!.r ? 0 : 1)
    if (most(x => x.clip)) off(30, 'clipping', loud.filter(x => x.clip).length / loud.length * 100)
    const a = this.bytes[0], b = this.bytes.at(-1)
    if (a && b && b.at - a.at > 14_000 && wire?.declaredKbps) { const k = (b.n - a.n) * 8 / (b.at - a.at); if (k < wire.declaredKbps * 0.85) off(45, 'bitrate', k) }
    if (links && links.up < links.all) off(10, 'links', links.up)
    score = Math.max(0, score)
    if (score < o.minScore) { this.low ||= at; this.fine = 0 } else { this.fine ||= at; this.low = 0 }
    if (!this.poor && this.low && at - this.low >= o.holdSeconds * 1000) this.poor = true
    if (this.poor && this.fine && at - this.fine >= o.returnSeconds * 1000) this.poor = false
    return { score, reasons, poor: this.poor }
  }
}
