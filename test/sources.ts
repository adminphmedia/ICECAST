// Other kinds of sources and outputs, a second engine, inspector, backup. Runs in about a minute.
import { api, check, finish, ICE, Listener, runs, setToken, sleep, stopStudio, studio, until } from './lib.ts'
import { execFileSync } from 'node:child_process'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const x = Date.now().toString(36), P = Object.fromEntries((await api('GET', '/encoder-profiles')).map((p: any) => [p.name, p.id])), inst = (await api('GET', '/instances')).find((i: any) => i.engine === 'icecast')
const mk = (n: string) => api('POST', '/stations', { name: `Zdroje ${n}`, slug: `z-${n}-${x}` })
const out = (s: any, ext: string, extra: object = {}) => api('POST', `/stations/${s.id}/outputs`, { name: ext, type: 'icecast', mountName: `/${s.slug}.${ext}`, profileId: P['MP3 128 stereo'], ...extra })
const source = (s: any, o: object) => api('POST', `/stations/${s.id}/sources`, { name: 'S', silenceSeconds: 4, recoverySeconds: 2, ...o })
const a = await mk('a'), b = await mk('b'), c = await mk('c')
// a: studio + emergency music from uploaded files
const up = async (hz: number) => { const f = new FormData(); f.append('file', new Blob([new Uint8Array(execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'quiet', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=44100,volume=2`, '-t', '4', '-f', 'mp3', '-']))]), `tón ${hz}.mp3`); return api('POST', `/stations/${a.id}/media`, f) }
const m = [await up(500), await up(700)]
const fake = new FormData(); fake.append('file', new Blob(['<html>']), 'x.mp3'); await api('POST', `/stations/${a.id}/media`, fake, { status: 400 })
const live = await source(a, { kind: 'push', name: 'Studio', priority: 1 }); await source(a, { kind: 'playlist', name: 'Nouzová', priority: 2, playlist: { mode: 'sequential', fileIds: m.map(f => f.id) } })
const oa = await out(a, 'mp3', { delaySeconds: 0 }); const mono = await out(a, 'low', { profileId: P['MP3 64 mono'], gainDb: -6 }); const pass = await out(a, 'orig', { profileId: null })
await api('PUT', `/stations/${a.id}/processing`, { enabled: true, normalize: { enabled: true, targetLufs: -16 }, compressor: { enabled: true, thresholdDb: -18, ratio: 2, attackMs: 20, releaseMs: 300 }, highpassHz: 30, equalizer: [{ frequency: 3000, gainDb: 2, q: 1 }], stereoWidth: 1.1 })
// b: takes over station a; c: pulls a by address and sends to an outside server (played here by the main Icecast)
await source(b, { kind: 'station', stationSourceId: a.id }); await out(b, 'ogg', { profileId: P['Opus 96 stereo'] })
await source(c, { kind: 'pull', url: `${ICE}${oa.mountName}` })
const cfg = await api('GET', `/instances/${inst.id}/config`)
await api('PUT', `/instances/${inst.id}/config/mounts`, [...cfg.draft.mounts, { mountName: `/ext-${x}`, username: 'source', password: 'vzdalene-heslo' }])
await api('POST', `/instances/${inst.id}/config/apply`, { draftRevision: (await api('GET', `/instances/${inst.id}/config`)).draftRevision })
const rem = await out(c, 'x', { type: 'remote', mountName: null, remote: { host: '127.0.0.1', port: 8000, mountName: `/ext-${x}`, username: 'source', password: 'vzdalene-heslo' } })
check('remote password is not returned', rem.remote.password === '********')
const on = (s: any, st: string) => async () => (await api('GET', `/stations/${s.id}`)).live.status === st
await until('emergency music plays without a studio', 40_000, on(a, 'backup'))
await until('station taking over another one', 40_000, on(b, 'online')); await until('station pulling an address', 30_000, on(c, 'online'))
await until('remote output', 15_000, async () => (await api('GET', `/stations/${c.id}/outputs`))[0].status.state === 'running')
const l = new Listener(`${ICE}${oa.mountName}`)
const stop = studio('st-s', 1000, `icecast://source:${live.password}@127.0.0.1:8000${live.mountName}`)
await until('studio takes over from music', 20_000, on(a, 'online'))
await until('unchanged copy of the studio signal', 20_000, async () => (await api('GET', `/stations/${a.id}/outputs`)).find((o: any) => o.id === pass.id).status.state === 'running')
const job = await api('POST', '/sources/test', { url: `${ICE}${mono.mountName}` }); const jobs = await until('inspector finishes', 25_000, async () => { const j = await api('GET', `/jobs/${job.jobId}`); return j.status === 'done' || j.status === 'failed' ? j : null })
check('own network is not reachable through the inspector', (jobs as any)?.result?.problems.some((p: any) => p.code === 'private_address'), (jobs as any)?.result?.problems)
l.close(); const t = l.tones(); check('music alternates, then the studio', t.some(x => x > 450 && x < 550) && t.some(x => x > 650 && x < 750) && runs(t).endsWith(`${runs(t).split(' ').at(-1)}`) && t.at(-2)! > 950 && !t.slice(1, -1).includes(0), runs(t))
await api('GET', `/public/stations/${a.slug}`, undefined, { token: '' }).then(p => check('public data', p.streams.length === 3, p.streams.map((s: any) => s.label)))
// backup and restore
const bk = await api('POST', '/backups'); await api('PUT', `/stations/${c.id}`, { name: 'Přejmenovaná', slug: c.slug }); await api('POST', `/backups/${bk.id}/restore`, { confirm: true })
check('restore brings the settings back', (await api('GET', `/stations/${c.id}`)).name === c.name)
await until('node takes the restored settings', 30_000, async () => (await api('GET', '/nodes'))[0].appliedRevision === (await api('GET', '/nodes'))[0].desiredRevision)
check('broadcast went on during the restore', (await api('GET', `/stations/${a.id}`)).live.status === 'online')
// export and import
const ex = await api('GET', `/stations/export?ids=${a.id}`); const dry = await api('POST', '/stations/import?dryRun=1', ex); check('export and import', dry.update.length === 1 && !dry.errors.length && !JSON.stringify(ex).includes(live.password), dry)
// Icecast KH as a second server
const kh = await api('POST', '/instances', { nodeId: inst.nodeId, name: `KH ${x}`, engine: 'icecast-kh' })
await until('Icecast KH runs', 30_000, async () => (await api('GET', `/instances/${kh.id}`)).status.online)
const ko = await out(b, 'kh', { instanceId: kh.id }); await until('output on Icecast KH', 30_000, async () => (await api('GET', `/stations/${b.id}/outputs`)).find((o: any) => o.id === ko.id).status.state === 'running')
await sleep(500); stop(); stopStudio('st-s')
for (const s of [b, c, a]) await api('DELETE', `/stations/${s.id}`)
await api('DELETE', `/instances/${kh.id}`); await api('PUT', `/instances/${inst.id}/config/mounts`, cfg.draft.mounts); await api('POST', `/instances/${inst.id}/config/apply`, { draftRevision: (await api('GET', `/instances/${inst.id}/config`)).draftRevision })
finish()
