import { randomUUID } from 'node:crypto'
import type { DjPlaylist, DjState, DjTrack } from '../../../api/src/compile.ts'
import { readJson, writeAtomic } from './util.ts'

export type Item = { id: string; trackId: string; playlistId: string | null; artist: string | null; title: string; seconds: number; playAt: number; music: boolean; by: string | null; plan: string | null; force?: boolean
  /** The playlist of a group that the song comes from. */
  memberId?: string
  /** What the choice has changed in the order of the playlists, so that it can be taken back when the song is not played. */
  undo?: [keyof Orders, string, unknown][]
  /** Set next to a voice: the song starts later or ends sooner, because the rest is in the mix. */
  cueIn?: number; cueOut?: number
  /** A recorded voice between two songs. The mix is made for exactly these neighbours. */
  voice?: { id: string; made: string | null; file: string | null; cutBefore: number | null; cutAfter: number | null } }
type Played = { trackId: string; playlistId: string | null; artist: string | null; at: number; music: boolean }
type Orders = { pointers: Record<string, string>; decks: Record<string, string[]>; /** Which playlist of a group is on turn and how many songs it has given. */ groups: Record<string, { at: number; given: number; deck: number[] }> }
type Saved = Orders & { history: Played[]; upcoming: Item[]; now: Item | null; /** Voices that were already put into the list. */ voices: Record<string, number> }
type Plan = { from: string; to: string; playlistId: string | null }[]

const low = (s: string | null) => (s ?? '').trim().toLowerCase()
/** Weekday (1 = Monday), minutes since midnight and the minute of the hour in the station's zone. */
export function clock(at: number, tz: string): { day: number; minutes: number; hour: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map(x => [x.type, x.value]))
  return { day: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday!) + 1, minutes: Number(p.hour) * 60 + Number(p.minute), hour: `${p.year}-${p.month}-${p.day}T${p.hour}` }
}
const minutesOf = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))
function inTime(p: DjPlaylist, c: { day: number; minutes: number }, at: number): boolean {
  if ((p.startsAt && at < Date.parse(p.startsAt)) || (p.endsAt && at >= Date.parse(p.endsAt))) return false
  if (p.fromTime && p.toTime && p.fromTime !== p.toTime) {
    const a = minutesOf(p.fromTime), b = minutesOf(p.toTime), late = a > b && c.minutes < b
    if (a < b ? c.minutes < a || c.minutes >= b : c.minutes < a && c.minutes >= b) return false
    // The part after midnight belongs to the day before.
    return !p.days.length || p.days.includes(late ? (c.day + 5) % 7 + 1 : c.day)
  }
  return !p.days.length || p.days.includes(c.day)
}

/** Chooses music for one station. Everything it needs is on this server, so it plays on without the API. */
export class Dj {
  d: DjState; plan: Plan
  private voicesWere: DjState['voices']; private s: Saved; private file: string; private rnd: () => number
  constructor(d: DjState, plan: Plan, file: string, rnd: () => number = Math.random) {
    this.d = d; this.plan = plan; this.file = file; this.rnd = rnd; this.voicesWere = d.voices
    this.s = { history: [], pointers: {}, decks: {}, groups: {}, upcoming: [], now: null, voices: {}, ...(file ? readJson(file, {}) : {}) }
  }
  set(d: DjState, plan: Plan): void {
    const was = JSON.stringify([this.d.playlists, this.d.tracks.map(t => t.id), this.d.artistMinutes, this.d.titleMinutes, this.plan])
    this.d = d; this.plan = plan
    if (was !== JSON.stringify([d.playlists, d.tracks.map(t => t.id), d.artistMinutes, d.titleMinutes, plan])) this.keep(i => !!i.by && !!(i.voice ? d.voices?.some(v => v.id === i.voice!.id) : this.track(i.trackId)))
    // A voice that was changed is prepared again.
    const old = new Map((this.voicesWere ?? []).map(v => [v.id, JSON.stringify(v)]))
    for (const v of d.voices ?? []) if (old.get(v.id) !== JSON.stringify(v)) { this.s.upcoming = this.s.upcoming.filter(i => i.voice?.id !== v.id); delete this.s.voices[v.id] }
    this.voicesWere = d.voices; this.tidy()
  }
  private save(): void { if (this.file) writeAtomic(this.file, JSON.stringify(this.s)) }
  track(id: string): DjTrack | undefined { return this.d.tracks.find(t => t.id === id) }
  static seconds(t: DjTrack): number { return Math.max(1, (t.cueOut ?? t.seconds ?? 200) - (t.cueIn ?? 0)) }
  /** Songs that go away unplayed return the turn to their playlists. */
  private keep(f: (i: Item) => boolean): void {
    const gone = this.s.upcoming.filter(i => !f(i))
    for (const i of gone.reverse()) for (const [k, id, was] of i.undo ?? []) if (k === 'decks') this.s.decks[id] = [...new Set([...this.s.decks[id] ?? [], was as string])]; else if (was === undefined) delete this.s[k][id]; else (this.s[k] as Record<string, unknown>)[id] = was
    this.s.upcoming = this.s.upcoming.filter(f)
  }
  private touched: NonNullable<Item['undo']> = []
  private touch(k: 'pointers' | 'groups', id: string): void { this.touched.push([k, id, this.s[k][id]]) }
  get now(): Item | null { return this.s.now }
  get upcoming(): Item[] { return this.s.upcoming }
  get history(): Played[] { return this.s.history }

