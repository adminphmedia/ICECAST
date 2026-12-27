import { q, one } from './db.ts'
import { env } from './env.ts'
import { sha256 } from './crypto.ts'
import { defaultConfig } from './icecast.ts'

const PROFILES: [string, string, number | null, number, number][] = [
  ['MP3 128 stereo', 'mp3', 128, 44100, 2], ['MP3 192 stereo', 'mp3', 192, 44100, 2], ['MP3 320 stereo', 'mp3', 320, 44100, 2], ['MP3 64 mono', 'mp3', 64, 44100, 1],
  ['AAC-LC 128 stereo', 'aac', 128, 48000, 2], ['HE-AAC 64 stereo', 'he-aac', 64, 48000, 2], ['HE-AAC v2 32 stereo', 'he-aac-v2', 32, 48000, 2], ['Opus 96 stereo', 'opus', 96, 48000, 2], ['Opus 32 mono', 'opus', 32, 48000, 1], ['FLAC stereo', 'flac', null, 48000, 2],
]
export async function seed(): Promise<void> {
  for (const [name, codec, bitrateKbps, sampleRate, channels] of PROFILES) await q('insert into encoder_profiles(name,data,built_in) values ($1,$2,true) on conflict do nothing', [name, JSON.stringify({ codec, bitrateKbps, vbr: false, sampleRate, channels })])
  if (!env.localNodeToken) return
  const host = env.publicHost || null
  let n = await one('select * from nodes where token_hash=$1', [sha256(env.localNodeToken)])
  if (!n && !(await one('select 1 from nodes limit 1'))) {
    n = (await one("insert into nodes(name,token_hash,public_host) values ('Server 1',$1,$2) returning *", [sha256(env.localNodeToken), host]))!
    const c = JSON.stringify(defaultConfig(host ?? 'localhost'))
    const i = (await one("insert into instances(node_id,name,engine,draft,active) values ($1,'Icecast 1','icecast',$2,$2) returning id", [n.id, c]))!
    await q('insert into instance_revisions(instance_id,revision,config) values ($1,1,$2)', [i.id, c])
  }
}
