import { createHash, createHmac } from 'node:crypto'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { q, one, type Row } from './db.ts'
import { decrypt } from './crypto.ts'
import { env } from './env.ts'
import { backupFile, testBackup } from './backup.ts'
import { quality } from './routes/monitoring.ts'
import { isActive, monitoringSettings, touchNode } from './compile.ts'
import { nodeOnline } from './live.ts'

// ---- copies of backups in another place ----------------------------------------------------------------------
export type Remote = { type: 's3' | 'folder'; endpoint?: string; region?: string; bucket?: string; prefix?: string; accessKey?: string; secretKeyEnc?: string | null; keep: number }
export const remoteSettings = async () => (await one("select value from settings where key='backup-remote'"))?.value as Remote | undefined
export const COPY_DIR = env.backupCopyDir

const hmac = (k: string | Buffer, s: string) => createHmac('sha256', k).update(s).digest(), hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
/** Any storage with signature version 4 and the bucket in the path. */
async function s3(r: Remote, method: 'GET' | 'PUT' | 'DELETE', key: string, body = Buffer.alloc(0), query: Record<string, string> = {}): Promise<string> {
  const u = new URL(r.endpoint!), path = `${u.pathname.replace(/\/$/, '')}/${enc(r.bucket!)}${key ? `/${key.split('/').map(enc).join('/')}` : ''}`, now = new Date().toISOString().replace(/[-:]|\.\d+/g, ''), day = now.slice(0, 8), region = r.region || 'us-east-1', scope = `${day}/${region}/s3/aws4_request`
  const qs = Object.keys(query).sort().map(k => `${enc(k)}=${enc(query[k]!)}`).join('&'), sum = hash(body), signed = 'host;x-amz-content-sha256;x-amz-date'
  const text = [method, path, qs, `host:${u.host}`, `x-amz-content-sha256:${sum}`, `x-amz-date:${now}`, '', signed, sum].join('\n'), k = hmac(hmac(hmac(hmac(`AWS4${decrypt(r.secretKeyEnc!)}`, day), region), 's3'), 'aws4_request')
  const res = await fetch(`${u.origin}${path}${qs ? `?${qs}` : ''}`, { method, signal: AbortSignal.timeout(120_000), headers: { 'x-amz-content-sha256': sum, 'x-amz-date': now, Authorization: `AWS4-HMAC-SHA256 Credential=${r.accessKey}/${scope}, SignedHeaders=${signed}, Signature=${hmac(k, `AWS4-HMAC-SHA256\n${now}\n${scope}\n${hash(text)}`).toString('hex')}` }, ...(method === 'PUT' ? { body: new Uint8Array(body) } : {}) })
  const answer = await res.text()
  if (!res.ok) throw new Error(`Storage answered ${res.status} ${/<Code>([^<]+)/.exec(answer)?.[1] ?? ''}`.trim())
  return answer
}
const remember = (key: string, v: object) => q('insert into settings values ($1,$2) on conflict (key) do update set value=excluded.value', [key, JSON.stringify(v)])
export async function copyBackup(b: Row): Promise<void> {
  const r = await remoteSettings()
  if (!r) return
  const name = `orca-${b.created_at.toISOString().slice(0, 16).replace(/[:T]/g, '-')}-${b.id.slice(0, 8)}.orca`, at = new Date().toISOString()
  try {
    const body = await readFile(backupFile(b.id)), old = (names: string[]) => names.filter(n => /orca-[\d-]+-[0-9a-f]{8}\.orca$/.test(n)).sort().slice(0, -r.keep)
    if (r.type === 'folder') {
      await mkdir(COPY_DIR, { recursive: true }); await writeFile(`${COPY_DIR}/${name}`, body, { mode: 0o600 })
      for (const n of old(await readdir(COPY_DIR))) await rm(`${COPY_DIR}/${n}`)
    } else {
      await s3(r, 'PUT', `${r.prefix ?? ''}${name}`, body)
      const list = await s3(r, 'GET', '', undefined, { 'list-type': '2', prefix: `${r.prefix ?? ''}orca-` })
      for (const n of old([...list.matchAll(/<Key>([^<]+)<\/Key>/g)].map(m => m[1]!))) await s3(r, 'DELETE', n)
    }
    await remember('backup-copy', { at, ok: true, error: null, name, sizeBytes: body.length })
  } catch (e) { await remember('backup-copy', { at, ok: false, error: (e as Error).message, name }); throw e }
}
/** The newest backup is really restored, next to the running data, and thrown away again. */
export async function tryBackup(b: Row): Promise<object> {
  const at = new Date().toISOString(), t0 = Date.now()
  let r: object
  try { const rows = await testBackup(await readFile(backupFile(b.id), 'utf8')); r = { at, ok: true, error: null, backupId: b.id, backupCreatedAt: b.created_at, seconds: Math.round((Date.now() - t0) / 100) / 10, rows } } catch (e) { r = { at, ok: false, error: (e as Error).message, backupId: b.id, backupCreatedAt: b.created_at } }
  await remember('backup-test', r)
  return r
}

