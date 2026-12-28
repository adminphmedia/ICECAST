/**
 * Mixing desk for the web studio: two decks with songs from the station, a microphone and music that goes down while somebody talks.
 * Everything is mixed in the browser; `output` goes to MediaRecorder instead of the microphone. No dependencies.
 * Songs come from GET /studio/library. The texts and the look belong to the interface, this file only makes the sound.
 *
 *   const mixer = new StudioMixer({ onTitle: s => ws.send(JSON.stringify({ type: 'meta', artist: s.artist, title: s.title, fileId: s.id })) })
 *   await mixer.start()                                   // from a click, browsers do not allow sound before it
 *   mixer.setMicrophone(await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } }))
 *   mixer.queue = [song1, song2]; mixer.next()
 *   new MediaRecorder(mixer.output, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 128000 })
 */
export type StudioSong = { id: string; artist: string | null; title: string; seconds: number | null; cueIn: number; cueOut: number | null; gainDb: number; fadeIn: number | null; fadeOut: number | null; overlap: number | null; artworkUrl: string | null; audioUrl: string }
export type DeckState = { song: StudioSong | null; state: 'empty' | 'loading' | 'ready' | 'playing' | 'paused' | 'failed'; /** Seconds since the beginning and to the end, both without the silence at the ends. */ position: number; left: number; fader: number }
export type Ducking = { /** voice = when the microphone hears somebody, switch = while the microphone is on. */ mode: 'voice' | 'switch' | 'off'; depthDb: number; thresholdDb: number; /** How long after the last word the music comes back. */ holdMs: number }
export type MixerOptions = { /** Something has changed; at most twenty times a second. */ onChange?: () => void; /** A song has begun. */ onTitle?: (song: StudioSong) => void; /** The address of a song has expired: get the song again and return it. */ refresh?: (song: StudioSong) => Promise<StudioSong | null>; /** How long before the end the next song begins when the song itself does not say it. */ overlap?: number }

const lin = (db: number) => 10 ** (db / 20), clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))

class Deck {
  readonly audio = new Audio()
  readonly own: GainNode; readonly fade: GainNode; readonly fader: GainNode
  song: StudioSong | null = null; state: DeckState['state'] = 'empty'
  private readonly m: StudioMixer; private run = 0; private ending = false; private retried = false
  constructor(m: StudioMixer, ctx: AudioContext, bus: AudioNode) {
    this.m = m
    // Without this the browser gives silence for sound from another address.
    this.audio.crossOrigin = 'anonymous'; this.audio.preload = 'auto'
    this.own = ctx.createGain(); this.fade = ctx.createGain(); this.fader = ctx.createGain()
    ctx.createMediaElementSource(this.audio).connect(this.own).connect(this.fade).connect(this.fader).connect(bus)
    this.audio.addEventListener('ended', () => this.finished())
  }
  get end(): number { const d = Number.isFinite(this.audio.duration) ? this.audio.duration : this.song?.seconds ?? 0; return this.song?.cueOut ? Math.min(this.song.cueOut, d || this.song.cueOut) : d }
  get view(): DeckState { const s = this.song, from = s?.cueIn ?? 0, loaded = !!s && ['ready', 'playing', 'paused'].includes(this.state); return { song: s, state: this.state, position: loaded ? Math.max(0, this.audio.currentTime - from) : 0, left: loaded ? Math.max(0, this.end - this.audio.currentTime) : s ? Math.max(0, (s.cueOut ?? s.seconds ?? 0) - from) : 0, fader: this.fader.gain.value } }
  async load(song: StudioSong): Promise<void> {
    const run = ++this.run
    this.audio.pause(); this.song = song; this.state = 'loading'; this.ending = false; this.m.changed()
    try {
      await new Promise<void>((done, fail) => {
        const off = () => { this.audio.removeEventListener('canplay', ok); this.audio.removeEventListener('error', bad) }, ok = () => { off(); done() }, bad = () => { off(); fail(new Error('The song cannot be loaded')) }
        this.audio.addEventListener('canplay', ok); this.audio.addEventListener('error', bad)
        this.audio.src = song.audioUrl; this.audio.load()
      })
      if (run !== this.run) return
      this.audio.currentTime = song.cueIn || 0
      this.own.gain.value = lin(clamp(song.gainDb, -30, 12)); this.state = 'ready'; this.retried = false
    } catch (e) {
      if (run !== this.run) return
      const fresh = this.retried ? null : await this.m.options.refresh?.(song).catch(() => null)
      if (run !== this.run) return
      if (fresh) { this.retried = true; return this.load(fresh) }
      this.state = 'failed'; this.m.changed(); throw e
    }
    this.m.changed()
  }
  async play(): Promise<void> {
    if (!this.song || !['ready', 'paused'].includes(this.state)) return
    const first = this.state === 'ready', t = this.m.context.currentTime, g = this.fade.gain
    g.cancelScheduledValues(t)
    if (first && this.song.fadeIn) { g.setValueAtTime(0.0001, t); g.linearRampToValueAtTime(1, t + this.song.fadeIn) } else g.setValueAtTime(1, t)
    this.ending = false
    await this.audio.play(); this.state = 'playing'
    if (first) this.m.options.onTitle?.(this.song)
    this.m.changed()
  }
  pause(): void { if (this.state === 'playing') { this.audio.pause(); this.state = 'paused'; this.m.changed() } }
  seek(position: number): void { if (this.song && this.state !== 'loading') { this.audio.currentTime = clamp((this.song.cueIn || 0) + position, 0, Math.max(0, this.end - 0.1)); this.ending = false; const t = this.m.context.currentTime; this.fade.gain.cancelScheduledValues(t); this.fade.gain.setValueAtTime(1, t); this.m.changed() } }
  /** Fades out and empties the deck. */
  stop(seconds = 0.3): void { if (this.state !== 'playing') return this.finished(); const run = this.run; this.down(seconds); setTimeout(() => { if (run === this.run) this.finished() }, seconds * 1000 + 30) }
  private down(seconds: number): void { const t = this.m.context.currentTime, g = this.fade.gain; this.ending = true; g.cancelScheduledValues(t); g.setValueAtTime(Math.max(0.0001, g.value), t); g.linearRampToValueAtTime(0.0001, t + Math.max(0.02, seconds)) }
  private finished(): void { this.run++; this.audio.pause(); this.audio.removeAttribute('src'); this.audio.load(); this.song = null; this.state = 'empty'; this.m.changed() }
  /** Called twenty times a second. */
  tend(): void {
    if (this.state !== 'playing' || !this.song) return
    const left = this.end - this.audio.currentTime, out = this.song.fadeOut ?? 0
    if (out > 0 && !this.ending && left <= out) this.down(left)
    if (left <= 0.02) this.finished()
  }
}

