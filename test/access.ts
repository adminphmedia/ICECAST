// Rights, configuration changes, protected mounts. Runs in under a minute.
import { api, check, finish, ICE, API, Listener, setToken, sleep, stopStudio, studio, until } from './lib.ts'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const x = Date.now().toString(36), profiles = await api('GET', '/encoder-profiles'), inst = (await api('GET', '/instances'))[0]
const I = `/instances/${inst.id}`
const mk = async (n: string) => api('POST', '/stations', { name: `Práva ${n}`, slug: `prava-${n}-${x}` })
const [one, two] = [await mk('a'), await mk('b')]
const ua = await api('POST', '/users', { username: `radio-${x}`, role: 'station', stationIds: [one.id] })
let t = (await api('POST', '/auth/login', { username: `radio-${x}`, password: ua.temporaryPassword }, { token: '' })).token
await api('GET', '/stations', undefined, { token: t, status: 403 })
await api('POST', '/auth/change-password', { currentPassword: ua.temporaryPassword, newPassword: 'nove-heslo-123' }, { token: t })
const mine = await api('GET', '/stations', undefined, { token: t }); check('station user sees one station', mine.length === 1 && mine[0].id === one.id)
for (const p of ['', '/overview', '/sessions', '/sources', '/outputs', '/connection', '/export?dataset=sessions']) await api('GET', `/stations/${two.id}${p}`, undefined, { token: t, status: 404 })
for (const [m, p] of [['GET', '/users'], ['GET', '/nodes'], ['GET', '/dashboard'], ['GET', `${I}/config`], ['GET', '/audit'], ['GET', '/settings'], ['POST', '/backups']] as const) await api(m, p, undefined, { token: t, status: 403 })
await api('POST', `/stations/${one.id}/switch`, { outputId: null, sourceId: null }, { token: t, status: 403 })
await api('PUT', `/stations/${one.id}`, { name: 'x', slug: 'xx' }, { token: t, status: 403 })
check('foreign stations and administration are refused', true)
const csv = await api('GET', `/stations/${one.id}/export?dataset=timeseries&lang=cs`, undefined, { token: t, raw: true }); check('CSV export', csv.startsWith('Čas;') || csv.startsWith('\uFEFFČas;'), csv.split('\r\n')[0])
const ticket = (await api('POST', '/stream/ticket', undefined, { token: t })).ticket
const sse = await fetch(`${API}/api/v1/stream?ticket=${ticket}`), rd = sse.body!.getReader(), first = Buffer.from((await rd.read()).value!).toString(); void rd.cancel()
check('live events only for own station', sse.ok && first.startsWith('event: mounts') && !first.includes(two.id), first.slice(0, 60)); check('ticket works once', (await fetch(`${API}/api/v1/stream?ticket=${ticket}`)).status === 401)
const key = await api('POST', '/api-keys', { name: 'meta', permissions: ['metadata:write'], stationIds: [one.id] })
await api('POST', `/stations/${one.id}/metadata`, { title: 'A' }, { token: key.key }); await api('POST', `/stations/${two.id}/metadata`, { title: 'A' }, { token: key.key, status: 404 }); check('API key limited to one station', true)
await api('GET', '/stations', undefined, { token: 'orca_s_bad', status: 401 })

