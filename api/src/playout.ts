import { endBreak, insertionOf, startBreak } from './insertion.ts'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { q, one, type Row } from './db.ts'
import { env } from './env.ts'
import { invalid } from './errors.ts'
import { bus, command, nodeOnline, setNowPlaying, stationReport } from './live.ts'
import { z } from './http.ts'

/**
 * Playout programs (ORCA RadioAir directly, others through one universal address).
 * They describe what is on air; the sound itself comes through the source mount as before.
 * Nothing here is needed for broadcasting: when a program stops reporting, titles come from the stream again.
 */
const s = (n: number) => z.string().max(n).nullish().transform(v => v?.trim() || null)
const Sha = z.string().regex(/^[0-9a-f]{64}$/).nullish().transform(v => v ?? null)
const time = z.iso.datetime({ offset: true }).nullish().transform(v => v ?? null)
const int = z.number().int().min(0).max(1e9).nullish().transform(v => v ?? null)
const flag = z.boolean().nullish().transform(v => v ?? false)

export const KINDS = ['song', 'jingle', 'spot', 'sweeper', 'voicetrack', 'asset', 'instant', 'bed', 'live', 'news', 'other'] as const
const kind = z.string().max(40).nullish().transform(v => (KINDS as readonly string[]).includes(v ?? 'song') ? (v ?? 'song') as typeof KINDS[number] : 'other' as const)
const Item = z.object({
  uid: s(100), kind, artist: s(300), title: s(500), album: s(300), year: int, isrc: s(20), composer: s(500), lyricist: s(500), publisher: s(300), label: s(300), category: s(100),
  durationMs: int, startedAt: time, startsAt: time, image: Sha, /** Address of a picture that is already public; other programs use it. */ imageUrl: z.url({ protocol: /^https?$/ }).max(1000).nullish().catch(null).transform(v => v ?? null),
  /** What listeners may see. false = the item stays private and the previous title remains. */
  public: z.boolean().default(true), text: s(500),
})
const Show = z.object({
  id: z.union([z.string().max(100), z.number()]).nullish().transform(v => v == null ? null : String(v)), name: z.string().trim().min(1).max(300), description: s(4000), genre: s(100), url: s(1000), start: z.iso.datetime({ offset: true }), end: z.iso.datetime({ offset: true }), image: Sha,
  presenters: z.array(z.object({ name: z.string().max(200), role: s(200), image: Sha })).max(20).default([]),
})
export const State = z.object({
  app: z.object({ name: s(100), version: s(40), role: s(20) }).nullish().transform(v => v ?? null),
  station: z.object({ name: s(200), short: s(20), slogan: s(300), url: s(500), phone: s(60), sms: s(60), email: s(200), logo: Sha }).nullish().transform(v => v ?? null),
  now: Item.nullish().transform(v => v ?? null), next: z.array(Item).max(20).default([]),
  show: Show.nullish().transform(v => v ?? null), showNext: Show.nullish().transform(v => v ?? null),
  /** Text for DAB+ displays. Tags are DL Plus: content type, first character, number of characters. */
  dls: z.object({ text: z.string().max(128), tags: z.array(z.object({ type: z.number().int().min(0).max(63), start: z.number().int().min(0).max(127), length: z.number().int().min(1).max(128) })).max(4).default([]), toggle: flag, running: flag }).nullish().transform(v => v ?? null),
  rds: z.object({ ps: s(8), rt: s(64), pi: s(4), pty: int, tp: flag, ta: flag, tags: z.array(z.object({ type: z.number().int(), start: z.number().int(), length: z.number().int() })).max(2).default([]) }).nullish().transform(v => v ?? null),
  weather: z.object({ place: s(100), text: s(300), temp: z.number().nullish(), min: z.number().nullish(), max: z.number().nullish(), windKmh: z.number().nullish() }).nullish().transform(v => v ?? null),
  slide: z.object({ image: Sha, url: s(1000), kind: s(40) }).nullish().transform(v => v ?? null),
  /** For the operators only, never public. */
  health: z.object({
    mode: s(20), playing: flag, silenceSeconds: int, queueLength: int,
    encoders: z.array(z.object({ id: s(100), name: s(200), state: s(20), message: s(500) })).max(50).default([]),
    alerts: z.array(z.object({ at: s(40), level: s(20), code: s(80), message: s(500) })).max(30).default([]),
  }).nullish().transform(v => v ?? null),
})
export type State = z.infer<typeof State>
export const LogEntry = Item.omit({ image: true, imageUrl: true, startsAt: true, public: true, text: true, uid: true, startedAt: true }).extend({ uid: z.string().min(1).max(100), startedAt: z.iso.datetime({ offset: true }), playedMs: int, reason: s(300) })
export const Day = z.object({ date: z.iso.date(), items: z.array(Show).max(200) })

