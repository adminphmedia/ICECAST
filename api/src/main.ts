import { migrate, pool } from './db.ts'
import { env } from './env.ts'
import { buildApp } from './app.ts'
import { seed } from './seed.ts'
import { startJobs } from './jobs.ts'
import { startSftp } from './sftp.ts'
import { loadGeo } from './geo.ts'
import { loadNowPlaying } from './live.ts'
import { guardOutgoing } from './environment.ts'
import { loadEnvironment } from './routes/environment.ts'
import { loadPlayout } from './playout.ts'

guardOutgoing()
await migrate()
await seed()
await loadGeo()
await loadNowPlaying()
await loadPlayout()
await loadEnvironment()
const app = await buildApp()
const stop = startJobs(app.log), stopSftp = env.sftpPort ? startSftp(env.sftpPort, app.log) : () => {}
await app.listen({ port: env.port, host: env.host })
for (const s of ['SIGTERM', 'SIGINT'] as const) process.once(s, async () => {
  stop(); stopSftp()
  setTimeout(() => process.exit(0), 3000).unref()
  app.server.closeAllConnections()
  await app.close()
  await pool.end()
  process.exit(0)
})
