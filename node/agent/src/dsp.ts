/**
 * Audio measurements over interleaved stereo float samples at 48 kHz.
 * Loudness follows ITU-R BS.1770 / EBU R 128: K weighting, 400 ms and 3 s windows, gated integrated value, loudness range.
 */
export const RATE = 48000
const HOP = 4800   // 100 ms
const db = (power: number) => power > 1e-12 ? 10 * Math.log10(power) : -120
const loud = (power: number) => power > 1e-12 ? -0.691 + 10 * Math.log10(power) : -120
const round = (v: number, d = 1) => Math.round(v * 10 ** d) / 10 ** d

export type Hop = { rmsL: number; rmsR: number; peakL: number; peakR: number; lufsM: number }
export type Second = {
  lufsM: number; lufsS: number; rmsL: number; rmsR: number; peakL: number; peakR: number; truePeak: number; correlation: number
  /** Share of samples at full scale, in percent. */
  clipped: number
  /** 50 or 100 Hz tone standing out of its neighbourhood, in dB. */
  hum: number
  /** Length in seconds of a passage that keeps repeating, 0 when there is none. */
  repeats: number
}

// Four times oversampling, 48 taps: enough to find peaks between samples within a few tenths of a dB.
const PHASES = 4, TAPS = 12
const TP = Array.from({ length: PHASES }, (_, p) => Float64Array.from({ length: TAPS }, (_, k) => {
  const x = k - TAPS / 2 + 1 - p / PHASES, w = 0.5 + 0.5 * Math.cos(Math.PI * x / (TAPS / 2))
  return Math.abs(x) < 1e-9 ? 1 : Math.abs(x) >= TAPS / 2 ? 0 : Math.sin(Math.PI * x) / (Math.PI * x) * w
}))

export const BANDS = 48
/** Middle frequencies of the spectrum shown in the interface, 25 Hz to 20 kHz. */
export const FREQUENCIES = Array.from({ length: BANDS }, (_, i) => Math.round(25 * (20000 / 25) ** (i / (BANDS - 1))))
const N = 16384, WINDOW = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N))
const COS = Float64Array.from({ length: N / 2 }, (_, i) => Math.cos(2 * Math.PI * i / N)), SIN = Float64Array.from({ length: N / 2 }, (_, i) => -Math.sin(2 * Math.PI * i / N))
const REV = Uint32Array.from({ length: N }, (_, i) => { let r = 0; for (let b = 1, x = i; b < N; b <<= 1, x >>= 1) r = (r << 1) | (x & 1); return r })

function powerSpectrum(x: Float64Array): Float64Array {
  const re = new Float64Array(N), im = new Float64Array(N)
  for (let i = 0; i < N; i++) re[REV[i]!] = x[i]! * WINDOW[i]!
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1, step = N / size
    for (let s = 0; s < N; s += size) for (let j = 0, k = 0; j < half; j++, k += step) {
      const a = s + j, b = a + half, tr = re[b]! * COS[k]! - im[b]! * SIN[k]!, ti = re[b]! * SIN[k]! + im[b]! * COS[k]!
      re[b] = re[a]! - tr; im[b] = im[a]! - ti; re[a]! += tr; im[a]! += ti
    }
  }
  // A full-scale sine gives 0 dB.
  return Float64Array.from({ length: N / 2 }, (_, i) => (re[i]! ** 2 + im[i]! ** 2) * (4 / N) ** 2)
}

export class Meter {
  onHop: (h: Hop) => void = () => {}
  onSecond: (s: Second) => void = () => {}
  spectrum: number[] = []
  private f = new Float64Array(8)   // filter memory: two stages for each channel
  private pos = 0; private hops = 0
  private sum = { k: 0, l: 0, r: 0, lr: 0 }; private pk = [0, 0]
  private sec = { l: 0, r: 0, lr: 0, pl: 0, pr: 0, tp: 0, clip: 0 }
  private power: number[] = []                    // K-weighted power of the last 3 s, one value per 100 ms
  private hist = [new Float64Array(TAPS), new Float64Array(TAPS)]
  private mono = new Float64Array(N); private monoPos = 0
  private prints: Float64Array[] = []
  // Integrated values are kept as histograms (0.1 LU), so they cost the same after a day as after a minute.
  private blocks = new Float64Array(1000); private counts = new Uint32Array(1000); private shorts = new Uint32Array(1000)

