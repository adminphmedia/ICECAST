// Voices mixed between songs, automatic schedule. About three minutes. SOUND_DIR as in sound.ts.
import { api, check, finish, ICE, Listener, setToken, sleep, token, until } from './lib.ts'
import { execFileSync } from 'node:child_process'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const x = Date.now().toString(36), P = Object.fromEntries((await api('GET', '/encoder-profiles')).map((p: any) => [p.name, p.id])), API = process.env.API ?? 'http://127.0.0.1:8080'
const st = await api('POST', '/stations', { name: 'Hlasové vstupy', slug: `hv-${x}` })
const tone = (hz: number, s: number) => new Uint8Array(execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'quiet', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=44100,volume=2`, '-t', String(s), '-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3', '-'], { maxBuffer: 1e8 }))
const send = async (path: string, name: string, b: Uint8Array) => { const d = new FormData(); d.append('file', new Blob([b as never]), name); return api('POST', `/stations/${st.id}${path}`, d) }
for (const [hz, n] of [[400, 'Jedna - A.mp3'], [600, 'Dva - B.mp3']] as const) await send('/library', n, tone(hz, 24))
const lib = async () => (await api('GET', `/stations/${st.id}/library`)).items, songs = await lib()
await send('/voice-recordings', 'x.mp3', new TextEncoder().encode('not a sound at all')).then(() => check('a file without sound is refused', false), () => check('a file without sound is refused', true))
await api('POST', `/stations/${st.id}/voice-tracks`, { name: 'V', fileId: songs[0].id }, { status: 400 })
await api('POST', `/stations/${st.id}/sources`, { name: 'AutoDJ', kind: 'autodj', autodj: { crossfadeSeconds: 2, artistMinutes: 0, titleMinutes: 0 } })
await api('POST', `/stations/${st.id}/playlists`, { name: 'Vše', kind: 'rotation', order: 'sequential', fileIds: songs.map((s: any) => s.id) })
await api('POST', `/stations/${st.id}/outputs`, { name: 'mp3', type: 'icecast', mountName: `/${st.slug}.mp3`, profileId: P['MP3 128 stereo'] })
await until('the station plays', 60_000, async () => (await api('GET', `/stations/${st.id}`)).live.status === 'online')
await until('songs are measured', 90_000, async () => (await lib()).every((s: any) => s.lufs !== null))
const [A, B] = (await lib()).sort((a: any, b: any) => a.artist < b.artist ? 1 : -1), rec = await send('/voice-recordings', 'hlas.mp3', tone(1500, 9))
check('the recording is measured', Math.abs(rec.seconds - 9) < 0.2 && rec.points.length > 50, { seconds: rec.seconds, gainDb: rec.gainDb })
const cut = { fileId: rec.fileId, beforeFileId: A.id, afterFileId: B.id, overlapStart: 3, overlapEnd: 3, duckDb: -40, fadeSeconds: 0.5 }
const tones = (b: Uint8Array) => { const l = new Listener('http://127.0.0.1:1/'); l.chunks = [Buffer.from(b)]; return l.tones() }
const pre = await api('POST', `/stations/${st.id}/voice-tracks/preview`, cut), heard = tones(new Uint8Array(await (await fetch(API + pre.audioUrl, { headers: { Authorization: `Bearer ${token}` } })).arrayBuffer()))
check('the preview has song, voice, song', Math.abs(pre.voiceAt - 8) < 0.1 && Math.abs(pre.afterAt - 14) < 0.2 && heard.slice(1, 7).every(t => Math.abs(t - 400) < 25) && heard.slice(9, 16).every(t => Math.abs(t - 1500) < 40) && heard.slice(19, 24).every(t => Math.abs(t - 600) < 25), heard)
await api('POST', `/stations/${st.id}/voice-tracks`, { ...cut, name: 'Pozdě', playAt: '2020-01-01T00:00:00Z' }, { status: 400 })
const l = new Listener(`${ICE}/${st.slug}.mp3`), v = await api('POST', `/stations/${st.id}/voice-tracks`, { ...cut, name: 'Ranní vstup' })
await until('the voice is in the queue between its songs', 20_000, async () => { const q = await api('GET', `/stations/${st.id}/queue`), i = (q.next ?? q.items).findIndex((y: any) => y.title === 'Ranní vstup'), n = q.next ?? q.items; return i > 0 && n[i - 1].trackId === A.id && n[i + 1].trackId === B.id })
await until('the voice was on air', 120_000, async () => (await api('GET', `/stations/${st.id}/voice-tracks`)).find((y: any) => y.id === v.id).status === 'played')
await sleep(22_000); l.close()
const t = l.tones(), a = t.findIndex(h => Math.abs(h - 1500) < 60)
check('on air: song, voice, song without a break', a > 5 && t.slice(a - 5, a - 1).every(h => Math.abs(h - 400) < 25) && t.slice(a + 1, a + 7).every(h => Math.abs(h - 1500) < 60) && t.slice(a + 10, a + 14).every(h => Math.abs(h - 600) < 25) && !t.slice(2).includes(0), t.slice(Math.max(0, a - 8), a + 18))
check('listeners stayed connected', !l.ended && l.gaps < 2500, l.gaps)
const again = await api('PUT', `/stations/${st.id}/voice-tracks/${v.id}`, { ...cut, beforeFileId: null, afterFileId: null, name: 'Bez písní', playAt: new Date(Date.now() + 40e3).toISOString() }); check('a used voice can be planned again', again.status === 'ready' && again.before === null)
await until('it is mixed with whatever plays at its time', 120_000, async () => (await api('GET', `/stations/${st.id}/voice-tracks`)).find((y: any) => y.id === v.id).status === 'played')
await api('DELETE', `/stations/${st.id}/voice-tracks/${v.id}`)

// The week is filled around what people have planned
const pl = (await api('GET', `/stations/${st.id}/playlists`))[0], own = await api('POST', `/stations/${st.id}/programmes`, { title: 'Můj pořad', kind: 'playlist', refId: pl.id, days: [1, 2, 3, 4, 5, 6, 7], startTime: '09:00', durationMinutes: 90 })
await api('PUT', `/stations/${st.id}/schedule/auto`, { enabled: true, day: 7, time: '20:00' })
const r = await api('POST', `/stations/${st.id}/schedule/auto/run`), list = await api('GET', `/stations/${st.id}/programmes`), day = new Date(Date.now() + 86400e3 * 2).toISOString().slice(0, 10)
const sch = await api('GET', `/stations/${st.id}/schedule?from=${day}T00:00:00Z&to=${day}T23:59:00Z`)
check('free time is filled, nothing collides', r.lastResult.added > 20 && sch.collisions.length === 0 && sch.items.length >= 7 && list.find((p: any) => p.id === own.id).auto === false && list.filter((p: any) => p.auto).length === r.lastResult.added, r.lastResult)
const r2 = await api('POST', `/stations/${st.id}/schedule/auto/run`); check('the next run replaces its own programmes', r2.lastResult.removed === r.lastResult.added && r2.lastResult.added === r.lastResult.added, r2.lastResult)
finish()