export class StudioMixer {
  readonly context: AudioContext; readonly decks: readonly [Deck, Deck]
  /** What goes to the listeners. */
  readonly output: MediaStream
  readonly options: MixerOptions
  /** Songs that follow. With `auto` they begin on their own. */
  queue: StudioSong[] = []; auto = true
  ducking: Ducking = { mode: 'voice', depthDb: -14, thresholdDb: -38, holdMs: 700 }
  private readonly music: GainNode; private readonly duck: GainNode; private readonly mic: GainNode; private readonly master: GainNode; private readonly hearMusic: GainNode; private readonly hearMic: GainNode
  private readonly meters: Record<'mic' | 'music' | 'master', AnalyserNode>; private readonly micMeter: AnalyserNode
  private micSource: MediaStreamAudioSourceNode | null = null; private micLevel = 1; private on = false; private spoke = 0; private lowered = false; private timer: ReturnType<typeof setInterval> | null = null; private dirty = false; private preparing = false

  constructor(options: MixerOptions = {}) {
    this.options = options
    const c = this.context = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' }), gain = (v = 1) => { const g = c.createGain(); g.gain.value = v; return g }, meter = () => { const a = c.createAnalyser(); a.fftSize = 2048; return a }
    this.music = gain(); this.duck = gain(); this.mic = gain(0); this.master = gain(); this.hearMusic = gain(); this.hearMic = gain(0)
    this.meters = { mic: meter(), music: meter(), master: meter() }; this.micMeter = meter()
    // The last one only protects against overload when a voice and a song meet.
    const limiter = c.createDynamicsCompressor(); limiter.threshold.value = -3; limiter.knee.value = 0; limiter.ratio.value = 20; limiter.attack.value = 0.002; limiter.release.value = 0.12
    const out = c.createMediaStreamDestination()
    this.music.connect(this.duck).connect(this.master); this.duck.connect(this.meters.music); this.mic.connect(this.master); this.mic.connect(this.meters.mic)
    this.master.connect(limiter); limiter.connect(out); limiter.connect(this.meters.master)
    this.duck.connect(this.hearMusic).connect(c.destination); this.mic.connect(this.hearMic).connect(c.destination)
    this.output = out.stream
    this.decks = [new Deck(this, c, this.music), new Deck(this, c, this.music)]
  }
  /** Call it from a click. */
  async start(): Promise<void> { await this.context.resume(); this.timer ??= setInterval(() => this.tick(), 50) }
  async close(): Promise<void> { if (this.timer) clearInterval(this.timer); this.timer = null; for (const d of this.decks) d.stop(0); this.micSource?.disconnect(); await this.context.close() }

