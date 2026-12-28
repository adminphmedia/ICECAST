import { deleteClips, signed } from '../clips.ts'
import { q, one, type Row } from '../db.ts'

/** Recordings of presenters' own entries. They are clips of the kind "session"; `point` holds the source they came from. */
export async function expectTake(id: string, t: { stationId: string; sourceId?: string; from?: string; to?: string }): Promise<boolean> {
  const st = t.sourceId && t.from && t.to && await one('select * from stations where id=$1', [t.stationId]); if (!st) return false
  const s = await one('select data from sources where id=$1 and station_id=$2', [t.sourceId, st.id]), dj = s?.data.dj, from = new Date(t.from!)
  const at = new Intl.DateTimeFormat('sv-SE', { timeZone: st.data.timezone || 'Europe/Prague', dateStyle: 'short', timeStyle: 'short' }).format(from).replace(':', '-'), days = dj?.keepDays === undefined ? 90 : dj.keepDays as number | null
  await q("insert into clips(id,station_id,kind,name,point,format,from_at,to_at,expires_at,created_by) values ($1,$2,'session',$3,$4,'original',$5,$6,$7,'recorder') on conflict do nothing", [id, st.id, `${dj?.displayName ?? st.name} ${at}`, t.sourceId, from, t.to, days && new Date(Date.now() + days * 86400e3)])
  return true
}
export const takeView = (c: Row) => ({ id: c.id as string, djId: c.point as string, name: c.name as string, from: c.from_at as Date, to: c.to_at as Date, seconds: Math.round((c.to_at.getTime() - c.from_at.getTime()) / 1000), sizeBytes: Number(c.size_bytes), format: c.ext as string, expiresAt: c.expires_at as Date | null, url: signed(`/clips/${c.id}`, 3600).url })
export const TAKES = "clips where station_id=$1 and kind='session' and status='ready'"
/** A change of the time applies to the recordings there are, too. */
export const keepTakes = (stationId: string, sourceId: string, days: number | null) => q("update clips set expires_at=case when $3::int is null then null else created_at+make_interval(days=>$3) end where station_id=$1 and kind='session' and point=$2", [stationId, sourceId, days])
export const dropTake = (stationId: string, id: string) => deleteClips("id=$1 and station_id=$2 and kind='session'", [id, stationId])