type Live = { linkId: string; sourceId: string | null; direct: boolean; state: State; at: number }
const current = new Map<string, Live>()
/** RadioAir reports every 30 seconds. Other programs only report changes, so their data hold for the length of a long item. */
const fresh = (l: Live) => Date.now() - l.at < (l.direct ? 90e3 : Math.max(1200e3, (l.state.now?.durationMs ?? 0) + 120e3))

export async function loadPlayout(): Promise<void> {
  for (const l of await q("select * from playout_links where state is not null and last_seen_at > now()-interval '1 hour' order by last_seen_at"))
    current.set(l.station_id, { linkId: l.id, sourceId: l.source_id, direct: l.kind === 'radioair', state: State.parse(l.state), at: l.last_seen_at.getTime() })
}
export const forgetPlayout = (linkId: string) => { for (const [k, l] of current) if (l.linkId === linkId) { current.delete(k); bus.emit('on-air', { stationId: k }) } }

/** Is the sound of this program on air now? When a backup source plays, the program describes something nobody hears. */
function heard(st: Row, l: Live): boolean {
  if (!fresh(l)) return false
  if (!l.sourceId) return true
  const active = Object.values(stationReport(st.node_id, st.id)?.outputs ?? {}).map(o => o.source).filter(Boolean)
  return !active.length || active.includes(l.sourceId)
}
/** While true, titles read from the stream are not used: the program has already sent them with more detail. */
export async function playoutLeads(stationId: string): Promise<boolean> {
  const l = current.get(stationId)
  if (!l || !l.state.now) return false
  const st = await one('select id, node_id from stations where id=$1', [stationId])
  return !!st && heard(st, l)
}

export const imageUrl = (sha: string | null | undefined) => sha ? `${env.publicUrl}/api/v1/public/images/${sha}` : null
const known = async (hashes: (string | null | undefined)[]) => {
  const all = [...new Set(hashes.filter((h): h is string => !!h))]
  return all.length ? new Set((await q('update playout_images set last_used_at=now() where sha256=any($1) returning sha256', [all])).map(r => r.sha256 as string)) : new Set<string>()
}
const shows = (x: z.infer<typeof Show> | null) => x ? [x.image, ...x.presenters.map(p => p.image)] : []
const imagesOf = (d: State) => [d.now?.image, ...d.next.map(n => n.image), d.station?.logo, d.slide?.image, ...shows(d.show), ...shows(d.showNext)]

export async function applyState(link: Row, state: State): Promise<{ missingImages: string[] }> {
  const have = await known(imagesOf(state)), l: Live = { linkId: link.id, sourceId: link.source_id, direct: link.kind === 'radioair', state, at: Date.now() }
  const before = current.get(link.station_id), st = (await one('select id, node_id from stations where id=$1', [link.station_id]))!
  // Two linked programs (main and backup studio): the one that is on air wins.
  if (!before || before.linkId === link.id || !heard(st, before) || (l.sourceId !== before.sourceId && heard(st, l))) current.set(link.station_id, l)
  await q('update playout_links set state=$2, last_seen_at=now(), app=coalesce($3,app), app_version=coalesce($4,app_version) where id=$1', [link.id, JSON.stringify(state), state.app?.name ?? null, state.app?.version ?? null])
  await playoutBreak(link.station_id, l)
  await publish(link.station_id)
  return { missingImages: [...new Set(imagesOf(state).filter((h): h is string => !!h && !have.has(h)))] }
}

