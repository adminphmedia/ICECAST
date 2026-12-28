// What came with 0.7.0: recordings of presenters, groups of playlists, transitions of songs, checks of the library, pictures, uploaded episodes, songs in the web studio, a forgotten password.
// The parts run at the same time: node additions.ts [recording] [groups] [transitions] [library] [podcast] [studio] [password]
import { api, API, check, finish, ICE, Listener, runs, setToken, sleep, studio, until } from './lib.ts'
import { execFileSync } from 'node:child_process'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const x = Date.now().toString(36), P = Object.fromEntries((await api('GET', '/encoder-profiles')).map((p: any) => [p.name, p.id]))
const parts = process.argv.slice(2), want = (p: string) => !parts.length || parts.includes(p)
const make = (args: string[]) => new Uint8Array(execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'error', ...args, '-'], { maxBuffer: 1e9 }))
const tone = (hz: number, sec: number, artist = '', title = '', filter = 'anull') => make(['-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=44100:duration=${sec},volume=2,${filter}`, '-ac', '2', '-metadata', `artist=${artist}`, '-metadata', `title=${title}`, '-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3'])
const station = async (name: string) => { const st = await api('POST', '/stations', { name: `${name} ${x}`, slug: `${name.toLowerCase()}-${x}`, timezone: 'Europe/Prague' }), S = `/stations/${st.id}`; return { st, S, slug: st.slug as string, up: (b: Uint8Array, file: string, folder = '') => send(`${S}/library?folder=${encodeURIComponent(folder)}`, b, file), end: async () => { if (!process.env.KEEP) await api('DELETE', S) } } }
const send = (path: string, b: Uint8Array, name: string, type = 'application/octet-stream', o = {}) => { const f = new FormData(); f.append('file', new Blob([b as never], { type }), name); return api('POST', path, f, o) }
const get = async (url: string, headers: Record<string, string> = {}) => { const r = await fetch(url.startsWith('/') ? API + url : url, { headers }); return { status: r.status, type: r.headers.get('content-type'), headers: r.headers, body: Buffer.from(await r.arrayBuffer()) } }
const heard = (b: Buffer) => { const l = new Listener('http://127.0.0.1:1/'); l.chunks = [b]; return l.tones() }
const output = (t: { S: string; slug: string }) => api('POST', `${t.S}/outputs`, { name: 'mp3', type: 'icecast', mountName: `/${t.slug}.mp3`, profileId: P['MP3 128 stereo'], delaySeconds: 0 })
const online = (t: { st: any; S: string }) => until(`${t.st.name} is on air`, 90_000, async () => (await api('GET', t.S)).live.status === 'online')

async function recording() {
  const t = await station('Zaznam'), dj = await api('POST', `${t.S}/djs`, { name: 'Jana Nová', record: true }), off = await api('POST', `${t.S}/djs`, { name: 'Bez záznamu' })
  check('a new presenter keeps recordings for 90 days and may use the songs', dj.keepDays === 90 && dj.library && dj.record && !off.record, dj)
  await output(t); const enc = (d: any) => `icecast://${d.username}:${d.password}@127.0.0.1:8000${d.mountName}`
  await until('the presenter has a mount', 40_000, async () => { const n = (await api('GET', '/nodes'))[0]; return n.appliedRevision === n.desiredRevision })
  await sleep(2000)
  let stop = studio('ad-r1', 1000, enc(dj)); const stop2 = studio('ad-r2', 700, enc(off)); await sleep(14_000); stop(); stop2()
  await sleep(9000); stop = studio('ad-r1', 1300, enc(dj), ['-c:a', 'libopus', '-b:a', '96k', '-content_type', 'audio/ogg', '-f', 'ogg']); await sleep(12_000); stop()
  const l = await until('two entries are two recordings', 60_000, async () => { const r = await api('GET', `${t.S}/dj-recordings`); return r.total === 2 && r.items }); if (!l) return t.end()
  const [second, first] = l as any[], a = await get(first.url), b = await get(second.url)
  console.log('    ', first.name, first.seconds, runs(heard(a.body)), '|', second.format, second.seconds, runs(heard(b.body)))
  check('the recording holds the voice of the presenter', first.format === 'mp3' && first.seconds >= 9 && first.seconds < 25 && heard(a.body).filter(h => Math.abs(h - 1000) < 25).length >= 8 && a.type === 'audio/mpeg')
  check('Opus from a browser is kept as it is', second.format === 'ogg' && heard(b.body).filter(h => Math.abs(h - 1300) < 25).length >= 7)
  check('it is kept for the chosen time', Math.abs(Date.parse(first.expiresAt) - Date.now() - 90 * 86400e3) < 600e3, first.expiresAt)
  const s = (await api('GET', `${t.S}/dj-sessions`)).items; check('entries point at their recordings', s.filter((i: any) => i.djId === dj.id).every((i: any) => i.recordings.length === 1 && i.recorded) && s.filter((i: any) => i.djId === off.id).every((i: any) => !i.recordings.length), s.map((i: any) => [i.name, i.recordings.length]))
  await api('PUT', `${t.S}/djs/${dj.id}`, { name: 'Jana Nová', record: true }); check('an older interface does not change what it does not know', (await api('GET', `${t.S}/djs`)).find((d: any) => d.id === dj.id).library === true)
  await api('PUT', `${t.S}/djs/${dj.id}`, { name: 'Jana Nová', record: false, keepDays: null }); check('for ever', (await api('GET', `${t.S}/dj-recordings?djId=${dj.id}`)).items.every((i: any) => i.expiresAt === null))
  await api('DELETE', `${t.S}/dj-recordings/${first.id}`); check('deleted', (await api('GET', `${t.S}/dj-recordings`)).total === 1 && (await get(first.url)).status === 404)
  await t.end()
}

async function groups() {
  const t = await station('Skupiny'), ids: Record<string, string[]> = {}
  for (const [k, hz] of [['nove', 400], ['hity', 600], ['starsi', 800]] as const) { ids[k] = []; for (let i = 0; i < 3; i++) ids[k].push((await t.up(tone(hz, 6 + i * 0.1, `${k} ${i}`, `${k} ${i}`), `${k}${i}.mp3`)).id) }
  const list = async (name: string, o: object) => api('POST', `${t.S}/playlists`, { name, kind: 'plan', order: 'sequential', ...o })
  const n = await list('Nové', { fileIds: ids.nove }), h = await list('Hity', { fileIds: ids.hity }), s = await list('Starší', { fileIds: ids.starsi })
  const g = await list('Pořadí', { kind: 'rotation', members: [{ playlistId: n.id, songs: 2 }, { playlistId: h.id, songs: 1 }, { playlistId: s.id }] })
  check('a group has the songs of its playlists', g.trackCount === 9 && g.members.length === 3 && n.members.length === 0, g)
  await api('PUT', `${t.S}/playlists/${n.id}`, { ...n, members: [{ playlistId: g.id, songs: 1 }] }, { status: 400 }); await api('PUT', `${t.S}/playlists/${g.id}`, { ...g, members: [{ playlistId: g.id, songs: 1 }] }, { status: 400 }); check('a group must not contain itself', true)
  await api('DELETE', `${t.S}/playlists/${h.id}`, undefined, { status: 409 }); check('a playlist used by a group cannot be deleted', true)
  await api('POST', `${t.S}/library/bulk`, { ids: ids.nove, addToPlaylistId: g.id }, { status: 400 })
  const { members: _m, ...old } = g; check('an older interface keeps the group', (await api('PUT', `${t.S}/playlists/${g.id}`, { ...old, name: 'Pořadí hodiny' })).members.length === 3)
  await api('POST', `${t.S}/sources`, { name: 'AutoDJ', kind: 'autodj', autodj: { crossfadeSeconds: 0, artistMinutes: 0, titleMinutes: 0 } }); await output(t); await online(t)
  const kind = (id: string) => Object.keys(ids).find(k => ids[k]!.includes(id))!, pv = (await api('GET', `${t.S}/queue/preview?count=12`)).items
  // The preview goes on after the song that plays now.
  const order = pv.map((i: any) => kind(i.trackId)[0]).join(''); check('the exact order: two new, a hit, an older one', 'nnhsnnhsnnhsnnhsnnhs'.includes(order), order)
  check('songs know their group and playlist', pv.every((i: any) => i.playlistId === g.id && [n.id, h.id, s.id].includes(i.memberId) && !('undo' in i)))
  const l = new Listener(`${ICE}/${t.slug}.mp3`); await sleep(42_000); l.close()
  const r = runs(l.tones().map(h => Math.round(h / 200) * 200).filter((h, i, a) => h === a[i - 1] || h === a[i + 1])).split(' ').map(v => v.split('×')); console.log('    ', r.map(v => v.join('×')).join(' '))
  const mid = r.slice(1, -1); check('and on air', mid.length >= 3 && mid.every(([hz], i) => { const next = mid[i + 1]?.[0]; return !next || ({ 400: '600', 600: '800', 800: '400' } as Record<string, string>)[hz!] === next }) && mid.filter(v => v[0] === '400').every(v => Number(v[1]) >= 11), mid)
  await t.end()
}

async function transitions() {
  const t = await station('Prechody'), a = await t.up(tone(400, 20, 'Konec', 'Dlouhý'), 'a.mp3'), b = await t.up(tone(1500, 20, 'Zacatek', 'Druhá'), 'b.mp3'), fade = await t.up(tone(700, 20, 'Tichne', 'Třetí', 'afade=t=out:st=10:d=10:curve=tri'), 'c.mp3')
  await api('PUT', `${t.S}/library/${a.id}`, { overlap: 16 }, { status: 400 }); const p = await api('PUT', `${t.S}/library/${a.id}`, { overlap: 6, fadeOut: 0 }); check('own transition is stored', p.overlap === 6 && p.fadeOut === 0 && p.fadeIn === null)
  await api('PUT', `${t.S}/library/${b.id}`, { fadeIn: 4 })
  const src = await api('POST', `${t.S}/sources`, { name: 'AutoDJ', kind: 'autodj', autodj: { crossfadeSeconds: 2, artistMinutes: 0, titleMinutes: 0 } }), pl = await api('POST', `${t.S}/playlists`, { name: 'Vše', order: 'sequential', fileIds: [a.id, b.id] }); await output(t); await online(t)
  /** Strength of a frequency in tenths of a second. */
  const level = (pcm: Buffer, hz: number) => { const out: number[] = [], w = 800; for (let o = 0; o + w * 2 <= pcm.length; o += w * 2) { let re = 0, im = 0; for (let i = 0; i < w; i++) { const v = pcm.readInt16LE(o + i * 2), c = 2 * Math.PI * hz * i / 8000; re += v * Math.cos(c); im += v * Math.sin(c) } out.push(Math.hypot(re, im) / w) } return out }
  const record = async (sec: number, both: [number, number], before = 0.5) => {
    const l = new Listener(`${ICE}/${t.slug}.mp3`); await sleep(sec * 1000); l.close()
    const pcm = execFileSync('docker', ['run', '--rm', '-i', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'quiet', '-i', '-', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { input: Buffer.concat(l.chunks), maxBuffer: 1e9 })
    const [one, two] = both.map(hz => level(pcm, hz)) as [number[], number[]], full = Math.max(...one)
    // From the moment the second one is heard to the moment the first one is gone.
    const from = two.findIndex((v, i) => v > full * 0.02 && i > 5 && one[i - 5]! > full * before && two[i - 5]! < full * 0.02), gone = one.findIndex((v, i) => i > from && v < full * 0.02)
    if (from < 0) console.log('    ', 'no transition was heard', ...[one, two].map(l => l.filter((_, i) => i % 5 === 0).map(v => Math.round(v / full * 20)).join(' ')))
    return { from, own: Math.round(Math.max(...two) / full * 10), seconds: from < 0 ? -1 : (gone - from) / 10, one: one.slice(from, gone).map(v => Math.round(v / full * 10)), two: two.slice(from, gone).map(v => Math.round(v / full * 10)) }
  }
  const r = await record(48, [400, 1500]); console.log('    ', JSON.stringify(r))
  check('the songs overlap for six seconds and the first one is not faded', Math.abs(r.seconds - 6) < 0.8 && r.one.slice(0, 50).every(v => v >= 8), r.seconds); check('the second one rises for four seconds', r.two[10]! < 5 && r.two[45]! >= 8)
  // Smart: the next song begins when the end gets quiet.
  await api('PUT', `${t.S}/playlists/${pl.id}`, { ...pl, fileIds: [fade.id, b.id] }); await api('PUT', `${t.S}/library/${b.id}`, { fadeIn: null })
  const { id: _i, ...body } = src; const put = await api('PUT', `${t.S}/sources/${src.id}`, { ...body, autodj: { crossfadeSeconds: 2, artistMinutes: 0, titleMinutes: 0, transition: 'smart' } }); check('smart transitions are on', put.autodj.transition === 'smart')
  check('an older interface leaves them on', (await api('PUT', `${t.S}/sources/${src.id}`, { ...body, autodj: { crossfadeSeconds: 2, artistMinutes: 0, titleMinutes: 0 } })).autodj.transition === 'smart')
  await until('the end of the song is measured', 60_000, async () => { const m = (await api('GET', `${t.S}/library`)).items.find((m: any) => m.id === fade.id); return m.loudEnd > 14 && m.loudEnd < 19 })
  // Another way of joining songs starts the engine of the station again.
  await until('the server has the new settings', 60_000, async () => { const n = (await api('GET', '/nodes'))[0]; return n.appliedRevision === n.desiredRevision }); await sleep(4000); await online(t); await sleep(3000)
  // The gain by loudness differs between the songs, so the second one is compared with its own full level.
  const q = await record(50, [700, 1500], 0.1); console.log('    ', JSON.stringify(q)); check('the next song begins when the end gets quiet', q.seconds > 1.5 && q.seconds < 6 && q.one[0]! <= 5 && q.two[5]! >= q.own - 1, q.seconds)
  await t.end()
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
async function library() {
  const t = await station('Knihovna'), one = tone(400, 5, 'Anna', 'Píseň'), a = await t.up(one, 'a.mp3'), same = await t.up(one, 'kopie.mp3'), other = await t.up(tone(500, 5, 'ANNA', 'Pisen'), 'jina.mp3'), lone = await t.up(tone(600, 5, 'Bára', 'Sama'), 'sama.mp3', 'Složka')
  const p = await api('POST', `${t.S}/playlists`, { name: 'P', fileIds: [same.id, a.id] }), dir = await api('POST', `${t.S}/playlists`, { name: 'F', folders: ['Složka'] })
  let c = await api('GET', `${t.S}/library/check`); check('duplicates, unassigned', c.counts.duplicates === 2 && c.duplicates[0].reason === 'file' && c.duplicates[0].songs.length === 2 && c.duplicates[1].reason === 'title' && c.duplicates[1].songs.length === 3 && c.counts.unassigned === 1 && c.unassigned[0].id === other.id && !c.unassigned[0].points, c.counts)
  check('the same as a filter of the library', (await api('GET', `${t.S}/library?check=unassigned`)).total === 1 && (await api('GET', `${t.S}/library?check=duplicates`)).total === 3)
  await api('POST', `${t.S}/library/merge`, { keepId: a.id, removeIds: [same.id, other.id] }); c = await api('GET', `${t.S}/library/check`)
  const after = (await api('GET', `${t.S}/playlists`)).find((l: any) => l.id === p.id); check('merged, the playlist keeps the song once', c.counts.duplicates === 0 && after.fileIds.join() === a.id && (await api('GET', `${t.S}/library`)).total === 2, after.fileIds)
  await api('DELETE', `${t.S}/playlists/${dir.id}`); check('without the folder playlist the song is unassigned', (await api('GET', `${t.S}/library/check`)).unassigned[0].id === lone.id)
  const bad = await t.up(new Uint8Array(Buffer.concat([Buffer.from('ID3'), Buffer.alloc(4000, 7)])), 'rozbita.mp3'); await sleep(3000); await api('POST', `${t.S}/library/${bad.id}/check`, undefined, { status: 409 })
  c = await api('GET', `${t.S}/library/check`); check('an unreadable song is listed with the reason', c.counts.unreadable === 1 && c.unreadable[0].id === bad.id && c.unreadable[0].error, c.unreadable)
  // pictures
  check('no picture at first', !a.hasArtwork); await send(`${t.S}/library/${a.id}/artwork`, png.subarray(0, 0), 'x.txt', 'text/plain', { status: 400 })
  const w = await send(`${t.S}/library/${a.id}/artwork`, png, 'obal.png', 'image/png'), g = await get(w.artworkUrl); check('own picture', w.ownArtwork && g.type === 'image/png' && g.body.equals(png) && /\?v=/.test(w.artworkUrl), w)
  const row = (await api('GET', `${t.S}/library?search=anna`)).items[0]; check('and in the list', row.artworkUrl === w.artworkUrl && row.ownArtwork && !('artworkImage' in row))
  const d = await api('DELETE', `${t.S}/library/${a.id}/artwork`); check('back to the file, which has none', !d.hasArtwork && d.artworkUrl === null && (await get(w.artworkUrl)).status === 404)
  await t.end()
}

async function podcast() {
  const t = await station('Podcast'), pod = await api('POST', `${t.S}/podcasts`, { slug: `pod-${x}`, title: 'Pořad', author: 'Rádio' }), E = `${t.S}/podcasts/${pod.id}/episodes`
  const mp3 = tone(440, 8), e = await send(`${E}/upload?title=${encodeURIComponent('Hotový díl')}`, mp3, 'dil.mp3'); check('an MP3 is a draft at once', e.status === 'draft' && e.uploaded && Math.abs(e.seconds - 8) <= 1, e)
  await send(`${E}/upload?title=X`, new Uint8Array(Buffer.from('not a sound at all, really')), 'x.mp3', undefined, { status: 400 })
  const wav = make(['-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=6', '-ac', '2', '-f', 'wav']), w = await send(`${E}/upload?title=WAV`, wav, 'dil.wav'); check('a WAV is being prepared', w.status === 'preparing', w.status)
  const ready = await until('and becomes an MP3', 60_000, async () => { const i = (await api('GET', E)).items.find((i: any) => i.id === w.id); return i.status === 'draft' && i })
  const au = await fetch(`${API}/api/v1${E}/${w.id}/audio`, { headers: { Authorization: `Bearer ${(await import('./lib.ts')).token}` } }); check('its sound', au.headers.get('content-type') === 'audio/mpeg' && heard(Buffer.from(await au.arrayBuffer())).slice(1, 5).every(h => Math.abs(h - 880) < 25), (ready as any)?.seconds)
  const at = new Date(Date.now() + 25_000).toISOString(), body = { title: 'Hotový díl', description: 'Popis', chapters: [], artworkUrl: null, status: 'scheduled', publishAt: at, season: 2, episode: 5, episodeType: 'bonus' }
  await api('PUT', `${E}/${e.id}`, body, { status: 409 }); await api('PUT', `${t.S}/podcasts/${pod.id}`, { slug: pod.slug, title: 'Pořad', author: 'Rádio', rightsConfirmed: true })
  await api('PUT', `${E}/${e.id}`, { ...body, publishAt: '2020-01-01T00:00:00Z' }, { status: 400 })
  const s = await api('PUT', `${E}/${e.id}`, body); check('planned', s.status === 'scheduled' && s.publishAt === at && s.season === 2 && s.episode === 5 && s.publishedAt === null, s)
  const feed = async () => (await get(`/podcasts/${pod.slug}/feed.xml`)).body.toString(); check('not in the feed yet', !(await feed()).includes('Hotový díl'))
  await until('it comes out on its own', 80_000, async () => (await api('GET', E)).items.find((i: any) => i.id === e.id).status === 'published')
  const f = await feed(); check('season, number and type are in the feed', f.includes('<itunes:season>2</itunes:season>') && f.includes('<itunes:episode>5</itunes:episode>') && f.includes('<itunes:episodeType>bonus</itunes:episodeType>') && f.includes(new Date(at).toUTCString()), '')
  const url = /<enclosure url="([^"]+)" length="(\d+)"/.exec(f)!, file = await get(new URL(url[1]!).pathname); check('the file is exactly the uploaded one', file.body.equals(Buffer.from(mp3)) && Number(url[2]) === mp3.length)
  check('the page shows them', (await get(`/podcasts/${pod.slug}`, { 'accept-language': 'cs' })).body.toString().includes('Série 2, Díl 5'))
  const { season: _s, episode: _e, episodeType: _t, publishAt: _p, ...older } = body; const o = await api('PUT', `${E}/${e.id}`, { ...older, status: 'published' }); check('an older interface keeps the numbers', o.season === 2 && o.episode === 5 && o.status === 'published')
  await t.end()
}

async function studioSongs() {
  const t = await station('Studio'), a = await t.up(tone(400, 6, 'Anna', 'První'), 'a.mp3'), b = await t.up(tone(500, 6, 'Bára', 'Druhá'), 'b.mp3'), p = await api('POST', `${t.S}/playlists`, { name: 'Znělky', music: false, order: 'sequential', fileIds: [b.id, a.id] })
  const dj = await api('POST', `${t.S}/djs`, { name: 'Petr', password: 'studio-heslo-1' }), sign = () => api('POST', '/studio/sign-in', { station: t.slug, username: dj.username, password: 'studio-heslo-1' }, { token: '' }), k = await sign()
  const lib = (path: string, o = {}) => api('GET', `/studio/library${path}`, undefined, { token: k.libraryToken, ...o })
  const all = await lib(''), list = await lib(`?playlistId=${p.id}`), names = await lib('/lists'); check('songs for the studio', all.total === 2 && list.items.map((i: any) => i.id).join() === [b.id, a.id].join() && names.playlists[0].trackCount === 2 && names.playlists[0].music === false, names)
  check('search', (await lib('?search=druh')).items[0].id === b.id)
  const s = await get(all.items[0].audioUrl, { Range: 'bytes=0-99', Origin: 'http://127.0.0.1:5999' }); check('sound with ranges for another site', s.status === 206 && s.body.length === 100 && s.headers.get('access-control-allow-origin') === 'http://127.0.0.1:5999', Object.fromEntries(s.headers))
  await api('GET', `${t.S}/library`, undefined, { token: k.libraryToken, status: 401 }); await api('GET', '/studio/library', undefined, { token: `${k.libraryToken}x`, status: 401 }); check('the access opens nothing else', true)
  await api('PUT', `${t.S}/djs/${dj.id}`, { name: 'Petr', library: false }); await lib('', { status: 401 }); check('taken away at once', (await sign()).libraryToken === null)
  check('somebody signed in to the administration has it too', !!(await api('POST', `${t.S}/studio/ticket`, { sourceId: dj.id })).libraryToken)
  await t.end()
}

async function password() {
  const run = (...a: string[]) => { try { return execFileSync('docker', ['compose', 'exec', '-T', 'api', 'node', '--disable-warning=ExperimentalWarning', 'src/reset-password.ts', ...a], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) } catch (e) { return `ERROR ${(e as any).stderr}` } }
  const name = `spravce-${x}`, u = await api('POST', '/users', { username: name, role: 'admin', password: 'puvodni-heslo-1' }), first = (await api('POST', '/auth/login', { username: name, password: 'puvodni-heslo-1' }, { token: '' })).token
  check('the list of administrators', run().includes(`  ${name}`)); check('an unknown name', run('nikdo-takovy').startsWith('ERROR'))
  const out = run(name), pw = /Temporary password:\s+(\S+)/.exec(out)?.[1]; check('a new password', pw)
  await api('GET', '/auth/me', undefined, { token: first, status: 401 }); await api('POST', '/auth/login', { username: name, password: 'puvodni-heslo-1' }, { token: '', status: 401 })
  const s = await api('POST', '/auth/login', { username: name, password: pw }, { token: '' }); check('signs in and has to change it', !!s.token); await api('GET', '/stations', undefined, { token: s.token, status: 403 })
  check('it is in the audit log, without the password', (await api('GET', '/audit?limit=20')).items.some((i: any) => i.action === 'user-password-reset' && i.target === name) && !JSON.stringify(await api('GET', '/audit?limit=20')).includes(pw!))
  await api('DELETE', `/users/${u.id}`)
}
const all: [string, () => Promise<void>][] = [['recording', recording], ['groups', groups], ['transitions', transitions], ['library', library], ['podcast', podcast], ['studio', studioSongs], ['password', password]]
await Promise.all(all.filter(([n]) => want(n)).map(([n, f]) => f().catch(e => check(`${n} ended with an error`, false, String((e as Error).stack).slice(0, 600)))))
finish()