  /** The caller owns the stream and stops its tracks. */
  setMicrophone(stream: MediaStream | null): void { this.micSource?.disconnect(); this.micSource = stream && this.context.createMediaStreamSource(stream); this.micSource?.connect(this.mic); this.micSource?.connect(this.micMeter); this.changed() }
  get microphoneOn(): boolean { return this.on }
  set microphoneOn(v: boolean) { this.on = v; this.mic.gain.setTargetAtTime(v ? this.micLevel : 0, this.context.currentTime, 0.015); this.changed() }
  /** 0 to 2, 1 = as it comes. */
  get microphoneLevel(): number { return this.micLevel }
  set microphoneLevel(v: number) { this.micLevel = clamp(v, 0, 2); if (this.on) this.mic.gain.setTargetAtTime(this.micLevel, this.context.currentTime, 0.02) }
  get musicLevel(): number { return this.music.gain.value }
  set musicLevel(v: number) { this.music.gain.setTargetAtTime(clamp(v, 0, 1.5), this.context.currentTime, 0.02) }
  setFader(deck: 0 | 1, v: number): void { this.decks[deck].fader.gain.setTargetAtTime(clamp(v, 0, 1.5), this.context.currentTime, 0.02); this.changed() }
  /** What the presenter hears. The own voice only on demand: it comes back late and loudspeakers would howl. */
  setMonitor(o: { music: number; microphone: number }): void { this.hearMusic.gain.setTargetAtTime(clamp(o.music, 0, 1), this.context.currentTime, 0.02); this.hearMic.gain.setTargetAtTime(clamp(o.microphone, 0, 1), this.context.currentTime, 0.02) }
  /** Whether the music is down under the voice right now. */
  get ducked(): boolean { return this.lowered }
  /** Peak of the last moments in dBFS, for meters. */
  level(of: 'mic' | 'music' | 'master'): number { return peak(this.meters[of]) }

  /** Begins the next song of the queue; the one that plays fades out. */
  async next(fade = 1.5): Promise<void> {
    const from = this.playing, to = this.decks.find(d => d !== from && ['ready', 'loading'].includes(d.state)) ?? this.decks.find(d => d !== from)!
    if (to.state === 'empty' || to.state === 'failed' || to.state === 'paused') { const s = this.queue.shift(); if (!s) return; await to.load(s) }
    while (to.state === 'loading') await new Promise(r => setTimeout(r, 30))
    await to.play(); from?.stop(fade)
  }
  private get playing(): Deck | undefined { return this.decks.filter(d => d.state === 'playing').sort((a, b) => b.view.left - a.view.left)[0] }

  /** For the decks only. */
  changed(): void { this.dirty = true }
  private tick(): void {
    for (const d of this.decks) d.tend()
    this.tendDucking()
    if (this.auto) void this.tendQueue().catch(() => {})
    if (this.dirty || this.decks.some(d => d.state === 'playing') || this.on) { this.dirty = false; this.options.onChange?.() }
  }
  private async tendQueue(): Promise<void> {
    const now = this.playing; if (!now || this.preparing) return
    const other = this.decks.find(d => d !== now)!
    // The next song is loaded in time, so that it begins exactly.
    if ((other.state === 'empty' || other.state === 'failed') && this.queue.length && now.view.left < 30) { this.preparing = true; try { await other.load(this.queue.shift()!) } finally { this.preparing = false } return }
    if (other.state === 'ready' && now.view.left <= (now.song!.overlap ?? this.options.overlap ?? 1)) await other.play()
  }
  private tendDucking(): void {
    const { mode, depthDb, thresholdDb, holdMs } = this.ducking, t = Date.now()
    if (this.on && this.micSource && (mode === 'switch' || (mode === 'voice' && peak(this.micMeter) > thresholdDb))) this.spoke = t
    const down = mode !== 'off' && this.spoke > 0 && t - this.spoke < (mode === 'switch' ? 60 : holdMs)
    if (down === this.lowered) return
    this.lowered = down; this.duck.gain.setTargetAtTime(down ? lin(depthDb) : 1, this.context.currentTime, down ? 0.06 : 0.35); this.changed()
  }
}
const buffer = new Float32Array(2048)
function peak(a: AnalyserNode): number { a.getFloatTimeDomainData(buffer); let m = 0; for (const v of buffer) m = Math.max(m, Math.abs(v)); return m > 0 ? Math.max(-90, 20 * Math.log10(m)) : -90 }