/** Advertising announced by the playout program is a break: from the first spot to the first item that is something else. */
async function playoutBreak(stationId: string, l: Live): Promise<void> {
  const st = await one("select * from stations where id=$1 and (insertion->>'enabled')::boolean", [stationId]), n = l.state.now
  if (!st || !insertionOf(st).fromPlayout || !heard(st, l)) return
  const at = n?.startedAt ? new Date(Math.min(Date.parse(n.startedAt), Date.now())) : new Date()
  if (n?.kind !== 'spot') { await endBreak(stationId, at, ['playout']); return }
  // Spots that follow at once are known in advance, so the whole length of the break is known too.
  let ms = n.durationMs ?? 0; for (const x of l.state.next) { if (x.kind !== 'spot' || !x.durationMs || !ms) break; ms += x.durationMs }
  await startBreak(st, { at, seconds: ms ? ms / 1000 : null, source: 'playout', note: n.title ?? n.text ?? '' })
}
const told = new Map<string, string>()
const streamed = new Map<string, string>()
/** Copies the item on air to the public title, history, players and the title inside the audio. Called on every report, picture and source switch; a switch sends the title again. */
export async function publish(stationId: string, again = false): Promise<void> {
  const l = current.get(stationId), st = await one('select id, node_id from stations where id=$1', [stationId])
  if (!l || !st) return
  const n = l.state.now
  if (n?.public && heard(st, l) && (n.title || n.text)) {
    const have = n.image ? (await known([n.image])).has(n.image) : false
    // A text replaces the title when the station does not want to name the item, for example "Reklama".
    const title = n.kind === 'song' ? n.title ?? n.text! : n.text ?? n.title!
    const at = n.startedAt ? new Date(Math.min(Date.parse(n.startedAt), Date.now())) : new Date()
    await setNowPlaying(stationId, n.kind === 'song' || !n.text ? n.artist : null, title, have ? imageUrl(n.image) : n.imageUrl, at, null, { album: n.album, year: n.year, isrc: n.isrc, kind: n.kind, durationMs: n.durationMs })
    // The same text as from the encoder, so that the two never alternate. Needed for encoders that send no titles (Ogg, Opus, SRT) and for the universal address.
    const text = n.text ?? (n.artist ? `${n.artist} - ${title}` : title), key = `${n.uid ?? n.startedAt ?? ''}|${text}`
    if ((again || streamed.get(stationId) !== key) && nodeOnline(st.node_id)) { streamed.set(stationId, key); await command(st.node_id, 'engine.meta', { stationId, artist: '', title: text }) }
  }
  const view = JSON.stringify(await onAir(stationId))
  if (told.get(stationId) !== view) { told.set(stationId, view); bus.emit('on-air', { stationId }) }
}

const item = (n: z.infer<typeof Item>, have: Set<string>) => ({
  kind: n.kind, artist: n.kind === 'song' || !n.text ? n.artist : null, title: n.kind === 'song' ? n.title ?? n.text : n.text ?? n.title, album: n.album, year: n.year, isrc: n.isrc, durationMs: n.durationMs,
  startsAt: n.startedAt ?? n.startsAt, artworkUrl: n.image && have.has(n.image) ? imageUrl(n.image) : n.imageUrl,
})
const show = (x: z.infer<typeof Show> | null, have: Set<string>) => x && ({ ...x, image: undefined, imageUrl: x.image && have.has(x.image) ? imageUrl(x.image) : null, presenters: x.presenters.map(p => ({ name: p.name, role: p.role, imageUrl: p.image && have.has(p.image) ? imageUrl(p.image) : null })) })

/** Everything listeners, apps and the DAB+ side may read. */
export async function onAir(stationId: string) {
  const l = current.get(stationId), st = await one('select id, node_id from stations where id=$1', [stationId])
  if (!l || !st || !heard(st, l)) return null
  const d = l.state, have = await known(imagesOf(d))
  return {
    now: d.now?.public ? item(d.now, have) : null, next: d.next.filter(n => n.public).map(n => item(n, have)), show: show(d.show, have), showNext: show(d.showNext, have), dls: d.dls, rds: d.rds, weather: d.weather,
    slide: d.slide?.image && have.has(d.slide.image) ? { imageUrl: imageUrl(d.slide.image)!, url: d.slide.url, kind: d.slide.kind } : null,
    station: d.station && { ...d.station, logo: undefined, logoUrl: d.station.logo && have.has(d.station.logo) ? imageUrl(d.station.logo) : null },
  }
}

/** The file format of ODR-PadEnc, so a DAB+ encoder can read it as it is. */
export function dlsFile(d: NonNullable<State['dls']>): string {
  const tags = d.tags.map(t => `DL_PLUS_TAG=${t.type} ${t.start} ${t.length - 1}\n`).join('')
  return `${tags ? `##### parameters { #####\nDL_PLUS=1\nDL_PLUS_ITEM_TOGGLE=${+d.toggle}\nDL_PLUS_ITEM_RUNNING=${+d.running}\n${tags}##### parameters } #####\n` : ''}${d.text.replace(/[\r\n]+/g, ' ')}\n`
}

