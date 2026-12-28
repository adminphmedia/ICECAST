import { randomUUID } from 'node:crypto'
import type { DjPlaylist, DjState, DjTrack } from '../../../api/src/compile.ts'
import { readJson, writeAtomic } from './util.ts'

export type Item = { id: string; trackId: string; playlistId: string | null; artist: string | null; title: string; seconds: number; playAt: number; music: boolean; by: string | null; plan: string | null; force?: boolean }
type Played = { trackId: string; playlistId: string | null; artist: string | null; at: number; music: boolean }
type Saved = { history: Played[]; pointers: Record<string, string>; decks: Record<string, string[]>; upcoming: Item[]; now: Item | null }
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
  private s: Saved; private file: string; private rnd: () => number
  constructor(d: DjState, plan: Plan, file: string, rnd: () => number = Math.random) {
    this.d = d; this.plan = plan; this.file = file; this.rnd = rnd
    this.s = { history: [], pointers: {}, decks: {}, upcoming: [], now: null, ...(file ? readJson(file, {}) : {}) }
  }
  set(d: DjState, plan: Plan): void {
    const was = JSON.stringify([this.d.playlists, this.d.tracks.map(t => t.id), this.d.artistMinutes, this.d.titleMinutes, this.plan])
    this.d = d; this.plan = plan
    if (was !== JSON.stringify([d.playlists, d.tracks.map(t => t.id), d.artistMinutes, d.titleMinutes, plan])) this.s.upcoming = this.s.upcoming.filter(i => i.by && this.track(i.trackId))
  }
  private save(): void { if (this.file) writeAtomic(this.file, JSON.stringify(this.s)) }
  track(id: string): DjTrack | undefined { return this.d.tracks.find(t => t.id === id) }
  static seconds(t: DjTrack): number { return Math.max(1, (t.cueOut ?? t.seconds ?? 200) - (t.cueIn ?? 0)) }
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
      this.s.pointers[p.id] = t.id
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
    if (p.order === 'shuffle') this.s.decks[p.id] = this.s.decks[p.id]!.filter(id => id !== t.id)
    return t
  }
  private pick(at: number): Item | null {
    const past: Played[] = [...this.s.history, ...(this.s.now ? [{ ...this.s.now, at: this.s.now.playAt }] : []), ...this.s.upcoming.map(i => ({ ...i, at: i.playAt }))]
    const c = clock(at, this.d.timezone), on = this.d.playlists.filter(p => p.trackIds.length && inTime(p, c, at)), plan = this.planAt(at)
    for (const p of on) {
      const mine = past.findLast(h => h.playlistId === p.id)
      const due = p.kind === 'hourly' ? c.minutes % 60 >= p.atMinute && c.minutes % 60 < p.atMinute + 10 && (!mine || clock(mine.at, this.d.timezone).hour !== c.hour)
        : p.kind === 'minutes' ? at - (mine?.at ?? (past[0]?.at ?? at)) >= p.everyMinutes * 60e3
        : p.kind === 'songs' ? (mine ? past.slice(past.indexOf(mine) + 1) : past).filter(h => h.music).length >= p.everySongs : false
      if (due) { const t = this.from(p, at, past); if (t) return this.item(t, p, at, null, plan?.key ?? null) }
    }
    const planned = plan && this.d.playlists.find(p => p.id === plan.playlistId)
    if (planned) { const t = this.from(planned, at, past); if (t) return this.item(t, planned, at, null, plan!.key) }
    const list = on.filter(p => p.kind === 'rotation')
    let x = this.rnd() * list.reduce((n, p) => n + p.weight, 0)
    const p = list.find(p => (x -= p.weight) <= 0) ?? list.at(-1)
    if (p) { const t = this.from(p, at, past); if (t) return this.item(t, p, at) }
    // No playlist fits: any song is better than silence.
    const any: DjPlaylist = { id: 'any', name: '', kind: 'rotation', order: 'random', weight: 1, everySongs: 0, everyMinutes: 0, atMinute: 0, interrupt: false, music: true, days: [], fromTime: null, toTime: null, trackIds: this.d.tracks.filter(t => !t.spot).map(t => t.id) }
    const t = this.from(any, at, past)
    return t ? this.item(t, { ...any, id: null as never }, at) : null
  }
  /** Keeps the list of next songs filled and their times up to date. */
  fill(now: number, count = 6): void {
    const plan = this.planAt(now)?.key ?? null
    // The programme has changed: what was chosen for the previous one goes away.
    if (this.s.upcoming.some(i => !i.by && i.plan !== (this.planAt(i.playAt)?.key ?? null) && (i === this.s.upcoming[0] ? i.plan !== plan : true))) this.s.upcoming = this.s.upcoming.filter(i => i.by)
    let at = this.s.now ? Math.max(now, this.s.now.playAt + this.s.now.seconds * 1000) : now
    for (const i of this.s.upcoming) { i.playAt = at; at += i.seconds * 1000 }
    while (this.s.upcoming.length < count) { const i = this.pick(at); if (!i) break; this.s.upcoming.push(i); at += i.seconds * 1000 }
  }
  take(): Item | null { const i = this.s.upcoming.shift() ?? null; if (i) this.save(); return i }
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
    for (const p of this.d.playlists) if (p.kind === 'hourly' && p.interrupt && p.trackIds.length && inTime(p, c, now) && c.minutes % 60 === p.atMinute) {
      const done = [...this.s.history, ...(this.s.now ? [{ ...this.s.now, at: this.s.now.playAt }] : [])].some(h => h.playlistId === p.id && clock(h.at, this.d.timezone).hour === c.hour)
      if (done) continue
      this.s.upcoming = this.s.upcoming.filter(i => i.playlistId !== p.id)
      const t = this.from(p, now, this.s.history)
      if (t) return { ...this.item(t, p, now), force: true }
    }
    return null
  }
  /** What would play from now on, without changing anything. */
  preview(count: number, from = Date.now()): Item[] {
    const x = new Dj(this.d, this.plan, '', this.rnd)
    x.s = structuredClone(this.s); x.s.upcoming = []
    if (from - Date.now() > 60e3) x.s.now = null
    x.fill(from, count)
    return x.s.upcoming
  }
  uri(i: Item, dir: string): string {
    const t = this.track(i.trackId)!, q = (s: string) => `"${s.replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    const m: Record<string, string> = { orca_id: i.id, artist: i.music ? t.artist ?? '' : '', title: i.music ? t.title : '', ...(i.music ? {} : { orca_quiet: '1' }), ...(t.cueIn ? { liq_cue_in: String(t.cueIn) } : {}), ...(t.cueOut ? { liq_cue_out: String(t.cueOut) } : {}), ...(t.gainDb ? { liq_amplify: `${t.gainDb} dB` } : {}) }
    return `annotate:${Object.entries(m).map(([k, v]) => `${k}=${q(v)}`).join(',')}:${dir}/media/${t.id}${t.ext}`
  }
}
