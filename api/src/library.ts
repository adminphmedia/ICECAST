import { readFile } from 'node:fs/promises'
import { parseFile } from 'music-metadata'
import { q, one, type Row } from './db.ts'
import { nodeOnline } from './live.ts'
import { command, waitCommand } from './live.ts'
import { mediaPath } from './media.ts'
import { playlistTracks, touchNode } from './compile.ts'
import { env } from './env.ts'
import { imagePath } from './playout.ts'

export type SongMeta = {
  artist: string | null; title: string | null; album: string | null; genre: string | null; year: number | null; isrc: string | null; composer: string | null; publisher: string | null; seconds: number | null
  category: string | null; folder: string; cueIn: number | null; cueOut: number | null; gainDb: number; weight: number; lufs: number | null; hasArtwork: boolean; onDemand: boolean; custom: Record<string, string>
  /** Seconds; null = the way the station does it. `overlap` = how long before the end of this song the next one begins. */
  fadeIn: number | null; fadeOut: number | null; overlap: number | null
}
const none: SongMeta = { artist: null, title: null, album: null, genre: null, year: null, isrc: null, composer: null, publisher: null, seconds: null, category: null, folder: '', cueIn: null, cueOut: null, gainDb: 0, weight: 1, lufs: null, hasArtwork: false, onDemand: false, custom: {}, fadeIn: null, fadeOut: null, overlap: null }
const PRIVATE = ['artworkImage', 'embeddedArtwork']
export const songView = (m: Row) => ({ id: m.id, name: m.name, sizeBytes: m.size_bytes, createdAt: m.created_at, ...none, ...Object.fromEntries(Object.entries(m.meta).filter(([k]) => !PRIVATE.includes(k))), title: m.meta.title ?? m.name.replace(/\.[^.]+$/, ''), /** true = a picture uploaded here, not the one in the file. */ ownArtwork: !!m.meta.artworkImage })
/** Pictures are kept by players for a week, so another picture needs another address. */
export const artworkUrl = (slug: string, m: Row): string | null => m.meta.hasArtwork ? `${env.publicUrl}/api/v1/public/stations/${slug}/artwork/${m.id}${m.meta.artworkImage ? `?v=${m.meta.artworkImage.slice(0, 10)}` : ''}` : null

/** Reads the tags of a new file. A file without them is named "Artist - Title" more often than not. */
export async function readTags(m: Row, folder = '', category: string | null = null): Promise<Row> {
  const meta: SongMeta = { ...none, folder, category }
  try {
    const t = await parseFile(mediaPath(m.id), { duration: true }), c = t.common
    Object.assign(meta, { artist: c.artist ?? null, title: c.title ?? null, album: c.album ?? null, genre: c.genres?.[0] ?? null, year: c.year ?? null, isrc: c.isrcs?.[0] ?? null, composer: c.composers?.join(', ') ?? null, publisher: c.labels?.[0] ?? null, seconds: t.format.duration ? Math.round(t.format.duration * 100) / 100 : null, hasArtwork: !!c.picture?.length })
  } catch { /* unreadable tags do not make the file unusable */ }
  const n = /^(?:\d+[ ._-]+)?(.+?)\s+[-–]\s+(.+?)\.[^.]+$/.exec(m.name)
  if (!meta.title && n) { meta.artist ??= n[1]!; meta.title = n[2]! }
  return (await one('update media_files set meta=$2 where id=$1 returning *', [m.id, JSON.stringify(meta)]))!
}
export async function artworkOf(m: Row): Promise<{ data: Uint8Array; type: string } | null> {
  if (!m.meta?.hasArtwork) return null
  if (m.meta.artworkImage) { const i = await one('select content_type from playout_images where sha256=$1', [m.meta.artworkImage]), data = i && await readFile(imagePath(m.meta.artworkImage)).catch(() => null); if (data) return { data, type: i!.content_type } }
  const p = (await parseFile(mediaPath(m.id), { duration: false }).catch(() => null))?.common.picture?.[0]
  return p && /^image\/(jpeg|png|webp|gif)$/.test(p.format) ? { data: p.data, type: p.format } : null
}