  push(x: Float32Array): void {
    const f = this.f, s = this.sum, sec = this.sec
    for (let i = 0; i + 1 < x.length; i += 2) {
      const l = Number.isFinite(x[i]) ? x[i]! : 0, r = Number.isFinite(x[i + 1]) ? x[i + 1]! : 0, al = Math.abs(l), ar = Math.abs(r)
      if (al > this.pk[0]!) this.pk[0] = al
      if (ar > this.pk[1]!) this.pk[1] = ar
      if (al >= 0.9999 || ar >= 0.9999) sec.clip++
      s.l += l * l; s.r += r * r; s.lr += l * r
      for (let c = 0; c < 2; c++) {
        const o = c * 4, v = c ? r : l
        // High shelf, then high pass (coefficients of BS.1770 for 48 kHz).
        const y = 1.53512485958697 * v + f[o]!
        f[o] = -2.69169618940638 * v + 1.69065929318241 * y + f[o + 1]!
        f[o + 1] = 1.19839281085285 * v - 0.73248077421585 * y
        const z = y + f[o + 2]!
        f[o + 2] = -2 * y + 1.99004745483398 * z + f[o + 3]!
        f[o + 3] = y - 0.99007225036621 * z
        s.k += z * z
      }
      this.mono[this.monoPos] = (l + r) / 2
      this.monoPos = (this.monoPos + 1) % N
      if (++this.pos === HOP) this.hop()
    }
    this.truePeaks(x)
  }

  private truePeaks(x: Float32Array): void {
    // Only loud passages can exceed what the plain peak shows by anything that matters.
    let top = 0
    for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]!); if (a > top) top = a }
    for (let c = 0; c < 2; c++) {
      const n = x.length >> 1, line = new Float64Array(TAPS + n)
      line.set(this.hist[c]!)
      for (let i = 0; i < n; i++) line[TAPS + i] = x[i * 2 + c]!
      if (top > 0.35) for (let i = 0; i < n; i++) {
        if (Math.abs(line[i + TAPS / 2]!) < top * 0.6) continue
        for (let p = 1; p < PHASES; p++) {
          const h = TP[p]!
          let v = 0
          for (let k = 0; k < TAPS; k++) v += h[k]! * line[i + k]!
          v = Math.abs(v)
          if (v > this.sec.tp) this.sec.tp = v
        }
      }
      if (top > this.sec.tp) this.sec.tp = top
      this.hist[c] = line.slice(n)
    }
  }

  private hop(): void {
    const s = this.sum, sec = this.sec
    this.power.push(s.k / HOP)
    if (this.power.length > 30) this.power.shift()
    const m = this.power.slice(-4), pm = m.reduce((a, b) => a + b, 0) / m.length, lufsM = loud(pm)
    if (m.length === 4 && lufsM > -70) { const i = Math.min(999, Math.floor((lufsM + 70) * 10)); this.blocks[i]! += pm; this.counts[i]!++ }
    this.onHop({ rmsL: round(db(s.l / HOP)), rmsR: round(db(s.r / HOP)), peakL: round(db(this.pk[0]! ** 2)), peakR: round(db(this.pk[1]! ** 2)), lufsM: round(lufsM) })
    sec.l += s.l; sec.r += s.r; sec.lr += s.lr; sec.pl = Math.max(sec.pl, this.pk[0]!); sec.pr = Math.max(sec.pr, this.pk[1]!)
    // push() holds these objects while it runs: empty them, do not replace them.
    s.k = s.l = s.r = s.lr = 0; this.pk[0] = this.pk[1] = 0; this.pos = 0
    const ps = this.power.reduce((a, b) => a + b, 0) / this.power.length, lufsS = loud(ps)
    if (this.power.length === 30 && lufsS > -70) this.shorts[Math.min(999, Math.floor((lufsS + 70) * 10))]!++
    if (++this.hops % 10) return
    const quiet = sec.l + sec.r < 1e-6 * RATE, hum = this.analyse(quiet)
    this.onSecond({
      lufsM: round(lufsM), lufsS: round(lufsS), rmsL: round(db(sec.l / RATE)), rmsR: round(db(sec.r / RATE)), peakL: round(db(sec.pl ** 2)), peakR: round(db(sec.pr ** 2)), truePeak: round(db(sec.tp ** 2)),
      correlation: quiet ? 0 : round(sec.lr / Math.sqrt(sec.l * sec.r + 1e-20), 2), clipped: round(sec.clip / RATE * 100, 3), hum, repeats: this.repeats(),
    })
    sec.l = sec.r = sec.lr = sec.pl = sec.pr = sec.tp = sec.clip = 0
  }

  private analyse(quiet: boolean): number {
    const x = new Float64Array(N)
    for (let i = 0; i < N; i++) x[i] = this.mono[(this.monoPos + i) % N]!
    const p = powerSpectrum(x), hz = RATE / N, bands = new Float64Array(BANDS), k = (20000 / 25) ** (0.5 / (BANDS - 1))
    for (let b = 0; b < BANDS; b++) {
      const lo = Math.max(1, Math.round(FREQUENCIES[b]! / k / hz)), hi = Math.max(lo, Math.round(FREQUENCIES[b]! * k / hz))
      for (let i = lo; i <= hi && i < p.length; i++) bands[b]! += p[i]!
    }
    this.spectrum = Array.from(bands, v => round(db(v)))
    // Fingerprint of this second for the search of repeated passages.
    const print = new Float64Array(BANDS)
    if (!quiet) { let mean = 0; for (let b = 0; b < BANDS; b++) { print[b] = Math.max(-90, db(bands[b]!)); mean += print[b]! / BANDS } let n = 0; for (let b = 0; b < BANDS; b++) { print[b]! -= mean; n += print[b]! ** 2 } n = Math.sqrt(n) || 1; for (let b = 0; b < BANDS; b++) print[b]! /= n }
    this.prints.push(print)
    if (this.prints.length > 200) this.prints.shift()
    if (quiet) return 0
    const tone = (f: number) => {
      const c = Math.round(f / hz), peak = Math.max(p[c - 1]!, p[c]!, p[c + 1]!)
      let around = 0, n = 0
      for (let d = 4; d <= 8; d++) { around += p[c - d]! + p[c + d]!; n += 2 }
      return db(peak) < -65 ? 0 : db(peak) - db(around / n)
    }
    return Math.max(0, round(Math.max(tone(50), tone(100))))
  }

  /** A stuck player repeats the same few seconds. Three equal passages in a row, together at least 20 s, count. */
  private repeats(): number {
    const p = this.prints, end = p.length
    for (let lag = 2; lag <= 60; lag++) {
      const need = Math.max(20, lag * 2)
      if (end < need + lag) break
      let same = true, change = 0
      for (let i = 0; i < need && same; i++) {
        const a = p[end - 1 - i]!, b = p[end - 1 - i - lag]!, c = p[end - 2 - i]!
        let v = 0, w = 0
        for (let k = 0; k < BANDS; k++) { v += a[k]! * b[k]!; w += a[k]! * (c ? c[k]! : 0) }
        same = v > 0.997
        change += 1 - w
      }
      // A steady tone also equals itself; that is no loop.
      if (same && change / need > 0.004) return lag
    }
    return 0
  }

  /** Integrated loudness and loudness range since the last reset. */
  summary(): { lufsI: number | null; lra: number | null } {
    const gated = (from: number) => { let p = 0, n = 0; for (let i = Math.max(0, from); i < 1000; i++) { p += this.blocks[i]!; n += this.counts[i]! } return n ? loud(p / n) : null }
    const first = gated(0)
    if (first === null) return { lufsI: null, lra: null }
    const lufsI = gated(Math.floor((first - 10 + 70) * 10))
    let p = 0, n = 0
    for (let i = 0; i < 1000; i++) { n += this.shorts[i]!; p += this.shorts[i]! * 10 ** ((i / 10 - 70) / 10) }
    if (!n) return { lufsI: lufsI === null ? null : round(lufsI), lra: null }
    const gate = Math.max(0, Math.floor((10 * Math.log10(p / n) - 20 + 70) * 10))
    let total = 0
    for (let i = gate; i < 1000; i++) total += this.shorts[i]!
    const at = (q: number) => { let c = 0; for (let i = gate; i < 1000; i++) { c += this.shorts[i]!; if (c >= q * total) return i / 10 - 70 } return 0 }
    return { lufsI: lufsI === null ? null : round(lufsI), lra: round(at(0.95) - at(0.1)) }
  }
  reset(): void { this.blocks.fill(0); this.counts.fill(0); this.shorts.fill(0) }
}

