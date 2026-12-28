// Two servers: distribution, choice of the server for listeners, maintenance, takeover after a failure and return.
// Needs Docker on this computer and the first server in the container named by NODE1 (default orca-n), with the network of the host.
import { api, API, check, finish, Listener, setToken, sleep, until } from './lib.ts'
import { execFileSync } from 'node:child_process'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const x = Date.now().toString(36), docker = (...a: string[]) => execFileSync('docker', a, { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim(), N1 = process.env.NODE1 ?? 'orca-n', N2 = 'orca-n2', GW = docker('network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}')
const tone = (hz: number) => execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=44100:duration=20,volume=2`, '-ac', '2', '-b:a', '128k', '-f', 'mp3', '-'], { maxBuffer: 1e8 })
const first = (await api('GET', '/nodes'))[0]; await api('PUT', `/nodes/${first.id}`, { publicHost: GW })
const { node, enrollCommand } = await api('POST', '/nodes', { name: `Druhý ${x}`, location: 'Brno' }), code = /'(orca_e_[^']+)'/.exec(enrollCommand)![1]!
try { docker('rm', '-f', N2) } catch { /* none */ } try { docker('volume', 'rm', 'orca-nd2') } catch { /* none */ }
const src = new URL('..', import.meta.url).pathname
docker('run', '-d', '--name', N2, '-e', `ORCA_ENROLL_CODE=${code}`, '-e', `ORCA_API_URL=http://${GW}:${new URL(API).port}`, '-v', 'orca-nd2:/data', '-v', `${src}node/agent/src:/opt/orca/node/agent/src:ro`, '-v', `${src}node/orca.liq:/opt/orca/orca.liq:ro`, 'orca-node')
const ip = docker('inspect', N2, '--format', '{{.NetworkSettings.Networks.bridge.IPAddress}}'); await api('PUT', `/nodes/${node.id}`, { publicHost: ip })
await until('second server joined', 40_000, async () => (await api('GET', '/nodes')).find((n: any) => n.id === node.id).online)
const inst = await api('POST', '/instances', { nodeId: node.id, name: 'Icecast Brno', role: 'edge' })
const slug = `sit-${x}`, st = await api('POST', '/stations', { name: `Síť ${x}`, slug, nodeId: first.id }), S = `/stations/${st.id}`, P = Object.fromEntries((await api('GET', '/encoder-profiles')).map((p: any) => [p.name, p.id]))
const f = new FormData(); f.append('file', new Blob([new Uint8Array(tone(500))]), 'a.mp3'); await api('POST', `${S}/library?folder=Hity`, f); await api('POST', `${S}/playlists`, { name: 'Hlavní', folders: ['Hity'] })
await api('POST', `${S}/sources`, { name: 'AutoDJ', kind: 'autodj', priority: 5, autodj: { crossfadeSeconds: 0, artistMinutes: 0, titleMinutes: 0 } }); await api('POST', `${S}/outputs`, { name: 'mp3', type: 'icecast', mountName: `/${slug}.mp3`, profileId: P['MP3 128 stereo'], delaySeconds: 0 })
await until('on air on the first server', 60_000, async () => (await api('GET', S)).live.status === 'online')
await api('PUT', `${S}/network`, { edgeInstanceIds: [inst.id], standbyNodeId: node.id, autoFailover: true, afterSeconds: 20 })
const target = async (): Promise<string> => { const r = await fetch(`${API}/listen/${slug}`, { redirect: 'manual' }); return r.headers.get('location') ?? String(r.status) }
const hears = async (url: string, ms = 5000) => { const l = new Listener(url); await sleep(ms); l.close(); return l.tones().filter(t => Math.abs(t - 500) < 30).length }
await until('the second server has the stream', 60_000, async () => (await api('GET', `${S}/network`)).outputs[0].servers.filter((s: any) => s.state === 'ok').length === 2)
check('the second server plays', await hears(`http://${ip}:8000/${slug}.mp3`) >= 1)
const seen = new Set<string>(); for (let i = 0; i < 30; i++) seen.add(new URL(await target()).hostname); check('new listeners go to working servers', [...seen].every(h => h === ip || h === GW) && seen.size >= 1, [...seen])
await api('PUT', `/nodes/${first.id}`, { maintenance: true }); check('a server in maintenance gets no new listeners', new URL(await target()).hostname === ip, await target()); await api('PUT', `/nodes/${first.id}`, { maintenance: false })
const l = new Listener(`http://${ip}:8000/${slug}.mp3`), l2 = new Listener(`http://${ip}:8000/${slug}.mp3`); await until('listeners of both servers are counted', 30_000, async () => (await api('GET', S)).live.listeners >= 2)
await api('POST', `/nodes/${node.id}/drain`, { minutes: 1 }); await until('server is emptied for maintenance', 90_000, async () => l.ended && l2.ended); await api('DELETE', `/nodes/${node.id}/drain`); l.close(); l2.close()
const busy = Array.from({ length: 3 }, () => new Listener(`http://${GW}:8000/${slug}.mp3`)); await api('PUT', `/nodes/${first.id}/distribution`, { maxListeners: 5 }); await until('the emptier server is chosen', 30_000, async () => new URL(await target()).hostname === ip)
let t = Date.now(); docker('kill', N2); let gone = 0; while (Date.now() - t < 70_000) { if (new URL(await target()).hostname === GW && [await target(), await target(), await target()].every(y => new URL(y).hostname === GW)) { gone = (Date.now() - t) / 1000; break } await sleep(1000) }
check('a failed distribution server gets no new listeners within 60 s', gone > 0 && gone <= 60, `${gone} s`); for (const b of busy) b.close(); docker('start', N2); await sleep(5000)
await until('and is used again after its return', 90_000, async () => (await api('GET', `${S}/network`)).outputs[0].servers.filter((s: any) => s.state === 'ok').length === 2)
await until('copy of the music is on the standby', 60_000, () => { try { return docker('exec', N2, 'sh', '-c', 'find /data -name "*.mp3" | head -1') !== '' } catch { return false } })
// ---- the main server fails ---------------------------------------------------------------------
t = Date.now(); docker('kill', N1); await until('the standby takes the station over', 120_000, async () => { const s = await api('GET', S); return s.nodeId === node.id && s.live.status === 'online' }); console.log(`     took ${Math.round((Date.now() - t) / 1000)} s`)
check('listeners hear it at the common address', await until('stream after the takeover', 40_000, async () => new URL(await target()).hostname === ip) !== null && await hears(await target(), 6000) >= 1)
docker('start', N1); await until('first server is back', 60_000, async () => (await api('GET', '/nodes')).find((n: any) => n.id === first.id).online); await sleep(6000)
check('the station does not run twice', (await api('GET', S)).nodeId === node.id && !docker('exec', N1, 'sh', '-c', 'cat /proc/[0-9]*/cmdline 2>/dev/null | tr "\\0" " "').includes(st.id))
await api('POST', `${S}/move`, { nodeId: first.id, keepMinutes: 0, confirm: true }); await until('moved back by hand', 60_000, async () => { const s = await api('GET', S); return s.nodeId === first.id && s.live.status === 'online' }); check('plays after the return', await hears(`http://${GW}:8000/${slug}.mp3`) >= 1)
await api('DELETE', S); await api('DELETE', `/instances/${inst.id}`).catch(() => null); docker('rm', '-f', N2); docker('volume', 'rm', 'orca-nd2'); await api('DELETE', `/nodes/${node.id}`).catch(() => null); await api('PUT', `/nodes/${first.id}`, { publicHost: first.publicHost })
finish()
