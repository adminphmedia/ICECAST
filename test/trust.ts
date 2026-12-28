// Sealed archive with time stamps and a locked storage, and settlements with partners. About three minutes.
// PSQL is a command that reads SQL from the standard input; the test uses it to damage things and to move time.
import { api, API, check, finish, setToken, sleep, steady, stopStudio, token, until } from './lib.ts'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
setToken((await api('POST', '/auth/login', { username: 'admin', password: process.env.ADMIN_PASSWORD ?? 'tajneheslo1' }, { token: '' })).token)
const x = Date.now().toString(36), PSQL = (process.env.PSQL ?? 'docker exec -i orca-db psql -q -At -p 5433 -U postgres').split(' '), sql = (s: string) => execFileSync(PSQL[0]!, PSQL.slice(1), { input: s }).toString().trim(), sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const raw = async (p: string) => { const r = await fetch(`${API}/api/v1${p}`, { headers: { Authorization: `Bearer ${token}` } }); return { status: r.status, body: Buffer.from(await r.arrayBuffer()) } }

// An authority for time stamps made of openssl
const D = mkdtempSync(`${tmpdir()}/tsa-`), ssl = (...a: string[]) => execFileSync('openssl', a, { cwd: D, stdio: ['ignore', 'pipe', 'pipe'] })
writeFileSync(`${D}/c.cnf`, `[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=v3\n[dn]\nCN=Test TSA\n[v3]\nextendedKeyUsage=critical,timeStamping\n[tsa]\ndefault_tsa=t\n[t]\nserial=${D}/serial\nsigner_cert=${D}/cert.pem\nsigner_key=${D}/key.pem\nsigner_digest=sha256\ndefault_policy=1.2.3.4\ndigests=sha256\naccuracy=secs:1\ness_cert_id_alg=sha256\n`); writeFileSync(`${D}/serial`, '01')
ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key.pem', '-out', 'cert.pem', '-days', '2', '-config', 'c.cnf'); let down = true
const tsa = createServer((q, r) => { const c: Buffer[] = []; q.on('data', d => c.push(d)); q.on('end', () => { if (down) { r.statusCode = 503; return void r.end() } writeFileSync(`${D}/q.tsq`, Buffer.concat(c)); ssl('ts', '-reply', '-queryfile', 'q.tsq', '-config', 'c.cnf', '-out', 'a.tsr'); r.setHeader('Content-Type', 'application/timestamp-reply'); r.end(readFileSync(`${D}/a.tsr`)) }) }).listen(9714)
// A storage that remembers what it was asked for
const box = new Map<string, { body: Buffer; lock: string | null; until: string | null }>(); let lockable = false
const s3 = createServer((q, r) => { const c: Buffer[] = [], u = new URL(q.url!, 'http://x'), k = decodeURIComponent(u.pathname); q.on('data', d => c.push(d)); q.on('end', () => {
  if (u.searchParams.has('object-lock')) { r.statusCode = lockable ? 200 : 404; return void r.end(lockable ? '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>' : '<Error><Code>ObjectLockConfigurationNotFoundError</Code></Error>') }
  if (q.method === 'PUT') { box.set(k, { body: Buffer.concat(c), lock: q.headers['x-amz-object-lock-mode'] as string ?? null, until: q.headers['x-amz-object-lock-retain-until-date'] as string ?? null }); return void r.end() }
  if (q.method === 'DELETE') { box.delete(k); r.statusCode = 204; return void r.end() }
  const o = box.get(k); r.statusCode = o ? 200 : 404; r.end(o?.body) }) }).listen(9715)