/**
 * Tells speech from music. Speech has short pauses between syllables and its noisiness jumps between vowels and hissing consonants;
 * music keeps its level and its colour. One value a second, 0 = music, 1 = speech, smoothed over about four seconds.
 */
export class Talk {
  value: number | null = null; detail = { pauses: 0, hiss: 0, side: 0 }
  private e = 0; private s = 0; private z = 0; private n = 0; private was = 0; private energies: number[] = []; private sides = 0; private total = 0; private cross: number[] = []
  push(x: Float32Array): void {
    for (let i = 0; i + 1 < x.length; i += 2) {
      const m = ((x[i] || 0) + (x[i + 1] || 0)) / 2, d = ((x[i] || 0) - (x[i + 1] || 0)) / 2
      this.e += m * m; this.s += d * d; if (m > 0 !== this.was > 0) this.z++; this.was = m
      if (++this.n < 960) continue
      this.energies.push(this.e / 960); this.cross.push(this.z / 960); this.total += this.e; this.sides += this.s; this.e = this.s = this.z = this.n = 0
      if (this.energies.length >= 150) this.judge()
    }
  }
  /** Three seconds at a time, moved by one. */
  private judge(): void {
    const e = this.energies, mean = e.reduce((a, b) => a + b, 0) / e.length
    const side = this.sides / (this.total + 1e-12); this.sides *= 2 / 3; this.total *= 2 / 3
    if (mean > 1e-6) {
      const pauses = e.filter(v => v < mean * 0.1).length / e.length, z = this.cross.filter((_, i) => e[i]! > mean * 0.02), zm = z.reduce((a, b) => a + b, 0) / z.length, hiss = Math.sqrt(z.reduce((a, b) => a + (b - zm) ** 2, 0) / z.length) / (zm + 0.005)
      this.detail = { pauses, hiss, side }
      const v = 1 / (1 + Math.exp(-(8 * (pauses - 0.2) + 8 * (hiss - 0.85) - 6 * Math.min(0.5, side))))
      this.value = this.value === null ? v : this.value * 0.7 + v * 0.3
    }
    e.splice(0, 50); this.cross.splice(0, 50)
  }
}
