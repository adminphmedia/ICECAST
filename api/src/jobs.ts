import type { FastifyBaseLogger } from 'fastify'
import { q, one } from './db.ts'
import { settings } from './auth.ts'
import { addEvent, live, nodeOnline } from './live.ts'
import { checkProblems } from './incidents.ts'
import { sendHeartbeat, sendQueued } from './notify.ts'
import { upkeep } from './routes/archive.ts'
import { touchNode } from './compile.ts'
import { cleanPlayout } from './playout.ts'
import { sendDeliveries, startIntegrations, watchStations } from './integrations.ts'
import { measureNew } from './library.ts'
import { pollInputs } from './metadata.ts'
import { autoEpisodes, publishPlanned, resetUploads } from './podcasts.ts'
import { dueReports } from './reports.ts'
import { createBackup, deleteBackup } from './backup.ts'
import { tendAds } from './ads.ts'
import { startAutomation, watchRules } from './automation.ts'
import { tendBilling } from './billing.ts'
import { tendOperations, tendShield } from './operations.ts'
import { tendNetwork } from './network.ts'
import { resetSpeech, tendSpeech } from './speech.ts'
import { tendDna, tendPrints } from './signal.ts'
import { tendObservatory } from './observatory.ts'
import { tendDab } from './dab.ts'
import { tendStudio } from './routes/studio.ts'
import { cleanInsertion, loadBreaks, tendInsertion } from './insertion.ts'
import { tendSchedules } from './routes/programme.ts'
import { tendScaling } from './scaling.ts'
import { tendSeals } from './routes/seals.ts'
import { tendSettlements } from './routes/settlements.ts'
import { tendVoices } from './routes/voice.ts'
import { tendSoundChecks } from './routes/sound.ts'

const offline = new Set<string>()

async function minute(): Promise<void> {
  // Manual selections and temporary stations that have run out.
  for (const s of await q("select * from stations where exists (select 1 from jsonb_array_elements(coalesce(routing->'overrides','[]')) o where (o->>'untilAt')::timestamptz <= now())")) {
    await q("update stations set routing=jsonb_set(routing,'{overrides}',$2) where id=$1", [s.id, JSON.stringify(s.routing.overrides.filter((o: { untilAt: string | null }) => !o.untilAt || Date.parse(o.untilAt) > Date.now()))])
    await touchNode(s.node_id)
  }
  await tendSchedules()
  await publishPlanned()
  void tendScaling().catch(e => console.error('Scaling', e))
  for (const s of await q("select distinct node_id from stations where active and expires_at between now()-interval '70 seconds' and now()")) await touchNode(s.node_id)
  await q("update commands set status='failed', error='No answer from the server', finished_at=now() where status in ('queued','running') and created_at < now()-case when kind like 'archive.%' then interval '1 hour' else interval '2 minutes' end")
  for (const n of await q('select id, name from nodes where last_seen_at is not null')) {
    if (nodeOnline(n.id)) offline.delete(n.id)
    else if (live.has(n.id) && !offline.has(n.id)) { offline.add(n.id); await addEvent({ type: 'node-offline', nodeId: n.id, detail: { node: n.name } }) }
  }
  const plan = { enabled: true, time: '03:30', keep: 14, ...(await one("select value from settings where key='backup'"))?.value }
  const now = new Intl.DateTimeFormat('en-GB', { timeZone: (await settings()).timezone, hour: '2-digit', minute: '2-digit' }).format(new Date())
  if (plan.enabled && now === plan.time && !(await one("select 1 from backups where kind='scheduled' and created_at>now()-interval '2 minutes'"))) {
    await createBackup('scheduled')
    for (const b of await q("select id from backups where kind='scheduled' order by created_at desc offset $1", [plan.keep])) await deleteBackup(b.id)
  }
}