// ---- once an hour --------------------------------------------------------------------------------------------
export async function tendOperations(): Promise<void> {
  const newest = await one('select * from backups order by created_at desc limit 1')
  if (newest) {
    const last = (await one("select value from settings where key='backup-test'"))?.value
    if (!last || last.backupId !== newest.id && Date.now() - Date.parse(last.at) > 7 * 86400e3) await tryBackup(newest)
    const copy = (await one("select value from settings where key='backup-copy'"))?.value
    if (await remoteSettings() && (!copy?.ok || Date.parse(copy.at) < newest.created_at.getTime())) await copyBackup(newest)
  }
  // Yesterday's quality is measured once, so that its development can be shown.
  const to = new Date(); to.setUTCHours(0, 0, 0, 0); const from = new Date(to.getTime() - 86400e3), day = from.toISOString().slice(0, 10), g = await monitoringSettings()
  for (const st of (await q('select s.* from stations s where not exists (select 1 from quality_daily d where d.station_id=s.id and d.day=$1) and s.created_at<$2', [day, to])).filter(isActive)) {
    const r = await quality(st, from, to, st.monitoring?.slaTargetPercent ?? g.slaTargetPercent)
    await q('insert into quality_daily values ($1,$2,$3,$4) on conflict do nothing', [st.id, day, r.score, JSON.stringify(Object.fromEntries(Object.entries(r.parts).map(([k, p]) => [k, p.score])))])
  }
}

/** The limits end by themselves. */
export async function tendShield(): Promise<void> {
  if (await one("delete from settings where key='shield' and (value->>'until')::timestamptz<now() returning key")) for (const n of await q('select id from nodes')) await touchNode(n.id)
}

// ---- how much more fits on the servers --------------------------------------------------------------------------
/** Straight line through the points, per day. */
export function slope(p: [number, number][]): number {
  if (p.length < 2) return 0
  const n = p.length, mx = p.reduce((a, x) => a + x[0], 0) / n, my = p.reduce((a, x) => a + x[1], 0) / n, d = p.reduce((a, x) => a + (x[0] - mx) ** 2, 0)
  return d ? p.reduce((a, x) => a + (x[0] - mx) * (x[1] - my), 0) / d : 0
}
export async function capacity() {
  const nodes = await q('select * from nodes order by created_at, id'), out = []
  for (const n of nodes) {
    const h = await q("select date_trunc('hour',bucket) t, avg((data->>'cpuPercent')::float8) cpu, max((data->>'cpuPercent')::float8) cpum, avg((data->>'memoryPercent')::float8) mem, max((data->>'netOutBps')::float8) net, max((data->>'diskPercent')::float8) disk from node_samples where node_id=$1 and bucket>now()-interval '14 days' group by 1 order by 1", [n.id])
    const stations = (await one('select count(*) n from stations where node_id=$1 and active', [n.id]))!.n as number, sorted = h.map(r => r.cpum as number).sort((a, b) => a - b), cpu = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]! : null
    const net = h.length ? Math.max(...h.map(r => r.net as number)) : null, disk = h.at(-1)?.disk as number | undefined, days = h.length ? (h.at(-1)!.t.getTime() - h[0]!.t.getTime()) / 86400e3 : 0
    // Less than two days say nothing about growth.
    const grow = days >= 2 ? slope(h.map(r => [r.t.getTime() / 86400e3, r.disk])) : null, listeners = days >= 2 ? slope(h.map(r => [r.t.getTime() / 86400e3, r.net])) : null
    const per = cpu !== null && stations ? cpu / stations : null, mem = h.at(-1)?.mem as number | undefined
    out.push({
      nodeId: n.id as string, name: n.name as string, online: nodeOnline(n.id), maintenance: n.maintenance as boolean, stations, measuredDays: Math.round(days * 10) / 10,
      cpuPercent95: cpu === null ? null : Math.round(cpu * 10) / 10, memoryPercent: mem === undefined ? null : Math.round(mem * 10) / 10, netOutPeakBps: net === null ? null : Math.round(net), maxBandwidthBps: n.max_bandwidth_bps as number | null, diskPercent: disk ?? null,
      diskGrowthPercentPerDay: grow === null ? null : Math.round(grow * 100) / 100, diskFullAt: grow !== null && grow > 0.01 && disk !== undefined ? new Date(Date.now() + Math.min(3650, (95 - disk) / grow) * 86400e3) : null,
      bandwidthFullAt: listeners !== null && listeners > 0 && n.max_bandwidth_bps && net !== null && net < n.max_bandwidth_bps ? new Date(Date.now() + Math.min(3650, (n.max_bandwidth_bps * 0.9 - net) / listeners) * 86400e3) : null,
      // Up to 70 % of the processor in the busiest hours.
      roomForStations: per === null || cpu === null ? null : Math.max(0, Math.floor((70 - cpu) / Math.max(per, 0.5))),
    })
  }
  // Servers added for a busy time go away again, so nothing gets its home there.
  const guests = new Set((await q('select node_id from scale_servers where node_id is not null')).map(r => r.node_id as string)), free = out.filter(n => n.online && !n.maintenance && !guests.has(n.nodeId)).sort((a, b) => (a.cpuPercent95 ?? 0) - (b.cpuPercent95 ?? 0) || a.stations - b.stations)
  return { nodes: out, recommendedNodeId: free[0]?.nodeId ?? null }
}
