import cors from '@fastify/cors'
import websocket from '@fastify/websocket'
import multipart from '@fastify/multipart'
import rateLimit from '@fastify/rate-limit'
import swagger from '@fastify/swagger'
import Fastify from 'fastify'
import { hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod'
import { env } from './env.ts'
import { ApiError } from './errors.ts'
import { installAuth } from './auth.ts'
import type { App } from './http.ts'
import account from './routes/account.ts'
import nodes from './routes/nodes.ts'
import stations from './routes/stations.ts'
import stats from './routes/stats.ts'
import system, { setCors } from './routes/system.ts'
import agent from './routes/agent.ts'
import docs, { loadDocs } from './routes/docs.ts'
import playout from './routes/playout.ts'
import publicRoutes from './routes/public.ts'
import monitoring from './routes/monitoring.ts'
import programme from './routes/programme.ts'
import content from './routes/content.ts'
import pages from './routes/pages.ts'
import network, { listen } from './routes/network.ts'
import business, { isBrandOrigin, loadBrandOrigins } from './routes/business.ts'
import ads, { publicAds } from './routes/ads.ts'
import automation, { mcp } from './routes/automation.ts'
import security from './routes/security.ts'
import operations, { metrics, statusPages } from './routes/operations.ts'
import intelligence from './routes/intelligence.ts'
import signal, { codecPages } from './routes/signal.ts'
import sound from './routes/sound.ts'
import insertion, { insertionPages } from './routes/insertion.ts'
import environment from './routes/environment.ts'
import telephony from './routes/telephony.ts'
import scaling from './routes/scaling.ts'
import seals from './routes/seals.ts'
import settlements from './routes/settlements.ts'
import voice from './routes/voice.ts'
import studio from './routes/studio.ts'
import { useApp } from './actions.ts'
import archive, { shares } from './routes/archive.ts'

export async function buildApp(): Promise<App> {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info', redact: ['req.headers.authorization'], serializers: { req: r => ({ method: r.method, url: r.url.replace(/(ticket|token|sig)=[^&]+/g, '$1=…').replace(/\/(share|listen)\/[^/?]+/, '/$1/…'), ip: r.ip }) } },
    disableRequestLogging: true, trustProxy: env.trustProxy ? ['127.0.0.1', '::1', '172.16.0.0/12', '192.168.0.0/16', '10.0.0.0/8'] : false, bodyLimit: 1 << 20, routerOptions: { maxParamLength: 500 },
  }).withTypeProvider<ZodTypeProvider>() as App
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  loadDocs()

  const allowed = (o: string) => env.corsOrigins.includes('*') || env.corsOrigins.some(a => a === o || (a.startsWith('https://*.') && o.startsWith('https://') && o.endsWith(a.slice(9)))) || isBrandOrigin(o)
  setCors(allowed)
  await app.register(cors, { origin: (o, cb) => cb(null, !o || allowed(o)), exposedHeaders: ['X-Draft-Revision', 'Content-Disposition', 'Retry-After'], methods: ['GET', 'POST', 'PUT', 'DELETE'], maxAge: 600 })
  await app.register(rateLimit, { max: 1200, timeWindow: '1 minute', allowList: req => req.url.startsWith('/api/v1/agent/'), errorResponseBuilder: () => new ApiError(429, 'rate_limited', 'Too many requests') })
  await app.register(websocket, { options: { maxPayload: 1 << 20 } })
  await app.register(multipart, { limits: { fileSize: 100 << 20, files: 1 } })
  await app.register(swagger, { openapi: { info: { title: 'ORCA STREAM API', version: '1' }, components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } }, security: [{ bearer: [] }] }, transform: jsonSchemaTransform })
  app.addContentTypeParser(['text/xml', 'application/xml'], { parseAs: 'string' }, (_r, b, done) => done(null, b))
  installAuth(app)
  app.addHook('onSend', async (req, rep) => { rep.header('X-Content-Type-Options', 'nosniff'); if (req.url.startsWith('/api/')) rep.header('Cache-Control', 'no-store') })

  app.setNotFoundHandler((_req, rep) => rep.code(404).send({ error: { code: 'not_found', message: 'Not found' } }))
  app.setErrorHandler((err: any, req, rep) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      return rep.code(400).send({ error: { code: 'validation_failed', message: 'Check the marked fields', fields: err.validation.map((v: any) => ({ path: String(v.instancePath ?? '').replace(/^\//, '').replaceAll('/', '.'), code: v.keyword, message: v.message })) } })
    }
    if (err instanceof ApiError) return rep.code(err.status).send({ error: { code: err.code, message: err.message, ...(err.fields ? { fields: err.fields } : {}) } })
    if (err.code === '23503') return rep.code(409).send({ error: { code: 'conflict', message: 'The item is used elsewhere or refers to something that does not exist' } })
    if (err.code === '23505') return rep.code(409).send({ error: { code: 'conflict', message: 'The value is already used' } })
    if (err.statusCode && err.statusCode < 500) return rep.code(err.statusCode).send({ error: { code: 'bad_request', message: err.message } })
    req.log.error({ err, url: req.url.split('?')[0] }, 'request failed')
    return rep.code(500).send({ error: { code: 'internal_error', message: 'Internal error' } })
  })

  await app.register(async api => { for (const r of [environment, telephony, scaling, seals, settlements, account, nodes, stations, stats, system, agent, docs, playout, monitoring, archive, programme, content, network, business, ads, automation, security, operations, intelligence, signal, studio, sound, voice, insertion]) await api.register(r) }, { prefix: '/api/v1' })
  await app.register(publicRoutes)
  await app.register(shares)
  await app.register(pages)
  for (const r of [listen, publicAds, mcp, metrics, statusPages, codecPages, insertionPages]) await app.register(r)
  app.get('/api/v1/openapi.json', { config: { perm: 'any' }, schema: { hide: true } }, async () => app.swagger())
  await app.ready()
  useApp(app)
  await loadBrandOrigins()
  return app
}
