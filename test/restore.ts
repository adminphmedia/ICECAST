// Moves the settings to an empty server: STAGE=save makes a backup, STAGE=load restores it after the database was wiped.
import { readFileSync, writeFileSync } from 'node:fs'
import { API, api, check, finish, setToken, token, until } from './lib.ts'
const FILE = process.env.BACKUP_FILE ?? '/tmp/orca-test-backup.json', pass = process.env.ADMIN_PASSWORD ?? 'tajneheslo1'
const login = async () => setToken((await api('POST', '/auth/login', { username: 'admin', password: pass }, { token: '' })).token)
await login()
if (process.env.STAGE === 'save') {
  const s = await api('POST', '/stations', { name: 'Přenesená', slug: 'prenesena' }), src = await api('POST', `/stations/${s.id}/sources`, { name: 'Studio', kind: 'push' })
  const profile = (await api('GET', '/encoder-profiles')).find((p: any) => p.name.startsWith('MP3 128'))
  await api('POST', `/stations/${s.id}/outputs`, { name: 'MP3', type: 'icecast', mountName: '/prenesena.mp3', profileId: profile.id })
  const b = await api('POST', '/backups')
  writeFileSync(FILE, JSON.stringify({ id: s.id, password: src.password, body: await api('GET', `/backups/${b.id}/download`, undefined, { raw: true }) }))
  check('saved', true)
} else {
  const saved = JSON.parse(readFileSync(FILE, 'utf8')), form = (body: string) => { const f = new FormData(); f.set('file', new Blob([body]), 'zaloha.orca'); return f }
  check('a damaged file is refused', await api('POST', '/backups/upload', form('nonsense'), { status: 400 }).then(() => true, () => false))
  await api('POST', '/stations', { name: 'Místní', slug: 'prenesena' })   // the same short name on the new server
  const b = await api('POST', '/backups/upload', form(saved.body))
  await api('POST', `/backups/${b.id}/restore`, { confirm: true })
  check('sessions of the old administrator are gone', (await fetch(`${API}/api/v1/stations`, { headers: { Authorization: `Bearer ${token}` } })).status === 401)
  await login()
  const all = await api('GET', '/stations'), list = all.items ?? all
  check('only the station from the backup is there', list.length === 1 && list[0].id === saved.id, list.map((s: any) => s.name))
  await until('it is deployed', 60_000, async () => (await api('GET', `/stations/${saved.id}/outputs`))[0].status.state === 'running')
  check('deployment', (await api('GET', `/stations/${saved.id}`)).deployment.status === 'deployed', (await api('GET', `/stations/${saved.id}`)).deployment)
}
finish()