  private planAt(at: number): { key: string; playlistId: string } | null {
    const o = this.plan.findLast(p => p.playlistId && Date.parse(p.from) <= at && at < Date.parse(p.to))
    return o ? { key: o.from, playlistId: o.playlistId! } : null
  }
  private item(t: DjTrack, p: DjPlaylist | null, at: number, by: string | null = null, plan: string | null = null): Item {
    return { id: randomUUID(), trackId: t.id, playlistId: p?.id ?? null, artist: t.artist, title: t.title, seconds: Dj.seconds(t), playAt: at, music: p?.music ?? true, by, plan }
  }
  /** One song from a playlist that keeps the distance from the same artist and the same title. */
  private from(p: DjPlaylist, at: number, past: Played[]): DjTrack | null {
    const all = p.trackIds.map(id => this.track(id)).filter((t): t is DjTrack => !!t)
    if (!all.length) return null
    if (p.order === 'sequential') {
      const i = p.trackIds.indexOf(this.s.pointers[p.id] ?? ''), t = all.find(t => t.id === p.trackIds[(i + 1) % p.trackIds.length]) ?? all[0]!
      this.touch('pointers', p.id); this.s.pointers[p.id] = t.id
      return t
    }
    let pool = all
    if (p.order === 'shuffle') {
      // Every song is played once before any of them comes again.
      const deck = new Set((this.s.decks[p.id] ?? []).filter(id => all.some(t => t.id === id)))
      if (!deck.size) { for (const t of all) deck.add(t.id) }
      this.s.decks[p.id] = [...deck]
      pool = all.filter(t => deck.has(t.id))
    }
    const last = (f: (h: Played) => boolean) => past.findLast(f)?.at ?? 0
    const free = (list: DjTrack[], artist: number, title: number) => list.filter(t => at - last(h => h.trackId === t.id || (low(this.track(h.trackId)?.title ?? '') === low(t.title) && low(h.artist) === low(t.artist))) >= title * 60e3 && (!t.artist || at - last(h => low(h.artist) === low(t.artist)) >= artist * 60e3))
    // Few songs or a long distance: the rules are loosened step by step rather than leaving silence.
    let pick: DjTrack[] = []
    if (p.music) for (const k of [1, 0.5, 0.25, 0.1]) { pick = free(pool, this.d.artistMinutes * k, this.d.titleMinutes * k); if (!pick.length) pick = free(all, this.d.artistMinutes * k, this.d.titleMinutes * k); if (pick.length) break }
    if (!pick.length) { const oldest = [...pool].sort((a, b) => last(h => h.trackId === a.id) - last(h => h.trackId === b.id)); pick = p.music ? oldest.slice(0, 1) : oldest.slice(0, Math.max(1, Math.ceil(oldest.length / 2))) }
    let x = this.rnd() * pick.reduce((n, t) => n + t.weight, 0)
    const t = pick.find(t => (x -= t.weight) <= 0) ?? pick.at(-1)!
    // Lists may be long, so only the song that was taken is remembered.
    if (p.order === 'shuffle') { this.s.decks[p.id] = this.s.decks[p.id]!.filter(id => id !== t.id); this.touched.push(['decks', p.id, t.id]) }
    return t
  }
  /** The next song of a playlist, or of the playlist that is on turn in a group. */
  private choose(p: DjPlaylist, at: number, past: Played[], by: string | null = null, plan: string | null = null): Item | null {
    this.touched = []
    const r = this.within(p, at, past, 0); if (!r) return null
    return { ...this.item(r.t, p, at, by, plan), music: r.p.music, ...(r.p.id !== p.id ? { memberId: r.p.id } : {}), ...(this.touched.length ? { undo: this.touched } : {}) }
  }
  private within(p: DjPlaylist, at: number, past: Played[], depth: number): { t: DjTrack; p: DjPlaylist } | null {
    const m = p.members
    if (!m?.length) { const t = this.from(p, at, past); return t && { t, p } }
    if (depth > 5) return null
    const c = clock(at, this.d.timezone), can = m.map(x => { const l = this.d.playlists.find(y => y.id === x.playlistId); return l && inTime(l, c, at) && this.full(l) ? l : null })
    if (!can.some(Boolean)) return null
    if (p.order === 'random') {
      const list = m.map((x, i) => ({ l: can[i], songs: x.songs })).filter(x => x.l); let n = this.rnd() * list.reduce((a, x) => a + x.songs, 0)
      return this.within((list.find(x => (n -= x.songs) <= 0) ?? list.at(-1)!).l!, at, past, depth + 1)
    }
    this.touch('groups', p.id)
    let g = this.s.groups[p.id]
    const next = (): { at: number; given: number; deck: number[] } => {
      if (p.order === 'sequential') return { at: g ? (g.at + 1) % m.length : 0, given: 0, deck: [] }
      // Shuffled: every playlist has its turn once before any of them comes again.
      const deck = g?.deck.filter(i => i < m.length) ?? [], left = deck.length ? deck : m.map((_, i) => i), k = Math.min(left.length - 1, Math.floor(this.rnd() * left.length))
      return { at: left[k]!, given: 0, deck: left.filter((_, i) => i !== k) }
    }
    if (!g || g.at >= m.length || g.given >= m[g.at]!.songs) g = next()
    for (let i = 0; i <= 2 * m.length; i++, g = next()) {
      const l = can[g.at], r = l && this.within(l, at, past, depth + 1)
      // A playlist that is empty or outside its hours is left out, the rest keeps its order.
      if (r) { this.s.groups[p.id] = { ...g, given: g.given + 1 }; return r }
    }
    return null
  }
  /** Whether a playlist has anything to play. */
  private full(p: DjPlaylist, depth = 0): boolean { return p.members?.length ? depth <= 5 && p.members.some(x => { const l = this.d.playlists.find(y => y.id === x.playlistId); return !!l && this.full(l, depth + 1) }) : p.trackIds.length > 0 }
  private pick(at: number): Item | null {
    const past: Played[] = [...this.s.history, ...(this.s.now ? [{ ...this.s.now, at: this.s.now.playAt }] : []), ...this.s.upcoming.map(i => ({ ...i, at: i.playAt }))]
    const c = clock(at, this.d.timezone), on = this.d.playlists.filter(p => this.full(p) && inTime(p, c, at)), plan = this.planAt(at)
    for (const p of on) {
      const mine = past.findLast(h => h.playlistId === p.id)
      const due = p.kind === 'hourly' ? c.minutes % 60 >= p.atMinute && c.minutes % 60 < p.atMinute + 10 && (!mine || clock(mine.at, this.d.timezone).hour !== c.hour)
        : p.kind === 'minutes' ? at - (mine?.at ?? (past[0]?.at ?? at)) >= p.everyMinutes * 60e3
        : p.kind === 'songs' ? (mine ? past.slice(past.indexOf(mine) + 1) : past).filter(h => h.music).length >= p.everySongs : false
      if (due) { const i = this.choose(p, at, past, null, plan?.key ?? null); if (i) return i }
    }
    const planned = plan && this.d.playlists.find(p => p.id === plan.playlistId)
    if (planned) { const i = this.choose(planned, at, past, null, plan!.key); if (i) return i }
    const list = on.filter(p => p.kind === 'rotation')
    let x = this.rnd() * list.reduce((n, p) => n + p.weight, 0)
    const p = list.find(p => (x -= p.weight) <= 0) ?? list.at(-1)
    if (p) { const i = this.choose(p, at, past); if (i) return i }
    // No playlist fits: any song is better than silence.
    const any: DjPlaylist = { id: 'any', name: '', kind: 'rotation', order: 'random', weight: 1, everySongs: 0, everyMinutes: 0, atMinute: 0, interrupt: false, music: true, days: [], fromTime: null, toTime: null, trackIds: this.d.tracks.filter(t => !t.spot).map(t => t.id) }
    const t = this.from(any, at, past)
    return t ? this.item(t, { ...any, id: null as never }, at) : null
  }
  /** Puts recorded voices between the songs at their time. */
  private place(now: number, missed: (id: string) => void): void {
    for (const v of this.d.voices ?? []) {
      if (this.s.voices[v.id]) continue
      const want = v.playAt ? Date.parse(v.playAt) : 0, u = this.s.upcoming
      if (want && now - want > 3600e3) { this.s.voices[v.id] = now; missed(v.id); continue }
      const k = u.findIndex((i, n) => i.music && !i.voice && !u[n + 1]?.voice && i.playAt + i.seconds * 1000 >= want)
      if (k < 0) continue
      const own = (id: string | null) => { const t = id ? this.track(id) : undefined; return t && this.item(t, null, now, `voice:${v.id}`) }, a = own(v.beforeFileId), b = own(v.afterFileId)
      if (a) u.splice(k, 1, a)
      if (b) u.splice(k + 1, 0, b)
      u.splice(k + 1, 0, { id: randomUUID(), trackId: v.fileId, playlistId: null, artist: null, title: v.name, seconds: v.cueOut - v.cueIn, playAt: now, music: false, by: `voice:${v.id}`, plan: null, voice: { id: v.id, made: null, file: null, cutBefore: null, cutAfter: null } })
      this.s.voices[v.id] = now
    }
    for (const [id, at] of Object.entries(this.s.voices)) if (now - at > 86400e3 && !this.d.voices?.some(v => v.id === id)) delete this.s.voices[id]
    this.tidy()
  }
  /** After every change of the list: a mix made for other neighbours is not valid any more, and songs get their full length back. */
  private tidy(): void {
    const u = this.s.upcoming
    u.forEach((i, n) => {
      const next = u[n + 1]?.voice, prev = u[n - 1]?.voice
      if (i.voice) { if (i.voice.made && i.voice.made !== this.pair(n)) Object.assign(i.voice, { made: null, file: null, cutBefore: null, cutAfter: null }); return }
      const out = next?.made && next.made === this.pair(n + 1) ? next.cutBefore : null, into = prev?.made && prev.made === this.pair(n - 1) ? prev.cutAfter : null
      // At the very beginning of the list the voice before it was already handed over.
      if (out !== null) i.cueOut = out; else delete i.cueOut
      if (into !== null) i.cueIn = into; else if (n > 0 || !this.handed) delete i.cueIn
      const t = this.track(i.trackId); if (t) i.seconds = Math.max(1, (i.cueOut ?? t.cueOut ?? t.seconds ?? 200) - (i.cueIn ?? t.cueIn ?? 0))
    })
  }
  private handed = false
  /** Neighbours of the voice at this place. The first one was already handed over to the engine, so it is not looked at. */
  private pair(n: number): string { const u = this.s.upcoming, side = (i: Item | undefined) => i?.music && !i.voice ? i.id : '-'; return n === 0 ? u[0]!.voice!.made?.split('|')[0] + '|' + side(u[1]) : `${side(u[n - 1])}|${side(u[n + 1])}` }
  /** The first voice that has no mix yet, with the songs around it. */
  toMix(): { item: Item; before: DjTrack | null; after: DjTrack | null; key: string } | null {
    const u = this.s.upcoming, n = u.findIndex(i => i.voice && !i.voice.made); if (n < 0) return null
    const side = (i: Item | undefined) => i?.music && !i.voice ? this.track(i.trackId) ?? null : null
    return { item: u[n]!, before: side(u[n - 1]), after: side(u[n + 1]), key: `${n ? this.pair(n).split('|')[0] : '-'}|${this.sideId(n + 1)}` }
  }
  private sideId(n: number): string { const i = this.s.upcoming[n]; return i?.music && !i.voice ? i.id : '-' }
  mixed(i: Item, key: string, r: { file: string; cutBefore: number | null; cutAfter: number | null; seconds: number }): void { Object.assign(i.voice!, { made: key, file: r.file, cutBefore: r.cutBefore, cutAfter: r.cutAfter }); i.seconds = r.seconds; this.tidy(); this.save() }
  /** Keeps the list of next songs filled and their times up to date. */
  fill(now: number, count = 6, missed: (id: string) => void = () => {}): void {
    const plan = this.planAt(now)?.key ?? null
    // The programme has changed: what was chosen for the previous one goes away.
    if (this.s.upcoming.some(i => !i.by && i.plan !== (this.planAt(i.playAt)?.key ?? null) && (i === this.s.upcoming[0] ? i.plan !== plan : true))) this.keep(i => !!i.by)
    let at = this.s.now ? Math.max(now, this.s.now.playAt + this.s.now.seconds * 1000) : now
    for (const i of this.s.upcoming) { i.playAt = at; at += i.seconds * 1000 }
    while (this.s.upcoming.length < count) { const i = this.pick(at); if (!i) break; this.s.upcoming.push(i); at += i.seconds * 1000 }
    this.place(now, missed)
  }
  take(): Item | null {
    // The end of a song depends on the mix that follows it.
    if (this.s.upcoming.slice(0, 2).some(i => i.voice && !i.voice.made)) return null
    const i = this.s.upcoming.shift() ?? null; if (i) { this.handed = !!i.voice; this.save() } return i
  }
  started(i: Item, at: number): void {
    if (this.s.now) this.s.history.push({ trackId: this.s.now.trackId, playlistId: this.s.now.playlistId, artist: this.s.now.artist, at: this.s.now.playAt, music: this.s.now.music })
    this.s.history = this.s.history.filter(h => at - h.at < 48 * 3600e3).slice(-2000)
    this.s.now = { ...i, playAt: at }
    this.save()
  }
  enqueue(trackId: string, position: number, by: string): Item {
    const t = this.track(trackId)
    if (!t) throw new Error('The song is not on this server yet')
    const i = this.item(t, null, Date.now(), by)
    this.s.upcoming.splice(Math.max(0, Math.min(position, this.s.upcoming.length)), 0, i)
    this.fill(Date.now()); this.save()
    return i
  }
  drop(id: string): void { this.s.upcoming = this.s.upcoming.filter(i => i.id !== id) }
  remove(id: string): boolean { const had = this.s.upcoming.some(i => i.id === id); this.drop(id); this.fill(Date.now()); this.save(); return had }
  move(id: string, position: number): void { const i = this.s.upcoming.findIndex(x => x.id === id); if (i < 0) throw new Error('The song is no longer in the queue'); const [x] = this.s.upcoming.splice(i, 1); this.s.upcoming.splice(position, 0, { ...x!, by: x!.by ?? 'moved' }); this.fill(Date.now()); this.save() }
  /** Hourly things that must not wait for the end of a song. */
  urgent(now: number): Item | null {
    const c = clock(now, this.d.timezone)
    for (const p of this.d.playlists) if (p.kind === 'hourly' && p.interrupt && this.full(p) && inTime(p, c, now) && c.minutes % 60 === p.atMinute) {
      const done = [...this.s.history, ...(this.s.now ? [{ ...this.s.now, at: this.s.now.playAt }] : [])].some(h => h.playlistId === p.id && clock(h.at, this.d.timezone).hour === c.hour)
      if (done) continue
      this.keep(i => i.playlistId !== p.id)
      const i = this.choose(p, now, this.s.history)
      if (i) return { ...i, force: true }
    }
    return null
  }
  /** What would play from now on, without changing anything. */
  preview(count: number, from = Date.now()): Item[] {
    const x = new Dj(this.d, this.plan, '', this.rnd)
    x.s = structuredClone(this.s); x.keep(() => false)
    if (from - Date.now() > 60e3) x.s.now = null
    x.fill(from, count)
    return x.s.upcoming
  }
  /** How this song and the next one overlap, in seconds. null = the usual way of the station. */
  overlap(i: Item): number | null {
    const t = this.track(i.trackId), n = i.cueOut === undefined && !i.voice && t ? t.overlap ?? (this.d.smart && t.loudEnd !== undefined ? Math.min(10, Math.max(0.3, (t.cueOut ?? t.seconds ?? 0) - t.loudEnd + 0.3)) : null) : null
    // Without a crossfade in the settings the engine puts songs one after another.
    return n === null || !(this.d.crossfadeSeconds > 0 || this.d.smart) ? null : Math.round(Math.min(n, 15, Dj.seconds(t!) / 2) * 100) / 100
  }
  /** What the engine is told about the beginning and the end of a song. Without own values nothing, and the settings of the station apply. */
  private joins(i: Item, t: DjTrack, before: Item | null): Record<string, string> {
    const fade = this.d.crossfadeSeconds, m: Record<string, string> = {}, cross = fade > 0 || this.d.smart, o = this.overlap(i), into = before && this.overlap(before), usual = fade > 0 ? fade + 1 : 0
    if (into != null && i.cueIn === undefined) m.liq_cross_start_duration = String(into)
    if (o !== null) m.liq_cross_end_duration = String(o)
    if (i.cueIn === undefined) {
      if (t.fadeIn) m.orca_fade_in = String(t.fadeIn)
      if (cross && (t.fadeIn !== undefined || this.d.smart)) m.liq_fade_in = '0.02'
    }
    if (i.cueOut === undefined) {
      if (t.fadeOut) Object.assign(m, { orca_fade_out: String(t.fadeOut), orca_seconds: String(Math.round(((t.cueOut ?? t.seconds ?? 0) - (i.cueIn ?? t.cueIn ?? 0)) * 100) / 100) })
      const w = o ?? usual, end = t.fadeOut !== undefined || (this.d.smart && t.overlap === undefined && t.loudEnd !== undefined) ? 0.05 : o !== null ? Math.max(0.05, Math.min(fade, o)) : null
      // The fade ends together with the song, not at the beginning of the overlap.
      if (cross && end !== null) Object.assign(m, { liq_fade_out: String(end), liq_fade_out_delay: String(Math.round(Math.max(0, w - end) * 100) / 100) })
    }
    return m
  }
  /** `before` is the song that plays before this one. */
  uri(i: Item, dir: string, before: Item | null = null): string {
    if (i.voice) return `annotate:orca_id="${i.id}",orca_quiet="1",artist="",title="",liq_cross_duration="0.1",liq_fade_in="0.1",liq_fade_out="0.1":${i.voice.file}`
    const t = this.track(i.trackId)!, q = (s: string) => `"${s.replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    const m: Record<string, string> = { orca_id: i.id, artist: i.music ? t.artist ?? '' : '', title: i.music ? t.title : '', ...(i.music ? {} : { orca_quiet: '1' }), ...(i.cueIn ?? t.cueIn ? { liq_cue_in: String(i.cueIn ?? t.cueIn) } : {}), ...(i.cueOut ?? t.cueOut ? { liq_cue_out: String(i.cueOut ?? t.cueOut) } : {}), ...(i.cueIn !== undefined ? { liq_cross_start_duration: '0.1', liq_fade_in: '0.1' } : {}), ...(i.cueOut !== undefined ? { liq_cross_end_duration: '0.1', liq_fade_out: '0.1' } : {}), ...(t.gainDb ? { liq_amplify: `${t.gainDb} dB` } : {}), ...this.joins(i, t, before) }
    return `annotate:${Object.entries(m).map(([k, v]) => `${k}=${q(v)}`).join(',')}:${dir}/media/${t.id}${t.ext}`
  }
}
