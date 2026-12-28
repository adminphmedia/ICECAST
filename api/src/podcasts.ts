import { q, one, type Row } from './db.ts'
import { createReadStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { type IAudioMetadata, parseFile } from 'music-metadata'
import { cut, deleteClips, MIME, storeClip, waitClip } from './clips.ts'
import { ApiError, invalid } from './errors.ts'
import { mediaPath, storeMedia } from './media.ts'
import { env } from './env.ts'
import { emit } from './integrations.ts'
import { command, nodeOnline, waitCommand } from './live.ts'
import { programmeOf } from './routes/programme.ts'

export type Podcast = { title: string; description: string; author: string; email: string | null; language: 'cs' | 'en'; category: string; explicit: boolean; artworkUrl: string | null; website: string | null; autoPublish: boolean; keepEpisodes: number | null; public: boolean; rightsConfirmed: boolean }
export type Chapter = { start: number; title: string }

/** A finished programme becomes an episode: cut out of the archive and, when the podcast says so, published at once. */
export async function autoEpisodes(): Promise<void> {
  const now = Date.now()
  for (const st of await q("select distinct s.* from stations s join programmes p on p.station_id=s.id where p.data->>'podcastId' is not null and s.active")) {
    if (!nodeOnline(st.node_id)) continue
    for (const o of await programmeOf(st, new Date(now - 26 * 3600e3), new Date(now))) {
      // The last segment is closed a few minutes after the end.
      const wait = ((st.recording?.segmentMinutes ?? 10) + 2) * 60e3
      if (!o.podcastId || o.to.getTime() + wait > now || !st.recording?.enabled) continue
      const p = await one('select * from podcasts where id=$1 and station_id=$2', [o.podcastId, st.id]), key = `${o.programmeId}|${o.date}`
      if (!p || await one('select 1 from episodes where podcast_id=$1 and occurrence=$2', [p.id, key])) continue
      const day = new Intl.DateTimeFormat(p.data.language === 'cs' ? 'cs-CZ' : 'en-GB', { timeZone: st.data.timezone || 'Europe/Prague', dateStyle: 'long' }).format(o.from)
      const e = (await one("insert into episodes(podcast_id,occurrence,status,title,data) values ($1,$2,'preparing',$3,$4) returning *", [p.id, key, `${o.title} – ${day}`, JSON.stringify({ description: o.description ?? '', recordedAt: o.from.toISOString(), seconds: (o.to.getTime() - o.from.getTime()) / 1000 })]))!
      await prepare(st, p, e, (await one('select data from programmes where id=$1', [o.programmeId]))?.data.recordInput ? 'input' : 'output', o.from, o.to).catch(async err => q("update episodes set status='failed', data=data||jsonb_build_object('error',$2::text) where id=$1", [e.id, (err as Error).message]))
    }
  }
  for (const p of await q("select id, (data->>'keepEpisodes')::int keep from podcasts where data->>'keepEpisodes' is not null")) for (const e of await q("select id, clip_id from episodes where podcast_id=$1 and occurrence is not null and status<>'deleted' order by coalesce(published_at,created_at) desc offset $2", [p.id, p.keep])) await removeEpisode(e)
}
/** The row stays for some time, so that a deleted episode of today is not made again. */
export async function removeEpisode(e: Row): Promise<void> {
  await q("update episodes set status='deleted', clip_id=null where id=$1", [e.id])
  if (e.clip_id) await deleteClips('id=$1', [e.clip_id])
  await q("delete from episodes where status='deleted' and created_at<now()-interval '3 days'")
}
export async function prepare(st: Row, p: Row, e: Row, point: string, from: Date, to: Date): Promise<void> {
  const c = await cut({ station: st, kind: 'podcast', point, from, to, format: 'mp3', name: e.title, createdBy: 'podcast', expiresAt: null })
  await q('update episodes set clip_id=$2 where id=$1', [e.id, c.id])
  void waitClip(c.id, 1800e3).then(async r => {
    const chapters = (await q("select time, artist, title from tracks where station_id=$1 and time>=$2 and time<$3 order by time", [st.id, from, to])).map(t => ({ start: Math.round((t.time.getTime() - from.getTime()) / 1000), title: t.artist ? `${t.artist} – ${t.title}` : t.title }))
    const ok = r.status === 'ready', open = ok && p.data.autoPublish && p.data.rightsConfirmed
    await q("update episodes set status=$2, published_at=case when $2='published' then now() end, data=data||$3::jsonb where id=$1", [e.id, !ok ? 'failed' : open ? 'published' : 'draft', JSON.stringify(ok ? { chapters } : { error: r.error ?? 'The recording could not be prepared' })])
    if (open) await emit('episode-published', st.id, { title: e.title, programme: p.data.title })
  }).catch(err => q("update episodes set status='failed', data=data||jsonb_build_object('error',$2::text) where id=$1", [e.id, (err as Error).message]).catch(() => {}))
}
/** Planned episodes whose time has come. Without the confirmed rights they keep waiting. */
export async function publishPlanned(): Promise<void> {
  for (const e of await q("update episodes e set status='published', published_at=(e.data->>'publishAt')::timestamptz from podcasts p where p.id=e.podcast_id and e.status='scheduled' and (e.data->>'publishAt')::timestamptz<=now() and (p.data->>'rightsConfirmed')::boolean returning e.title, p.station_id, p.data")) await emit('episode-published', e.station_id, { title: e.title, programme: e.data.title })
}
const AS_IT_IS: Record<string, string> = { mp3: 'mp3', m4a: 'm4a' }
/** An episode finished elsewhere. MP3 and M4A stay as they are, the rest is converted by the server that has FFmpeg. */
export async function uploadEpisode(st: Row, p: Row, title: string, file: Parameters<typeof storeMedia>[0]): Promise<Row> {
  const m = await storeMedia(file, 'episode', st.id), ext = m.name.split('.').pop()!.toLowerCase(), t = await parseFile(mediaPath(m.id), { duration: true }).catch(() => null)
  const gone = async () => { await q('delete from media_files where id=$1', [m.id]); await rm(mediaPath(m.id), { force: true }) }
  try {
    const plain = AS_IT_IS[ext], seconds = t?.format.duration ? Math.round(t.format.duration) : null
    if (plain && !seconds) throw invalid('file', 'not_audio', 'This is not an audio file')
    if (!plain && !nodeOnline(st.node_id)) throw new ApiError(502, 'node_offline', 'The server that converts the file is offline. Upload MP3 or M4A')
    const c = (await one("insert into clips(station_id,kind,name,format,created_by) values ($1,'podcast',$2,$3,'podcast') returning *", [st.id, title, plain ? 'original' : 'mp3']))!
    const data = { description: t?.common.description?.[0] ?? '', uploaded: true, seconds, chapters: (t?.native ? chaptersOf(t) : []) }
    const e = (await one("insert into episodes(podcast_id,status,title,clip_id,data) values ($1,'preparing',$2,$3,$4) returning *", [p.id, title, c.id, JSON.stringify(data)]))!
    if (plain) { await storeClip(c.id, createReadStream(mediaPath(m.id)), plain); await gone(); return (await one("update episodes set status='draft' where id=$1 returning *", [e.id]))! }
    void (async () => {
      const r = await waitCommand(await command(st.node_id, 'archive.convert', { clipId: c.id, stationId: st.id, fileId: m.id }), 3600e3)
      const ok = r?.status === 'done' && !!await one("select 1 from clips where id=$1 and status='ready'", [c.id])
      await q("update episodes set status=$2, data=data||$3::jsonb where id=$1 and status='preparing'", [e.id, ok ? 'draft' : 'failed', JSON.stringify(ok ? { seconds: Math.round((r!.result as { seconds: number }).seconds) } : { error: r?.error ?? 'The file could not be converted' })])
      if (!ok) await deleteClips('id=$1', [c.id])
    })().catch(() => {}).finally(() => void gone().catch(() => {}))
    return e
  } catch (err) { await gone(); throw err }
}
/** After a restart of this program nobody waits for the conversion any more. */
export async function resetUploads(): Promise<void> {
  await q("update episodes set status='failed', data=data||jsonb_build_object('error','The preparation was interrupted. Upload the file again.') where status='preparing' and data ? 'uploaded'")
  for (const m of await q("delete from media_files where kind='episode' returning id")) await rm(mediaPath(m.id), { force: true })
}
const chaptersOf = (t: IAudioMetadata): Chapter[] => (t.format.chapters ?? []).filter(c => c.title && Number.isFinite(c.start)).map(c => ({ start: Math.round((c as { start: number }).start / (c.timeScale || 1000)), title: c.title.slice(0, 300) }))
export const episodeView = (e: Row) => ({ id: e.id as string, podcastId: e.podcast_id as string, title: e.title as string, status: e.status as string, description: (e.data.description ?? '') as string, seconds: (e.data.seconds ?? null) as number | null, recordedAt: e.data.recordedAt ?? null, publishedAt: e.published_at, chapters: (e.data.chapters ?? []) as Chapter[], artworkUrl: (e.data.artworkUrl ?? null) as string | null, downloads: Number(e.downloads), /** For a planned episode: when it comes out. */ publishAt: (e.status === 'scheduled' ? e.data.publishAt ?? null : null) as string | null, season: (e.data.season ?? null) as number | null, episode: (e.data.episode ?? null) as number | null, episodeType: (e.data.episodeType ?? 'full') as 'full' | 'trailer' | 'bonus', uploaded: !!e.data.uploaded, error: (e.data.error ?? null) as string | null, clipId: e.clip_id as string | null })
export const podcastView = (p: Row) => ({ id: p.id as string, slug: p.slug as string, ...(p.data as Podcast), feedUrl: `${env.publicUrl}/podcasts/${p.slug}/feed.xml`, pageUrl: `${env.publicUrl}/podcasts/${p.slug}` })

const x = (s: string) => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const long = (s: number) => [Math.floor(s / 3600), Math.floor(s / 60) % 60, Math.floor(s) % 60].map(n => String(n).padStart(2, '0')).join(':')
export function feed(p: Row, episodes: Row[]): string {
  const d = p.data as Podcast, base = `${env.publicUrl}/podcasts/${p.slug}`
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:psc="http://podlove.org/simple-chapters"><channel>
<title>${x(d.title)}</title><link>${x(d.website ?? base)}</link><atom:link href="${x(base)}/feed.xml" rel="self" type="application/rss+xml"/><language>${d.language}</language><description>${x(d.description || d.title)}</description>
<itunes:author>${x(d.author)}</itunes:author><itunes:explicit>${d.explicit}</itunes:explicit><itunes:category text="${x(d.category)}"/>${d.artworkUrl ? `<itunes:image href="${x(d.artworkUrl)}"/>` : ''}${d.email ? `<itunes:owner><itunes:name>${x(d.author)}</itunes:name><itunes:email>${x(d.email)}</itunes:email></itunes:owner>` : ''}<podcast:guid>${p.id}</podcast:guid>
${episodes.map(e => { const v = episodeView(e); return `<item><title>${x(v.title)}</title><guid isPermaLink="false">${v.id}</guid><pubDate>${new Date(v.publishedAt).toUTCString()}</pubDate><description>${x(v.description || v.title)}</description><enclosure url="${x(base)}/${v.id}.${e.ext}" length="${e.size_bytes}" type="${MIME[e.ext] ?? 'audio/mpeg'}"/>${v.season ? `<itunes:season>${v.season}</itunes:season>` : ''}${v.episode ? `<itunes:episode>${v.episode}</itunes:episode>` : ''}<itunes:episodeType>${v.episodeType}</itunes:episodeType>${v.seconds ? `<itunes:duration>${long(v.seconds)}</itunes:duration>` : ''}${v.artworkUrl ? `<itunes:image href="${x(v.artworkUrl)}"/>` : ''}${v.chapters.length ? `<podcast:chapters url="${x(base)}/${v.id}/chapters.json" type="application/json+chapters"/><psc:chapters version="1.2">${v.chapters.map(c => `<psc:chapter start="${long(c.start)}" title="${x(c.title)}"/>`).join('')}</psc:chapters>` : ''}</item>` }).join('\n')}
</channel></rss>`
}
