// Recordings on a network disk that goes away and comes back: node test/nas.ts. The disk is the folder NAS_DIR, mounted at /archive in the node.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { API, api, check, finish, setToken, sleep, stopStudio, studio, until } from './lib.ts'
const NAS = process.env.NAS_DIR ?? '/tmp/nas', files = () => readdirSync(NAS, { recursive: true }).map(String).filter(f => f.endsWith('.mka'))
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
await until('node is online', 20_000, async () => (await api('GET', '/nodes'))[0].online)
const t = (await api('POST', '/archive/storage/test', { type: 'nas' })).results[0]; check('the disk is recognised and prepared', t.ok && t.freeBytes > 0, t)
await api('PUT', '/archive/storage', { type: 'nas' })
const slug = 'nas-' + Date.now().toString(36), profile = (await api('GET', '/encoder-profiles')).find((p: any) => p.name === 'MP3 128 stereo').id, st = await api('POST', '/stations', { name: 'NAS', slug }), S = `/stations/${st.id}`
const a = await api('POST', `${S}/sources`, { name: 'Studio', kind: 'push', priority: 1 }); await api('POST', `${S}/outputs`, { name: 'MP3', type: 'icecast', mountName: `/${slug}.mp3`, profileId: profile })
await api('PUT', `${S}/recording`, { enabled: true, points: ['output'], segmentMinutes: 1, retentionDays: 30, storage: 'remote' })
await until('deployed', 60_000, async () => (await api('GET', S)).deployment.status === 'deployed')
studio('st-k', 1000, `icecast://${a.username}:${a.password}@127.0.0.1:8000${a.mountName}`)
await until('on air', 30_000, async () => (await api('GET', S)).live.status === 'online')
const usage = async () => (await api('GET', `${S}/recording`)).usage, state = async () => (await api('GET', '/archive/storage')).nodes[0]
await until('the first file is on the NAS and no longer on the server', 90_000, async () => { const u = await usage(); return u.remoteBytes > 0 && u.localBytes === 0 && files().length === 1 })
// The network disk disappears.
renameSync(`${NAS}/.orca-archive`, `${NAS}/.gone`)
await until('recording goes on into the local disk', 100_000, async () => { const u = await usage(); return u.localBytes > 0 })
await until('the outage is known', 90_000, async () => /not connected/.test((await state()).error ?? '') && (await state()).waitingFiles > 0)
// The rule waits two minutes.
await until('it raises an incident', 150_000, async () => (await api('GET', '/incidents?state=active')).items.some((i: any) => i.type === 'recording' && i.causeCode === 'storage'))
check('nothing was written to the empty folder', files().length === 1); check('the station is still on air', (await api('GET', S)).live.status === 'online')
renameSync(`${NAS}/.gone`, `${NAS}/.orca-archive`)
await until('the waiting files are copied after the return', 150_000, async () => { const u = await usage(), s = await state(); return u.localBytes === 0 && s.waitingFiles === 0 && !s.error && files().length >= 2 })
const tl = await api('GET', `${S}/archive/timeline`); check('no gap in the recording', tl.gaps.length === 0 && tl.segments.length === 1, tl.segments)
const end = Date.parse(tl.recordedUntil), play = await api('GET', `${S}/archive/play?from=${new Date(end - 70_000).toISOString()}&to=${new Date(end - 50_000).toISOString()}`), b = Buffer.from(await (await fetch(API + play.url)).arrayBuffer()); check('playing across two files from the NAS', Math.abs(b.length - 320_000) < 16_000, b.length)
await api('POST', `${S}/archive/verify`, { from: new Date(end - 600_000).toISOString(), to: new Date(end).toISOString() })
await until('files are verified', 20_000, async () => { const c = await api('GET', `${S}/archive/completeness`); return c.verifiedFiles >= 2 && c.damaged.length === 0 })
stopStudio('st-k')
if (!process.env.KEEP) await api('DELETE', S)
finish()