async function hourly(): Promise<void> {
  const s = await settings(), days = (n: number) => `${n} days`
  await q('delete from samples where bucket < now()-$1::interval', [days(s.statsRetentionDays)])
  await q('delete from node_samples where bucket < now()-$1::interval', [days(Math.min(s.statsRetentionDays, 180))])
  await q('delete from experience where time < now()-$1::interval', [days(s.statsRetentionDays)])
  await q('delete from levels where bucket < now()-$1::interval', [days(s.statsRetentionDays)])
  // Every second is kept for a week, then only the minute.
  await q("update levels set lufs=null, peak=null where lufs is not null and bucket < now()-interval '7 days'")
  await q("delete from incidents where state='resolved' and ended_at < now()-interval '3 years'")
  await q("delete from problems where ended_at < now()-interval '3 years'")
  await q("delete from notifications where created_at < now()-interval '1 year'")
  await q('delete from tracks where time < now()-$1::interval', [days(s.statsRetentionDays)])
  await cleanPlayout(s.statsRetentionDays)
  await q("delete from integration_deliveries where created_at < now()-interval '30 days'")
  await q("delete from song_requests where created_at < now()-interval '90 days'")
  await q("delete from artworks where checked_at < now()-interval '1 year'")
  // The agents hold the programme of the next eight days. It is prolonged long before it runs out.
  if (new Date().getUTCHours() % 12 === 0) for (const n of await q("select distinct s.node_id from stations s where exists (select 1 from programmes p where p.station_id=s.id) or exists (select 1 from sources x where x.station_id=s.id and jsonb_typeof(x.data->'dj')='object')")) await touchNode(n.node_id)
  await q('delete from events where time < now()-$1::interval', [days(s.statsRetentionDays)])
  await q('delete from listener_sessions where started_at < now()-$1::interval', [days(s.sessionRetentionDays)])
  // Only the network part is kept (first three numbers, or the first 48 bits of IPv6).
  await q(`update listener_sessions set ip=case when ip like '%:%' then regexp_replace(ip,'^((?:[^:]*:){3}).*$','\\1:x') else regexp_replace(ip,'\\.[0-9]+$','.x') end, user_agent=null where started_at < now()-$1::interval and (ip not like '%x' or user_agent is not null)`, [days(s.anonymizeIpAfterDays)])
  await q("update source_connections set ip=null where connected_at < now()-$1::interval and ip is not null", [days(Math.max(30, s.anonymizeIpAfterDays))])
  // Fingerprints of the broadcast are only good for as long as somebody may look for a sound.
  for (const [t, at, n] of [['prints', 'from_at', 90], ['pattern_hits', 'time', s.statsRetentionDays], ['dna_runs', 'time', 90], ['observed_changes', 'time', s.statsRetentionDays], ['ai_usage', 'day', 400]] as const) await q(`delete from ${t} where ${at} < now()-$1::interval`, [days(n)])
  await q("delete from insights where status in ('failed','rejected') and created_at < now()-interval '90 days'")
  await tendSoundChecks()
  await tendVoices()
  await cleanInsertion(); await tendSettlements(); await tendSeals()
  await q("delete from sessions where expires_at<now()")
  await q('delete from phone_calls where started_at < now()-$1::interval', [days(s.statsRetentionDays)])
  await q("delete from password_resets where expires_at<now()")
  await q("delete from commands where created_at < now()-interval '7 days'")
  await q("delete from audit_log where time < now()-interval '3 years'")
}

export function startJobs(log: FastifyBaseLogger): () => void {
  const run = (f: () => Promise<void>, ms: number) => { let busy = false; return setInterval(async () => { if (busy) return; busy = true; try { await f() } catch (err) { log.error({ err }, 'job') } finally { busy = false } }, ms) }
  const timers = [run(minute, 20_000), run(tendInsertion, 5000), run(hourly, 3600_000), run(checkProblems, 3000), run(sendQueued, 2000), run(sendHeartbeat, 60_000), run(upkeep, 3600_000), run(pollInputs, 1000), run(sendDeliveries, 1000), run(watchStations, 10_000), run(tendSpeech, 10_000), run(tendDna, 10_000), run(tendPrints, 15_000), run(tendObservatory, 10_000), run(tendDab, 5000), run(tendStudio, 60_000), run(measureNew, 15_000), run(autoEpisodes, 60_000), run(dueReports, 60_000), run(tendNetwork, 10_000), run(tendAds, 60_000), run(watchRules, 5000), run(tendBilling, 3600_000), run(tendOperations, 3600_000), run(tendShield, 20_000)]
  void resetUploads().catch(err => log.error({ err }, 'job'))
  void loadBreaks().catch(err => log.error({ err }, 'job'))
  void resetSpeech().catch(err => log.error({ err }, 'job'))
  startIntegrations()
  startAutomation()
  setTimeout(() => void tendBilling().catch(err => log.error({ err }, 'job')), 20_000).unref()
  return () => timers.forEach(clearInterval)
}