const store = { type: 's3', endpoint: 'http://127.0.0.1:9715', region: 'eu', bucket: 'archiv', prefix: 'orca/', accessKey: 'a', secretKey: 'b', lockDays: 100 }
const no = (await api('POST', '/archive/storage/test', store)).results[0]; check('a bucket without Object Lock is refused', !no.ok && /Object Lock/.test(no.error), no); lockable = true
const yes = (await api('POST', '/archive/storage/test', store)).results[0]; check('one with it is accepted', yes.ok && yes.lock === true, yes); await api('PUT', '/archive/storage', store)
const st = await api('POST', '/stations', { name: 'Archiv', slug: `arch-${x}` }), S = `/stations/${st.id}`, src = await api('POST', `${S}/sources`, { name: 'S', kind: 'push' }), P = (await api('GET', '/encoder-profiles')).find((p: any) => p.name === 'MP3 128 stereo').id
await api('POST', `${S}/outputs`, { name: 'mp3', type: 'icecast', mountName: `/${st.slug}.mp3`, profileId: P }); await api('PUT', `${S}/archive/sealing`, { enabled: true, keepDays: 30 }, { status: 400 })
const rec = { enabled: true, points: ['output'], segmentMinutes: 1, retentionDays: 60, storage: 'both' }; await api('PUT', `${S}/recording`, rec); await api('PUT', `${S}/archive/sealing`, { enabled: true, keepDays: 90 }, { status: 400 })
const set = await api('PUT', `${S}/archive/sealing`, { enabled: true, keepDays: 30 }); check('the sealed archive is on, advice about time stamps', set.enabled && set.advice.join() === 'no_timestamps', set.advice)
await api('PUT', `${S}/recording`, { ...rec, retentionDays: 10 }, { status: 400 }); await api('PUT', `${S}/recording`, { ...rec, enabled: false }, { status: 400 }); check('recordings cannot be cut short while it is on', (await api('GET', `${S}/archive/sealing`)).enabled)
const T = { url: 'http://127.0.0.1:9714/', username: '', password: '' }; check('an authority that does not answer', !(await api('POST', '/archive/timestamping/test', T)).ok); await api('PUT', '/archive/timestamping', T)
steady('st-k', 1000, src); await api('POST', `${S}/archive/seals`, {}, { status: 409 })
await until('something is recorded and copied', 150_000, async () => [...box.keys()].some(k => k.endsWith('.mka'))); await sleep(2500)
const one = await api('POST', `${S}/archive/seals`); check('the first list, still without a time stamp', one.number === 1 && one.files >= 1 && !one.previous && !one.stamped && /503/.test(one.stampError) && one.copied, one); down = false
check('the authority answers', (await api('POST', '/archive/timestamping/test', T)).ok)
await until('more is recorded', 100_000, async () => [...box.keys()].filter(k => k.endsWith('.mka')).length >= 2); await sleep(2500); stopStudio('st-k')
const two = await api('POST', `${S}/archive/seals`); check('the second one follows and has a time stamp', two.number === 2 && two.previous === one.sha256 && two.stamped && Math.abs(Date.parse(two.stampedAt) - Date.now()) < 60_000, two)
const m = (await raw(`${S}/archive/seals/${two.id}/manifest.json`)).body; check('the list has the checksum that is shown', sha(m) === two.sha256 && JSON.parse(m.toString()).files[0].sha256.length === 64)
writeFileSync(`${D}/m.json`, m); writeFileSync(`${D}/m.tsr`, (await raw(`${S}/archive/seals/${two.id}/timestamp.tsr`)).body); check('openssl confirms the time stamp', !!ssl('ts', '-verify', '-data', 'm.json', '-in', 'm.tsr', '-CAfile', 'cert.pem'))
const files = [...box].filter(([k]) => k.includes(st.id)); check('recordings and lists are locked on the storage', files.length >= 5 && files.every(([, o]) => o.lock === 'COMPLIANCE' && Date.parse(o.until!) > Date.now() + 99 * 86400e3) && files.some(([k]) => /seals\/000002-.*json$/.test(k)) && files.some(([k]) => k.endsWith('.tsr')), files.map(([k]) => k.split('/').slice(-2).join('/')))
const good = await api('POST', `${S}/archive/seals/verify`); check('the chain is whole', good.ok && good.lists === 2 && good.files >= 2, good)
sql(`update archive_seals set manifest=replace(manifest,'"bytes": ','"bytes": 1') where station_id='${st.id}' and number=1;`); const bad = await api('POST', `${S}/archive/seals/verify`); check('a changed list is found', !bad.ok && bad.problems.some((p: any) => p.type === 'changed' && p.number === 1), bad.problems)
sql(`delete from archive_segments where station_id='${st.id}' and seal_id='${two.id}';`); check('a missing recording is found', (await api('POST', `${S}/archive/seals/verify`)).problems.some((p: any) => p.type === 'missing_file' && p.number === 2))
await api('DELETE', S); tsa.close(); s3.close()