/** Length, loudness and silence at the ends are measured by the node, which has FFmpeg. */
/** `fetch`: the server takes the file from here, also when it does not have it yet. */
export async function analyse(st: Row, m: Row, fetch = false): Promise<{ points: number[] } & Row> {
  const c = await waitCommand(await command(st.node_id, 'media.analyse', { stationId: st.id, fileId: m.id, ...(fetch ? { sha256: m.sha256, ext: `.${m.name.split('.').pop()!.toLowerCase()}` } : {}) }), 60_000)
  if (c?.status !== 'done') throw new Error(c?.error ?? 'The server did not answer')
  const r = c.result as { seconds: number; lufs: number | null; cueIn: number; cueOut: number; loudEnd?: number; points: number[] }
  const cur = (await one('select meta from media_files where id=$1', [m.id]))?.meta ?? {}
  // Songs are brought to one level when they are played, the file itself stays as it is.
  const gain = r.lufs === null ? 0 : Math.max(-12, Math.min(9, Math.round((-16 - r.lufs) * 10) / 10))
  const meta = { ...cur, seconds: r.seconds, lufs: r.lufs, ...(cur.measured ? {} : { cueIn: cur.cueIn ?? (r.cueIn > 0.1 ? r.cueIn : null), cueOut: cur.cueOut ?? (r.cueOut < r.seconds - 0.2 ? r.cueOut : null), gainDb: cur.gainDb || gain }), loudEnd: r.loudEnd ?? null, measured: true, failed: undefined, points: r.points }
  await q('update media_files set meta=$2 where id=$1', [m.id, JSON.stringify(meta)])
  return meta
}
/** What the server says about a file that FFmpeg does not understand. */
export const DAMAGED = 'The file cannot be read'
/** New songs are measured one by one in the background. */
export async function measureNew(): Promise<void> {
  const list = await q("select m.*, s.node_id, s.id sid from media_files m join stations s on s.id=m.station_id where m.kind='music' and s.active and not (m.meta ? 'failed') and (not coalesce((m.meta->>'measured')::boolean,false) or not (m.meta ? 'loudEnd') and exists (select 1 from sources x where x.station_id=s.id and x.enabled and x.data->>'kind'='autodj' and x.data->'autodj'->>'transition'='smart')) order by (m.meta->>'measured') nulls first, m.created_at limit 20")
  const nodes = new Set<string>()
  for (const m of list) if (nodeOnline(m.node_id)) {
    try { await analyse({ id: m.sid, node_id: m.node_id }, m); nodes.add(m.node_id) } catch (e) {
      // The file may still be on its way to the server.
      if ((e as Error).message === DAMAGED || Date.now() - m.created_at.getTime() > 900e3) await q("update media_files set meta=meta||jsonb_build_object('failed',$2::text) where id=$1", [m.id, (e as Error).message])
    }
  }
  for (const n of nodes) await touchNode(n)
}
export async function storageUse(stationId: string): Promise<{ usedBytes: number; byKind: Record<string, number> }> {
  const r = await q("select kind, sum(size_bytes)::bigint b from media_files where station_id=$1 group by kind union all select 'archive', coalesce(sum(size_bytes),0)::bigint from archive_segments where station_id=$1 union all select 'clips', coalesce(sum(size_bytes),0)::bigint from clips where station_id=$1", [stationId])
  const byKind: Record<string, number> = Object.fromEntries(r.map(x => [x.kind as string, Number(x.b)]))
  return { usedBytes: Object.values(byKind).reduce((a, b) => a + b, 0), byKind }
}

/** M3U and PLS name files; they are found in the library by the file name, or by "artist - title". */
export function readList(text: string): { path: string; label: string | null }[] {
  const out: { path: string; label: string | null }[] = []
  if (/^\s*\[playlist\]/i.test(text)) {
    const f = new Map<string, string>()
    for (const l of text.split(/\r?\n/)) { const m = /^\s*(File|Title)(\d+)\s*=\s*(.*)$/i.exec(l); if (m) f.set(`${m[1]!.toLowerCase()}${m[2]}`, m[3]!.trim()) }
    for (const [k, v] of f) if (k.startsWith('file')) out.push({ path: v, label: f.get(`title${k.slice(4)}`) ?? null })
    return out
  }
  let label: string | null = null
  for (const l of text.replace(/^\uFEFF/, '').split(/\r?\n/).map(x => x.trim())) {
    if (l.startsWith('#EXTINF')) label = l.slice(l.indexOf(',') + 1).trim() || null
    else if (l && !l.startsWith('#')) { out.push({ path: l, label }); label = null }
  }
  return out
}
const key = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
export function matchList(list: { path: string; label: string | null }[], songs: Row[]): { ids: string[]; missing: string[] } {
  const byName = new Map(songs.map(s => [key(s.name.replace(/\.[^.]+$/, '')), s.id])), byTitle = new Map(songs.map(s => [key(`${s.meta.artist ?? ''} ${s.meta.title ?? ''}`), s.id])), ids: string[] = [], missing: string[] = []
  for (const x of list) {
    let file = x.path
    try { file = decodeURIComponent(x.path) } catch { /* a percent sign in the name */ }
    const id = byName.get(key(file.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, ''))) ?? (x.label ? byTitle.get(key(x.label)) : undefined)
    if (id) ids.push(id); else missing.push(x.label ?? file)
  }
  return { ids, missing }
}
/** Songs that are in the library more than once: the same file, or the same artist and title. */
export function duplicates(songs: Row[]): { reason: 'file' | 'title'; songs: Row[] }[] {
  const files = [...Map.groupBy(songs, s => s.sha256 as string).values()].filter(l => l.length > 1), same = new Set(files.map(l => l.map(s => s.id).sort().join()))
  const titled = [...Map.groupBy(songs.filter(s => s.meta.artist && s.meta.title), s => `${key(s.meta.artist)}|${key(s.meta.title)}`)].filter(([k, l]) => !k.startsWith('|') && !k.endsWith('|') && l.length > 1).map(([, l]) => l)
  return [...files.map(l => ({ reason: 'file' as const, songs: l })), ...titled.filter(l => !same.has(l.map(s => s.id).sort().join())).map(l => ({ reason: 'title' as const, songs: l }))]
}
/** What needs attention in a library. Songs taken by a category or a folder of a playlist count as assigned. */
export function review(songs: Row[], playlists: Row[]) {
  const used = new Set(playlists.flatMap(p => playlistTracks(p, songs, playlists).map(m => m.id)))
  return { duplicates: duplicates(songs), unassigned: songs.filter(s => !used.has(s.id)), unreadable: songs.filter(s => s.meta.failed) }
}
export const fileText = (id: string) => readFile(mediaPath(id), 'utf8')