// ---- pictures ------------------------------------------------------------------------------------
export const imagePath = (sha: string) => `${env.dataDir}/images/${sha.slice(0, 2)}/${sha}`
function imageType(b: Buffer): string | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png'
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}
export async function storeImage(sha: string, body: Buffer): Promise<void> {
  const type = imageType(body)
  if (!type) throw invalid('image', 'unsupported_type', 'Send JPEG, PNG or WebP')
  if (createHash('sha256').update(body).digest('hex') !== sha) throw invalid('sha256', 'mismatch', 'The picture does not match its fingerprint')
  const path = imagePath(sha), tmp = `${path}.${randomUUID()}`
  await mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true })
  await writeFile(tmp, body)
  await rename(tmp, path)
  await q('insert into playout_images(sha256,content_type,size_bytes) values ($1,$2,$3) on conflict (sha256) do update set last_used_at=now()', [sha, type, body.length])
}
export async function cleanPlayout(days: number): Promise<void> {
  for (const r of await q("delete from playout_images where last_used_at < now()-$1::interval and not exists (select 1 from stations where data->>'logoImage'=sha256) and not exists (select 1 from media_files where meta->>'artworkImage'=sha256) returning sha256", [`${days} days`])) await rm(imagePath(r.sha256), { force: true })
  await q('delete from as_run where started_at < now()-$1::interval', [`${days} days`])
}

// ---- universal address ---------------------------------------------------------------------------
/** Czech programs still send windows-1250; anything that is not valid UTF-8 is read that way. */
export function decodeForm(raw: string): Record<string, string> {
  const dec = (v: string) => {
    const b = Buffer.from(v.replaceAll('+', ' ').replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), /[^\x00-\xff]/.test(v) ? 'utf8' : 'latin1')
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b) } catch { return new TextDecoder('windows-1250').decode(b) }
  }
  return Object.fromEntries(raw.split('&').filter(Boolean).map(p => { const i = p.indexOf('='); return i < 0 ? [dec(p), ''] : [dec(p.slice(0, i)), dec(p.slice(i + 1))] }))
}
const seconds = (v: string) => /^\d+(:\d{1,2}){1,2}$/.test(v) ? v.split(':').reduce((a, x) => a * 60 + Number(x), 0) : /^\d+([.,]\d+)?$/.test(v) ? Number(v.replace(',', '.')) : null
/** Field names as the common programs call them. */
export function fromFields(f: Record<string, unknown>): State {
  const low = new Map(Object.entries(f).map(([k, v]) => [k.toLowerCase(), v == null || typeof v === 'object' ? '' : String(v).trim()]))
  const get = (...k: string[]) => k.map(x => low.get(x)).find(Boolean) ?? null
  let artist = get('artist', 'interpret', 'performer'), title = get('title', 'track', 'name')
  const song = get('song', 'text', 'nowplaying')
  if (!title && song) { const i = song.indexOf(' - '); if (i > 0 && !artist) { artist = song.slice(0, i); title = song.slice(i + 3) } else title = song }
  if (!title) throw invalid('title', 'required', 'Send title, or song as "Artist - Title"')
  const ms = get('durationms', 'duration_ms', 'length_ms'), sec = get('duration', 'length', 'duration_s'), at = get('startedat', 'started_at'), next = get('next')
  const year = Number(get('year')), dls = get('dls', 'rt')
  return State.parse({
    now: { kind: (get('kind', 'type') ?? 'song').toLowerCase(), artist: artist?.slice(0, 300), title: title.slice(0, 500), album: get('album')?.slice(0, 300), year: Number.isInteger(year) && year > 0 ? year : null, isrc: get('isrc')?.slice(0, 20),
      durationMs: ms && /^\d{1,9}$/.test(ms) ? Number(ms) : sec && seconds(sec) !== null ? Math.min(1e9, Math.round(seconds(sec)! * 1000)) : null,
      startedAt: at && !isNaN(Date.parse(at)) ? new Date(at).toISOString() : new Date().toISOString(), imageUrl: get('cover', 'artwork', 'artworkurl', 'image', 'picture') },
    next: next ? [{ title: next.slice(0, 500) }] : [], dls: dls ? { text: [...dls].slice(0, 128).join('') } : null,
  })
}
