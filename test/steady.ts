// The AutoDJ of one station plays on while the server is busy with the settings of other stations. Short songs, so that the queue has to be filled during that time. About a minute and a half.
import { api, check, finish, ICE, Listener, runs, setToken, sleep, until } from './lib.ts'
import { execFileSync } from 'node:child_process'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const P = Object.fromEntries((await api('GET', '/encoder-profiles')).map((p: any) => [p.name, p.id])), x = Date.now().toString(36)
const tone = (hz: number) => execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=44100:duration=6,volume=2`, '-ac', '2', '-metadata', `title=t${hz}`, '-metadata', `artist=a${hz}`, '-b:a', '128k', '-f', 'mp3', '-'])
const songs = [400, 600, 800].map(tone), made: string[] = []
const station = async (name: string) => {
  const st = await api('POST', '/stations', { name: `${name} ${x}`, slug: `${name.toLowerCase()}-${x}` }), S = `/stations/${st.id}`, ids: string[] = []; made.push(S)
  for (const [i, b] of songs.entries()) { const f = new FormData(); f.append('file', new Blob([new Uint8Array(b)]), `${i}.mp3`); ids.push((await api('POST', `${S}/library`, f)).id) }
  await api('POST', `${S}/playlists`, { name: 'Hudba', order: 'sequential', fileIds: ids }); await api('POST', `${S}/sources`, { name: 'AutoDJ', kind: 'autodj', autodj: { crossfadeSeconds: 0, artistMinutes: 0, titleMinutes: 0 } })
  await api('POST', `${S}/outputs`, { name: 'mp3', type: 'icecast', mountName: `/${st.slug}.mp3`, profileId: P['MP3 128 stereo'], delaySeconds: 0 }); return { S, slug: st.slug as string }
}
const a = await station('Klid'); await until('on air', 90_000, async () => (await api('GET', a.S)).live.activeSourceId); await sleep(3000)
const l = new Listener(`${ICE}/${a.slug}.mp3`); await sleep(3000)
await Promise.all([1, 2, 3, 4, 5, 6].map(i => station(`Ruch${i}`)))
let busy = 0; const from = Date.now(); while (Date.now() - from < 45_000) { const n = (await api('GET', '/nodes'))[0]; if (n.appliedRevision !== n.desiredRevision) busy = Math.round((Date.now() - from) / 1000); await sleep(500) }
l.close(); const t = l.tones(); console.log('    ', runs(t)); check('the server was busy long enough', busy > 10, busy); check('songs follow without silence', !t.slice(2).includes(0))
for (const S of made) await api('DELETE', S)
finish()