// Settlements
const a = await api('POST', '/stations', { name: 'Reklama', slug: `rek-${x}` }), day = (n: number) => new Date(Date.now() + n * 86400e3).toISOString(), last = sql("select to_char(now()-interval '1 month','YYYY-MM')")
const tone = execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'ffmpeg', 'orca-node', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=900:duration=5', '-f', 'mp3', '-']), f = new FormData(); f.append('file', new Blob([new Uint8Array(tone)]), 'spot.mp3'); const spot = await api('POST', '/spots?advertiser=X', f)
const c = await api('POST', '/campaigns', { name: `Kampaň ${x}`, type: 'preroll', stationIds: [a.id], from: day(-70), to: day(10), spotIds: [spot.id], price: { model: 'cpm', amount: 1000 }, partners: [{ name: 'Agentura', percent: 15 }, { name: 'Obchodník', percent: 5 }] })
sql(`update campaigns set status='running' where id='${c.id}'; insert into impressions(campaign_id,station_id,spot_id,kind,time,listeners) select '${c.id}','${a.id}','${spot.id}','preroll',date_trunc('month',now())-interval '10 days'+make_interval(mins=>g),1 from generate_series(1,2000) g;`)
const o = await api('GET', `/ads/settlements?month=${last}`), ag = o.items.find((i: any) => i.partner === 'Agentura'); check('shares of the last month', o.over && ag?.amount === 300 && ag.status === 'open' && o.items.find((i: any) => i.partner === 'Obchodník').amount === 100, o)
await api('POST', '/ads/settlements/close', { month: new Date().toISOString().slice(0, 7) }, { status: 409 })
const closed = await api('POST', '/ads/settlements/close', { month: last, partners: ['Agentura'] }), z = closed.items.find((i: any) => i.partner === 'Agentura'); check('one partner is closed', z.status === 'closed' && z.number === `${last}-001` && closed.items.find((i: any) => i.partner === 'Obchodník').status === 'open', closed.items)
sql(`insert into impressions(campaign_id,station_id,spot_id,kind,time,listeners) values ('${c.id}','${a.id}','${spot.id}','preroll',date_trunc('month',now())-interval '9 days',1000)`); const later = await api('GET', `/ads/settlements?month=${last}`); check('a closed amount does not change any more', later.items.find((i: any) => i.partner === 'Agentura').amount === 300 && later.items.find((i: any) => i.partner === 'Obchodník').amount === 150)
const pdf = await raw(`/ads/settlements/${z.id}/export`), csv = await raw(`/ads/settlements/${z.id}/export?format=csv`), pre = await raw(`/ads/settlements/preview?month=${last}&partner=${encodeURIComponent('Obchodník')}`); check('statements', pdf.body.subarray(0, 4).toString() === '%PDF' && csv.body.toString().includes(`Kampaň ${x}`) && pre.body.subarray(0, 4).toString() === '%PDF')
await api('POST', `/ads/settlements/${z.id}/send`, undefined, { status: 409 }); const paid = await api('POST', `/ads/settlements/${z.id}/paid`, { paidOn: '2026-12-28', reference: 'VS 1' }); check('paid', paid.status === 'paid' && paid.paidOn === '2026-12-28'); await api('DELETE', `/ads/settlements/${z.id}`, undefined, { status: 409 })
await api('DELETE', `/campaigns/${c.id}`).catch(() => {}); await api('DELETE', `/stations/${a.id}`)
finish()
