// Playout programs against a running server: direct link (ORCA RadioAir) and the universal address for others. node test/playout.ts
import { createHash } from 'node:crypto'
import { api, API, check, finish, ICE, setToken, sleep, stopStudio, studio, until } from './lib.ts'

const pub = async (path: string) => { const r = await fetch(`${API}/api/v1${path}`); return { status: r.status, type: r.headers.get('content-type') ?? '', body: Buffer.from(await r.arrayBuffer()) } }
const pubJson = async (path: string) => JSON.parse((await pub(path)).body.toString())
const login = await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })
setToken(login.token)
const slug = 'playout-' + Date.now().toString(36)
const st = await api('POST', '/stations', { name: 'Rádio Playout', slug })
const S = `/stations/${st.id}`, P = `/public/stations/${slug}`
await api('POST', `${S}/playout`, { name: 'RadioAir', kind: 'radioair' }, { status: 409 }); check('direct link needs a push source', true)
const src = await api('POST', `${S}/sources`, { name: 'Studio', kind: 'push', priority: 1 })
const profile = (await api('GET', '/encoder-profiles')).find((p: any) => p.name === 'MP3 128 stereo').id
const out = await api('POST', `${S}/outputs`, { name: 'MP3', type: 'icecast', mountName: `/${slug}.mp3`, profileId: profile })

// pairing
const link = await api('POST', `${S}/playout`, { name: 'RadioAir', kind: 'radioair' })
check('pairing code', /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(link.code), Object.keys(link))
const paired = await api('POST', '/playout/pair', { code: link.code, app: 'ORCA RadioAIR', version: 'test' }, { token: '' })
check('encoder settings', paired.encoder.mount === src.mountName && paired.encoder.password, { ...paired.encoder, password: '…' })
check('the code works once', await api('POST', '/playout/pair', { code: link.code, app: 'x', version: 'x' }, { token: '', status: 400 }).then(() => true, e => String(e)) === true)
const T = { token: paired.token as string }
await api('GET', S, undefined, { ...T, status: 401 }); check('the program key opens nothing else', true)

const e = paired.encoder
await until('settings are deployed', 40_000, async () => { const x = await api('GET', S); return x.deployment.status === 'deployed' && x.live.status !== 'disabled' })
studio('st-playout', 700, `icecast://${e.username}:${e.password}@127.0.0.1:8000${e.mount}`)
await until('on air', 60_000, async () => (await api('GET', S)).live.status === 'online')

