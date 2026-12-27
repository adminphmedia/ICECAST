import { migrate, pool } from './db.ts'
import { env } from './env.ts'
import { buildApp } from './app.ts'
import { seed } from './seed.ts'
import { startJobs } from './jobs.ts'
import { loadGeo } from './geo.ts'
import { loadNowPlaying } from './live.ts'
import { loadPlayout } from './playout.ts'

await migrate()
await seed()
await loadGeo()
await loadNowPlaying()
await loadPlayout()
const app = await buildApp()
const stop = startJobs(app.log)
await app.listen({ port: env.port, host: env.host })
for (const s of ['SIGTERM', 'SIGINT'] as const) process.once(s, async () => {
  stop()
  setTimeout(() => process.exit(0), 3000).unref()
  app.server.closeAllConnections()
  await app.close()
  await pool.end()
  process.exit(0)
})
