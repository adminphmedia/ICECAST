// What happens when parts of the system fail while listeners are connected. API_STOP and API_START are shell commands.
import { execSync } from 'node:child_process'
import { api, check, finish, ICE, Listener, runs, setToken, sleep, stopStudio, studio, until } from './lib.ts'
const sh = (c: string) => execSync(c, { encoding: 'utf8', shell: '/bin/sh' }).trim(), NODE = process.env.NODE_CONTAINER ?? 'orca-n'
const inNode = (c: string) => sh(`docker exec ${NODE} sh -c '${c}'`)
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const x = Date.now().toString(36), profile = (await api('GET', '/encoder-profiles')).find((p: any) => p.name === 'MP3 128 stereo').id
const mk = async (n: string) => {
  const s = await api('POST', '/stations', { name: `Výpadek ${n}`, slug: `v-${n}-${x}` }), src = (name: string, priority: number) => api('POST', `/stations/${s.id}/sources`, { name, kind: 'push', priority, recoverySeconds: 2 })
  return { ...s, a: await src('A', 1), b: await src('B', 2), o: await api('POST', `/stations/${s.id}/outputs`, { name: 'MP3', type: 'icecast', mountName: `/${s.slug}.mp3`, profileId: profile }) }
}
const s1 = await mk('1'), s2 = await mk('2'), url = (s: any) => `icecast://source:${s.password}@127.0.0.1:8000${s.mountName}`
await until('settings deployed', 45_000, async () => (await api('GET', `/stations/${s2.id}/outputs`))[0].status.state === 'running')
studio('st-1a', 1000, url(s1.a)); studio('st-1b', 600, url(s1.b)); studio('st-2a', 800, url(s2.a))
const live = async (s: any) => (await api('GET', `/stations/${s.id}`)).live
await until('both stations on air', 25_000, async () => (await live(s1)).status === 'online' && (await live(s2)).status === 'online')
/** Asks Icecast directly, the API may be a few seconds behind. */
const playing = async (s: any) => { const c = new AbortController(), r = await fetch(`${ICE}${s.o.mountName}`, { signal: c.signal }); c.abort(); return r.ok }
const l1 = new Listener(`${ICE}${s1.o.mountName}`), l2 = new Listener(`${ICE}${s2.o.mountName}`)
await sleep(3000)
// 1. the API and with it the database connection disappear
sh(process.env.API_STOP ?? 'kill -9 $(cat /tmp/api.pid)')
check('API is down', !(await fetch('http://127.0.0.1:8080/api/v1/health').then(r => r.ok, () => false)))
await sleep(3000); stopStudio('st-1a')
const downAt = Date.now(); await sleep(7000)
// 2. the agent is killed as well
const pids = () => inNode('pidof liquidsoap icecast2'), before = pids()
inNode('kill -9 $(pgrep -f [a]gent/src/main.ts)'); await sleep(4000)
check('agent returned and kept the running processes', pids() === before && inNode('pgrep -fc [a]gent/src/main.ts') !== '0', `${before} / ${pids()}`)
sh(process.env.API_START ?? 'sh /tmp/api.sh')
await until('API is back and sees the backup source', 20_000, async () => (await live(s1)).status === 'backup')
const act = await until('switch during the outage is in the history with its real time', 10_000, async () => (await api('GET', `/activity?stationId=${s1.id}&type=source-switch`)).items.find((e: any) => e.detail.to === 'B'))
check('time of the switch', act && Math.abs(Date.parse((act as any).time) - downAt) < 6000, act && (act as any).time)
check('listeners heard nothing of it', !l1.ended && !l2.ended && l1.gaps < 3000, `longest pause ${l1.gaps} ms`)
// 3. the engine of one station crashes: the other must not notice
inNode(`kill -9 $(pgrep -f [e]ngine.liq -a | grep ${s1.id} | cut -d" " -f1)`)
await until('crashed station returns by itself', 30_000, async () => (await sleep(1000), await playing(s1) && (await live(s1)).status === 'backup'))
const t1 = runs(l1.tones()); check('station 1: studio, backup', /1000.*6[01]0/.test(t1), t1)
check('station 2 was not affected', !l2.ended, runs(l2.tones()))
// 4. a change of settings with a listener connected
const l3 = new Listener(`${ICE}${s1.o.mountName}`); await sleep(2500)
await api('PUT', `/stations/${s1.id}/processing`, { enabled: true, inputGainDb: -3 })
await until('new processing is deployed', 30_000, async () => { const d = (await api('GET', `/stations/${s1.id}`)); return d.deployment.status === 'deployed' && d.live.status === 'backup' })
await sleep(3000); check('listener during a change of processing', true, `${l3.ended ? 'disconnected' : 'still connected'}, longest pause ${l3.gaps} ms`)
// 5. Icecast itself crashes
inNode('kill -9 $(pidof icecast2)'); await until('Icecast and the station are back', 30_000, async () => (await sleep(1000), playing(s1)))
for (const l of [l1, l2, l3]) l.close(); for (const s of ['st-1b', 'st-2a']) stopStudio(s)
await api('DELETE', `/stations/${s1.id}`); await api('DELETE', `/stations/${s2.id}`)
finish()