// state with a picture
const jpeg = Buffer.concat([Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64'), Buffer.from(slug)]) // new for every run
const sha = createHash('sha256').update(jpeg).digest('hex'), start = Date.now()
const state = {
  app: { name: 'ORCA RadioAIR', version: 'test', role: 'main' }, station: { name: 'Rádio Playout', slogan: 'Hrajeme' },
  now: { uid: 'a1', kind: 'song', artist: 'Žlutý kůň', title: 'Úpění', album: 'Ódy', year: 2026, isrc: 'CZA122600001', durationMs: 200_000, image: sha, public: true, text: 'Žlutý kůň - Úpění', startedAt: new Date(start - 5000).toISOString() },
  next: [{ uid: 'a2', kind: 'song', artist: 'B', title: 'Další', durationMs: 180_000, public: true, text: 'B - Další' }],
  show: { id: 1, name: 'Ranní show', start: new Date(start - 60_000).toISOString(), end: new Date(start + 3_600_000).toISOString(), presenters: [{ name: 'Ema', role: 'moderátor' }] },
  dls: { text: 'Žlutý kůň - Úpění', tags: [{ type: 4, start: 0, length: 9 }, { type: 1, start: 12, length: 5 }], running: true, toggle: false },
  health: { mode: 'auto', playing: true, silenceSeconds: 0, queueLength: 10, encoders: [], alerts: [] },
}
const first = await api('PUT', '/playout/state', state, T)
check('asks for the unknown picture only', first.missingImages.length === 1 && first.missingImages[0] === sha, first)
const up = await fetch(`${API}/api/v1/playout/images/${sha}`, { method: 'PUT', headers: { Authorization: `Bearer ${T.token}`, 'Content-Type': 'image/jpeg' }, body: jpeg })
check('picture accepted', up.ok, up.status)
const fake = await fetch(`${API}/api/v1/playout/images/${sha.replace(/^./, c => c === '0' ? '1' : '0')}`, { method: 'PUT', headers: { Authorization: `Bearer ${T.token}`, 'Content-Type': 'image/jpeg' }, body: jpeg })
check('picture with a wrong checksum refused', fake.status === 400, fake.status)
check('nothing missing any more', (await api('PUT', '/playout/state', state, T)).missingImages.length === 0)
const on = await pubJson(`${P}/on-air`)
check('public on-air', on.now?.title === 'Úpění' && on.now.isrc === 'CZA122600001' && on.show?.name === 'Ranní show' && on.next?.[0]?.title === 'Další', on)
const img = on.now.artworkUrl
check('the cover is public', img && (await fetch(new URL(img, API))).headers.get('content-type') === 'image/jpeg', img)
check('text for DAB+ encoders', (await pub(`${P}/dls.txt`)).body.toString().includes('DL_PLUS_TAG=4 0 8'), (await pub(`${P}/dls.txt`)).body.toString())
check('now.txt', (await pub(`${P}/now.txt`)).body.toString().includes('Žlutý kůň - Úpění'))
await until('title in the stream', 10_000, async () => (await api('GET', `/instances/${out.instanceId}/mounts`)).find((m: any) => m.mountName === out.mountName)?.title?.includes('Úpění'))
const ice = await fetch(`${ICE}/admin/metadata?mode=updinfo&mount=${encodeURIComponent(e.mount)}&charset=UTF-8&song=${encodeURIComponent('Cizí - Titulek')}`, { headers: { Authorization: 'Basic ' + Buffer.from(`${e.username}:${e.password}`).toString('base64') } })
await sleep(2500)
check('richer data win over the encoder title', (await pubJson(`${P}/on-air`)).now.title === 'Úpění', ice.status)
// an item listeners must not see
await api('PUT', '/playout/state', { ...state, now: { ...state.now, uid: 'spot', kind: 'spot', artist: 'Tajný klient', title: 'Reklama', image: null, public: false, text: null } }, T)
check('hidden item is not public', !JSON.stringify(await pubJson(`${P}/on-air`)).includes('Tajný klient') && !JSON.stringify(await pubJson(`${P}/history`)).includes('Tajný klient'))

// as-run log and schedule
const entry = { uid: 'a1', kind: 'song', artist: 'Žlutý kůň', title: 'Úpění', isrc: 'CZA122600001', composer: 'C', startedAt: new Date(start - 5000).toISOString(), durationMs: 200_000, playedMs: 199_000 }
await api('POST', '/playout/log', { entries: [entry] }, T); await api('POST', '/playout/log', { entries: [entry] }, T)
const log = await api('GET', `${S}/as-run`); check('log entry stored once', (log.items ?? log).length === 1, log)
const day = new Date().toISOString().slice(0, 10)
await api('PUT', '/playout/schedule', { days: [{ date: day, items: [state.show] }] }, T)
check('public schedule', JSON.stringify(await pubJson(`${P}/schedule`)).includes('Ranní show'))
const xml = await fetch(`${API}/api/v1/playout/files/SI.xml`, { method: 'PUT', headers: { Authorization: `Bearer ${T.token}`, 'Content-Type': 'application/xml' }, body: '<?xml version="1.0"?><serviceInformation/>' })
check('SPI file', xml.ok && (await pub(`${P}/spi/SI.xml`)).body.toString().includes('serviceInformation'), xml.status)
await api('DELETE', `${S}/playout/${link.id}`); await api('PUT', '/playout/state', state, { ...T, status: 401 }); check('removed link is refused at once', true)

// any other program
const g = await api('POST', `${S}/playout`, { name: 'Jiný program', kind: 'generic' })
check('universal address', g.updateUrl?.includes('/playout/update'), Object.keys(g))
const upd = new URL(g.updateUrl); const base = `${API}${upd.pathname}?token=${upd.searchParams.get('token') ?? g.token}`
const r1 = await fetch(`${base}&artist=${encodeURIComponent('Ěva')}&title=Test1&duration=3:20`); check('GET update', r1.ok && (await pubJson(`${P}/on-air`)).now?.title === 'Test1', await r1.text())
const win = Buffer.concat([Buffer.from('artist='), Buffer.from('%8Alapeto'), Buffer.from('&title=P%F8%EDb%ECh')])
const r2 = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: win }); const n2 = (await pubJson(`${P}/on-air`)).now
check('form in windows-1250', r2.ok && n2?.artist === 'Šlapeto' && n2.title === 'Příběh', n2)
const r3 = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ song: 'Autor - Název' }) }); const n3 = (await pubJson(`${P}/on-air`)).now
check('JSON with one text', r3.ok && n3?.artist === 'Autor' && n3.title === 'Název', n3)
check('wrong key refused', (await fetch(`${API}${upd.pathname}?token=orca_p_x&title=Z`)).status === 401)
if (!process.env.KEEP) { stopStudio('st-playout'); await api('DELETE', S) }
finish()