// configuration
const list = await api('POST', '/user-lists', { name: `Klub ${x}` }); await api('POST', `/user-lists/${list.id}/users`, { username: 'posluchac', password: 'klub-heslo' })
const role = (o: object) => ({ name: null, type: 'htpasswd', matchMethods: [], noMatchMethods: [], options: {}, ...o })
const cfg = await api('GET', `${I}/config`)
check('passwords are masked', cfg.draft.authentication.adminPassword === '********' && !JSON.stringify(cfg).match(/"(password|adminPassword|sourcePassword)":"(?!\*{8}")/))
const mounts = [...cfg.draft.mounts, { mountName: `/klub-${x}`, username: 'dj', password: 'dj-heslo-1', roles: [role({ matchMethods: ['get', 'head', 'post', 'options'], options: { userListId: list.id } })] }]
await api('PUT', `${I}/config/mounts`, mounts)
await api('PUT', `${I}/config/limits`, { ...cfg.draft.limits, clients: 1777 })
await api('PUT', `${I}/config/limits`, { ...cfg.draft.limits, clients: 0 }, { status: 400 })
const diff = await api('GET', `${I}/config/diff`); check('diff', diff.unified.includes('+    <clients>1777') || /\+\s*<clients>1777/.test(diff.unified), diff.changes.map((c: any) => c.path)); check('diff hides passwords', !diff.unified.includes('dj-heslo-1'))
const rev = (await api('GET', `${I}/config`)).draftRevision
await api('POST', `${I}/config/apply`, { draftRevision: rev - 1 }, { status: 409 })
const ap = await api('POST', `${I}/config/apply`, { draftRevision: rev, note: 'test' }); check('configuration applied', ap.reloaded, ap)
await sleep(5500)
check('new limit is live', (await api('GET', I)).status.clientsLimit === 1777)
studio('st-k', 800, `icecast://dj:dj-heslo-1@127.0.0.1:8000/klub-${x}`)
await until('protected mount is on air', 15_000, async () => (await api('GET', `${I}/mounts`)).find((m: any) => m.mountName === `/klub-${x}`)?.online)
const st = async (a?: string) => { const c = new AbortController(), r = await fetch(`${ICE}/klub-${x}`, { signal: c.signal, headers: a ? { Authorization: 'Basic ' + Buffer.from(a).toString('base64') } : {} }); c.abort(); return r.status }
check('listener list: no password, wrong password, right password', (await st()) === 401 && (await st('posluchac:spatne')) === 401 && (await st('posluchac:klub-heslo')) === 200, [await st(), await st('posluchac:spatne'), await st('posluchac:klub-heslo')])
// the web server passes the real address of the listener
const l = new Listener(`${ICE}/klub-${x}`, { Authorization: 'Basic ' + Buffer.from('posluchac:klub-heslo').toString('base64'), 'X-Forwarded-For': '203.0.113.77' }); await sleep(1500)
const ls = await api('GET', `${I}/mounts/${encodeURIComponent(`/klub-${x}`)}/listeners`); check('listener address behind the web server, name', ls[0]?.ip === '203.0.113.77' && ls[0]?.username === 'posluchac', ls[0])
await api('DELETE', `${I}/mounts/${encodeURIComponent(`/klub-${x}`)}/listeners/${ls[0].id}`); await until('listener disconnected by the administrator', 5000, () => l.ended)
await api('DELETE', `${I}/mounts/${encodeURIComponent(`/klub-${x}`)}/listeners/999999`, undefined, { status: 502 })
// a broken change must not break the server
const c2 = await api('GET', `${I}/config`)
await api('PUT', `${I}/config/listenSockets`, c2.draft.listenSockets.map((s: any) => ({ ...s, port: Number(process.env.BUSY_PORT ?? 5433) })))
const bad = await api('POST', `${I}/config/apply`, { draftRevision: (await api('GET', `${I}/config`)).draftRevision }, { status: 502 }); check('busy port is refused and reported', bad.error.code === 'icecast_error', bad.error.message)
check('Icecast still runs with the old settings', (await fetch(`${ICE}/status-json.xsl`)).ok)
await api('POST', `${I}/config/discard`)
check('logs', (await api('GET', `${I}/logs/access?lines=5`)).lines.length === 5)
// clean up
stopStudio('st-k'); await api('PUT', `${I}/config/mounts`, cfg.draft.mounts); await api('PUT', `${I}/config/limits`, cfg.draft.limits); await api('POST', `${I}/config/apply`, { draftRevision: (await api('GET', `${I}/config`)).draftRevision })
await api('DELETE', `/user-lists/${list.id}`); await api('DELETE', `/users/${ua.id}`); await api('DELETE', `/api-keys/${key.id}`); await api('DELETE', `/stations/${one.id}`); await api('DELETE', `/stations/${two.id}`)
finish()
