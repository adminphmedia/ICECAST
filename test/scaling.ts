// Servers added by themselves: proposal, approval, limits, listeners sent to the new server, removal. A small imitation of the provider starts a container instead of a server. About five minutes.
import { api, API, check, finish, Listener, setToken, sleep, until } from './lib.ts'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const x = Date.now().toString(36), docker = (...a: string[]) => execFileSync('docker', a, { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim(), GW = docker('network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}'), src = new URL('..', import.meta.url).pathname, N = 'orca-n3'
const clean = () => { try { docker('rm', '-f', N) } catch { /* none */ } try { docker('volume', 'rm', 'orca-nd3') } catch { /* none */ } }; clean()
const calls: string[] = []; let script = '', refuse = true
const cloud = createServer((q, r) => { let t = ''; q.on('data', d => { t += d }); q.on('end', () => {
  calls.push(`${q.method} ${q.url}`); r.setHeader('Content-Type', 'application/json'); const say = (code: number, v?: object) => { r.statusCode = code; r.end(v ? JSON.stringify(v) : undefined) }
  if (q.headers.authorization !== 'Bearer tajny-token') return say(401, { error: { message: 'unable to authenticate' } })
  if (q.url!.startsWith('/server_types')) return say(200, { server_types: [{ name: 'cx23', prices: [{ location: 'nbg1', price_monthly: { net: '4.00', gross: '4.84' } }] }] })
  if (q.method === 'POST') {
    if (JSON.parse(t).server_type !== 'cx23' || !JSON.parse(t).user_data.startsWith('#!/bin/sh')) return say(422, { error: { message: 'invalid input' } }); script = JSON.parse(t).user_data
    docker('run', '-d', '--name', N, '-e', `ORCA_ENROLL_CODE=${/orca_e_[^']+/.exec(script)![0]}`, '-e', `ORCA_API_URL=http://${GW}:${new URL(API).port}`, '-v', 'orca-nd3:/data', '-v', `${src}node/agent/src:/opt/orca/node/agent/src:ro`, '-v', `${src}node/orca.liq:/opt/orca/orca.liq:ro`, 'orca-node')
    return say(201, { server: { id: 4711, public_net: { ipv4: { ip: docker('inspect', N, '--format', '{{.NetworkSettings.Networks.bridge.IPAddress}}') } } } })
  }
  if (q.method === 'DELETE') { if (refuse) { refuse = false; return say(503, { error: { message: 'try later' } }) } clean(); return say(200, {}) }
  say(404, {}) }) }).listen(9716)

const home = (await api('GET', '/nodes'))[0]; await api('PUT', `/nodes/${home.id}`, { publicHost: GW }); await api('PUT', `/nodes/${home.id}/distribution`, { maxListeners: 4 })
const P = Object.fromEntries((await api('GET', '/encoder-profiles')).map((p: any) => [p.name, p.id])), st = await api('POST', '/stations', { name: `Špička ${x}`, slug: `sp-${x}` }), S = `/stations/${st.id}`
const tone = execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=20', '-ac', '2', '-f', 'mp3', '-'], { maxBuffer: 1e8 }), f = new FormData(); f.append('file', new Blob([new Uint8Array(tone)]), 'a.mp3'); await api('POST', `${S}/library?folder=Hity`, f); await api('POST', `${S}/playlists`, { name: 'H', folders: ['Hity'] })
await api('POST', `${S}/sources`, { name: 'DJ', kind: 'autodj', autodj: {} }); await api('POST', `${S}/outputs`, { name: 'mp3', type: 'icecast', mountName: `/${st.slug}.mp3`, profileId: P['MP3 128 stereo'] }); await until('on air', 60_000, async () => (await api('GET', S)).live.status === 'online')

const first = await api('GET', '/autoscaling'); check('off, and it says what is missing', !first.enabled && first.missing.includes('token'), first.missing)
const B = { enabled: true, mode: 'propose', secret: 'spatny', serverType: 'cx23', location: 'nbg1', maxServers: 1, maxMonthlyCost: 3, addAtPercent: 70, addAfterMinutes: 1, stationIds: [st.id], listenersPerServer: 50 }
await api('PUT', '/autoscaling', { ...B, secret: '' }, { status: 400 }); check('a wrong token is told', /authenticate/.test((await api('POST', '/autoscaling/test', B)).error)); const T = await api('POST', '/autoscaling/test', { ...B, secret: 'tajny-token' }); check('the price is known, the limit allows none', T.ok && T.monthlyCost === 4.84 && T.serversWithinLimit === 0, [T.monthlyCost, T.serversWithinLimit])
const on = await api('PUT', '/autoscaling', { ...B, secret: 'tajny-token' }); check('the token is not shown', on.secret === '********' && on.now.load.nodes[0].limit === 4, on.now); await api('POST', '/autoscaling/servers', { confirm: true }, { status: 409 }); check('nothing was ordered over the limit', !calls.some(c => c.startsWith('POST')))
await api('PUT', '/autoscaling', { ...B, secret: '********', maxMonthlyCost: 10 })
const people = Array.from({ length: 4 }, (_, i) => new Listener(`http://${GW}:8000/${st.slug}.mp3?n=${i}`))
const p = await until('many listeners bring a proposal', 200_000, async () => (await api('GET', '/autoscaling/servers')).items.find((s: any) => s.status === 'proposed')); check('with the price', p?.monthlyCost === 4.84 && p.reason.percent >= 70, p)
await until('it is reported', 20_000, async () => (await api('GET', '/incidents?state=active')).items.some((i: any) => i.type === 'capacity')); check('nothing is ordered before the approval', !calls.some(c => c.startsWith('POST')))
const ok = await api('POST', `/autoscaling/servers/${p.id}/approve`); check('ordered', ok.status === 'installing' && ok.externalId === '4711' && script.includes('install-node.sh'), ok); await api('POST', `/autoscaling/servers/${p.id}/approve`, undefined, { status: 409 }); await api('POST', '/autoscaling/servers', { confirm: true }, { status: 409 })
await until('the new server carries the station', 200_000, async () => (await api('GET', `${S}/network`)).outputs[0].servers.some((s: any) => s.role === 'edge' && s.state === 'ok'))
const go = async () => (await fetch(`${API}/listen/${st.slug}`, { redirect: 'manual' })).headers.get('location')!; const where = await go(); check('new listeners are sent there', !where.includes(GW), where)
const l = new Listener(where); await sleep(6000); check('and hear the station', l.chunks.length > 5); l.close(); for (const y of people) y.close()
await api('POST', `/autoscaling/servers/${p.id}/remove`, { confirm: true, minutes: 0 }); await until('the provider refuses once, the removal is tried again', 200_000, async () => (await api('GET', '/autoscaling/servers')).items[0].status === 'deleted'); check('twice asked, gone from the servers and from the station', calls.filter(c => c === 'DELETE /servers/4711').length === 2 && (await api('GET', '/nodes')).length === 1 && (await api('GET', `${S}/network`)).edges.length === 0, calls)
await api('PUT', '/autoscaling', { ...B, enabled: false, secret: '********' }); await api('PUT', `/nodes/${home.id}/distribution`, { maxListeners: null }); await api('DELETE', S); cloud.close(); clean()
finish()
