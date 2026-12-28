// Listening by phone: a second Asterisk plays the operator, accepts the registration and calls. Needs the image of the folder voip (PHONE_IMAGE, default orca-phone). About two minutes.
import { api, API, check, finish, runs, setToken, sleep, steady, stopStudio, until } from './lib.ts'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const x = Date.now().toString(36), IMG = process.env.PHONE_IMAGE ?? 'orca-phone', TOKEN = process.env.ORCA_LOCAL_NODE_TOKEN!, docker = (...a: string[]) => execFileSync('docker', a, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1e8 }), GW = docker('network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}').toString().trim()
const gone = () => { for (const n of ['st-op', 'orca-phone-t']) try { docker('rm', '-f', n) } catch { /* none */ } }; gone()
const D = mkdtempSync(`${tmpdir()}/op-`), w = (n: string, t: string) => writeFileSync(`${D}/${n}`, t)
w('asterisk.conf', '[directories]\nastetcdir => /etc/asterisk\n'); w('modules.conf', '[modules]\nautoload=yes\nnoload => chan_iax2.so\n'); w('rtp.conf', '[general]\nrtpstart=20000\nrtpend=20100\n'); w('logger.conf', '[logfiles]\nconsole => error,warning,notice\n')
w('pjsip.conf', `[t]\ntype=transport\nprotocol=udp\nbind=0.0.0.0:5060\n[orca]\ntype=endpoint\ncontext=none\ndisallow=all\nallow=alaw\nauth=orca\naors=orca\nfrom_user=+420777123456\n[orca]\ntype=auth\nauth_type=userpass\nusername=orca\npassword=he;slo1\\;\n[orca]\ntype=aor\nmax_contacts=1\n`.replace('he;slo1\\;', 'heslo1'))
w('extensions.conf', '[caller]\nexten => s,1,Answer()\n same => n,Record(/tmp/a.wav,0,9,q)\n same => n,SendDTMF(2)\n same => n,Wait(1)\n same => n,Record(/tmp/b.wav,0,6,q)\n same => n,Hangup()\n')
docker('run', '-d', '--name', 'st-op', '-v', `${D}:/etc/asterisk:ro`, IMG, 'asterisk', '-f'); const op = docker('inspect', 'st-op', '--format', '{{.NetworkSettings.Networks.bridge.IPAddress}}').toString().trim(), cli = (c: string) => { try { return docker('exec', 'st-op', 'asterisk', '-rx', c).toString() } catch { return '' } }

const P = Object.fromEntries((await api('GET', '/encoder-profiles')).map((p: any) => [p.name, p.id])), mk = async (n: string, hz: number) => { const st = await api('POST', '/stations', { name: `Telefon ${n}`, slug: `tel-${n}-${x}` }), s = await api('POST', `/stations/${st.id}/sources`, { name: 'S', kind: 'push' }); await api('POST', `/stations/${st.id}/outputs`, { name: 'mp3', type: 'icecast', mountName: `/${st.slug}.mp3`, profileId: P['MP3 128 stereo'] }); steady(`st-${n}`, hz, s); return st }
const a = await mk('a', 1000), b = await mk('b', 600)
const first = await api('GET', '/telephony'); check('it says what is missing', first.missing.join() === 'trunk,lines,service', first.missing)
const trunk = { host: op, username: 'orca', password: 'heslo1' }
await api('PUT', '/telephony', { enabled: true }, { status: 400 }); await api('PUT', '/telephony', { enabled: true, trunk, lines: [{ number: '123' }] }, { status: 400 }); await api('PUT', '/telephony', { enabled: true, trunk, lines: [{ number: '12a', stationId: a.id }] }, { status: 400 })
const set = await api('PUT', '/telephony', { enabled: true, trunk, listenPort: 5070, maxCalls: 1, lines: [{ number: '*', stationId: b.id }, { number: '777000111', stationId: a.id, menu: [{ digit: '1', stationId: a.id }, { digit: '2', stationId: b.id }] }] }); check('the password is not shown, the general number is last', set.trunk.password === '********' && set.lines[1].number === '*', set.lines.map((l: any) => l.number))
check('strangers get no settings', (await fetch(`${API}/api/v1/voip/report`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer x' }, body: JSON.stringify({ running: true, registered: null, error: null, active: [], calls: [] }) })).status === 401)
docker('run', '-d', '--name', 'orca-phone-t', '--network', 'host', '-e', `ORCA_NODE_TOKEN=${TOKEN}`, '-e', `ORCA_API_URL=${API}`, IMG)
await until('both stations are on air', 60_000, async () => (await Promise.all([a, b].map(s => api('GET', `/stations/${s.id}`)))).every(s => s.live.status === 'online'))
await until('registered at the operator', 60_000, async () => { const v = await api('GET', '/telephony'); return v.configured && v.status.registered === true })
const contact = await until('the operator knows where to call', 15_000, () => /sip:orca@[\d.]+:5070/.test(cli('pjsip show contacts')))
if (contact) {
  cli('channel originate PJSIP/orca/sip:+420777000111@' + GW + ':5070 extension s@caller')
  await until('the call is seen', 20_000, async () => (await api('GET', '/telephony')).status.active.length === 1)
  cli('channel originate PJSIP/orca/sip:123@' + GW + ':5070 application Record /tmp/c.wav,0,3,q')
  await until('and written down when it ends', 60_000, async () => (await api('GET', '/telephony/calls')).items.length >= 1)
  const hz = (f: string) => { const pcm = docker('exec', 'st-op', 'ffmpeg', '-loglevel', 'quiet', '-i', `/tmp/${f}.wav`, '-ar', '8000', '-ac', '1', '-f', 's16le', '-'), out: number[] = []; for (let p = 0; p + 16000 <= pcm.length; p += 16000) { let n = 0, top = 0; for (let i = 2; i < 16000; i += 2) { const u = pcm.readInt16LE(p + i - 2), v = pcm.readInt16LE(p + i); if (u < 0 !== v < 0) n++; top = Math.max(top, Math.abs(v)) } out.push(top < 200 ? 0 : Math.round(n / 100) * 50) } return out }
  const one = hz('a'), two = hz('b'); check('the caller hears the station', one.at(-1) === 1000, runs(one)); check('pressing 2 changes it', two.at(-1) === 600, runs(two))
  let busy = false; try { docker('exec', 'st-op', 'test', '-s', '/tmp/c.wav') } catch { busy = true } check('a second call was over the limit', busy)
  const c = (await api('GET', '/telephony/calls')).items[0], sum = await api('GET', '/telephony/summary'); check('without the whole number of the caller', c.caller.endsWith('***') && !c.caller.includes('456') && c.seconds >= 14 && c.number === '777000111', c); check('summary', sum.calls === 1 && sum.byStation[0].stationId === b.id, sum)
} else { console.log(cli('pjsip show contacts')); console.log(docker('logs', '--tail', '30', 'orca-phone-t').toString()) }
await api('PUT', '/telephony', { enabled: false }); await until('switched off', 25_000, async () => !(await api('GET', '/telephony')).status.running)
stopStudio('st-a'); stopStudio('st-b'); gone(); for (const s of [a, b]) await api('DELETE', `/stations/${s.id}`)
finish()
