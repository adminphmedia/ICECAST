import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { gunzipSync, gzipSync } from 'node:zlib'
import { q, one, tx, type Row } from './db.ts'
import { decrypt, encrypt } from './crypto.ts'
import { env } from './env.ts'
import { invalid } from './errors.ts'

/** Settings only, in dependency order. Statistics and audio files are covered by a copy of the data volumes. */
const TABLES: [string, string[]][] = [
  ['customers', ['id']], ['users', ['id']], ['api_keys', ['id']], ['settings', ['key']], ['nodes', ['id']], ['certificates', ['id']], ['user_lists', ['id']], ['user_list_users', ['list_id', 'username']], ['instances', ['id']], ['instance_revisions', ['instance_id', 'revision']],
  ['encoder_profiles', ['id']], ['stations', ['id']], ['user_stations', ['user_id', 'station_id']], ['media_files', ['id']], ['sources', ['id']], ['outputs', ['id']], ['playlists', ['id']], ['programmes', ['id']], ['sftp_users', ['id']], ['podcasts', ['id']], ['integrations', ['id']], ['reports', ['id']], ['domains', ['id']],
  ['notification_channels', ['id']], ['notification_rules', ['id']], ['maintenance_windows', ['id']], ['encoders', ['id']], ['protected_ranges', ['id']], ['playout_links', ['id']],
]
const dir = `${env.dataDir}/backups`

export async function createBackup(kind: 'manual' | 'scheduled'): Promise<Row> {
  const tables: Record<string, Row[]> = {}
  await tx(async c => {
    await c.query('set transaction isolation level repeatable read')
    for (const [t] of TABLES) tables[t] = (await c.query(`select to_jsonb(t) r from ${t} t`)).rows.map(r => r.r)
  })
  const body = encrypt(gzipSync(JSON.stringify({ format: 'orca-backup', version: 1, createdAt: new Date().toISOString(), tables })).toString('base64'))
  await mkdir(dir, { recursive: true })
  const r = (await one("insert into backups(kind,size_bytes,file) values ($1,$2,'') returning *", [kind, body.length]))!
  await writeFile(`${dir}/${r.id}.orca`, body, { mode: 0o600 })
  return r
}
/** A backup downloaded earlier, possibly from another server with the same ORCA_MASTER_KEY. */
export async function addBackup(body: string): Promise<Row> {
  readBackup(body)
  const r = (await one("insert into backups(kind,size_bytes,file) values ('manual',$1,'') returning *", [body.length]))!
  await mkdir(dir, { recursive: true })
  await writeFile(`${dir}/${r.id}.orca`, body, { mode: 0o600 })
  return r
}
export const backupFile = (id: string) => `${dir}/${id}.orca`
export async function deleteBackup(id: string): Promise<boolean> {
  const r = await one('delete from backups where id=$1 returning id', [id])
  if (r) await rm(backupFile(id), { force: true })
  return !!r
}

type Backup = { format: string; version: number; tables: Record<string, Row[]> }
function readBackup(body: string): Backup {
  let data: Backup
  try { data = JSON.parse(gunzipSync(Buffer.from(decrypt(body.trim()), 'base64')).toString()) } catch { throw invalid('file', 'unreadable', 'The backup is damaged or was made with a different ORCA_MASTER_KEY') }
  if (data.format !== 'orca-backup' || data.version !== 1) throw invalid('file', 'unsupported', 'Unsupported backup version')
  return data
}

export async function restoreBackup(body: string): Promise<void> {
  const data = readBackup(body)
  await tx(async c => {
    // Rows of this server step aside, so that their unique names cannot collide with the ones in the backup.
    // The upsert below writes the right values back and the rest is deleted at the end.
    for (const set of ['users set username=id::text, email=null', 'api_keys set token_hash=id::text', 'nodes set token_hash=null', 'user_lists set name=id::text', 'encoder_profiles set name=id::text', 'stations set slug=id::text', 'podcasts set slug=id::text', 'sftp_users set username=id::text', 'outputs set mount_name=null', 'domains set host=id::text'])
      await c.query(`update ${set}`)
    for (const [t, pk] of TABLES) {
      const all = (await c.query('select column_name n from information_schema.columns where table_schema=current_schema() and table_name=$1 order by ordinal_position', [t])).rows.map(r => r.n as string)
      // A backup of an older version does not know the newest columns: they keep their default values.
      const list = data.tables[t] ?? [], cols = list.length ? all.filter(x => x in list[0]!) : all, rows = JSON.stringify(list), rest = cols.filter(x => !pk.includes(x))
      await c.query(`insert into ${t}(${cols.join()}) select ${cols.join()} from jsonb_populate_recordset(null::${t}, $1::jsonb) on conflict (${pk.join()}) do ${rest.length ? `update set ${rest.map(x => `${x}=excluded.${x}`).join()}` : 'nothing'}`, [rows])
    }
    for (const [t, pk] of [...TABLES].reverse()) await c.query(`delete from ${t} t where not exists (select 1 from jsonb_populate_recordset(null::${t}, $1::jsonb) b where ${pk.map(k => `b.${k}=t.${k}`).join(' and ')})`, [JSON.stringify(data.tables[t] ?? [])])
    // Above anything a node may have applied since, so that every node takes the restored state.
    await c.query("update nodes set desired_revision = extract(epoch from now())::int, last_event_seq = 0")
  })
  for (const n of await q('select id from nodes')) (await import('./live.ts')).wakeNode(n.id)
}
