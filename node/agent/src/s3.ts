import { createHash, createHmac } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

export type S3 = { endpoint: string; region: string; bucket: string; prefix: string; accessKey: string; secretKey: string; lockDays: number | null }
const hmac = (k: string | Buffer, s: string) => createHmac('sha256', k).update(s).digest(), sha = (s: string) => createHash('sha256').update(s).digest('hex')
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

function parts(s: S3, key: string) {
  const u = new URL(s.endpoint), path = `${u.pathname.replace(/\/$/, '')}/${enc(s.bucket)}/${`${s.prefix}${key}`.split('/').map(enc).join('/')}`
  const now = new Date().toISOString().replace(/[-:]|\.\d+/g, ''), day = now.slice(0, 8), scope = `${day}/${s.region}/s3/aws4_request`
  const sign = (canonical: string) => createHmac('sha256', hmac(hmac(hmac(hmac(`AWS4${s.secretKey}`, day), s.region), 's3'), 'aws4_request')).update(`AWS4-HMAC-SHA256\n${now}\n${scope}\n${sha(canonical)}`).digest('hex')
  return { u, path, now, scope, sign }
}
/** Works with every S3-compatible storage that supports signature version 4 and addresses with the bucket in the path. */
export function call(s: S3, method: 'PUT' | 'DELETE' | 'HEAD' | 'GET', key: string, file?: { path: string; sha256: string }, query = ''): Promise<string> {
  const { u, path, now, scope, sign } = parts(s, key), body = file?.sha256 ?? sha('')
  const h: Record<string, string> = { host: u.host, 'x-amz-content-sha256': body, 'x-amz-date': now }
  if (file && s.lockDays) {
    h['x-amz-object-lock-mode'] = 'COMPLIANCE'
    h['x-amz-object-lock-retain-until-date'] = new Date(Date.now() + s.lockDays * 86400e3).toISOString()
    h['x-amz-checksum-sha256'] = Buffer.from(file.sha256, 'hex').toString('base64')
  }
  const names = Object.keys(h).sort(), signed = names.join(';')
  const signature = sign([method, path, query, ...names.map(n => `${n}:${h[n]}`), '', signed, body].join('\n'))
  return new Promise((resolve, reject) => {
    const q = (u.protocol === 'https:' ? httpsRequest : httpRequest)({ host: u.hostname, port: u.port || undefined, method, path: query ? `${path}?${query}` : path, timeout: 60_000, headers: { ...h, ...(file ? { 'content-length': statSync(file.path).size } : {}), Authorization: `AWS4-HMAC-SHA256 Credential=${s.accessKey}/${scope}, SignedHeaders=${signed}, Signature=${signature}` } }, res => {
      let text = ''
      res.on('data', d => { text += d }); res.on('error', reject)
      res.on('end', () => res.statusCode! < 300 || (method === 'DELETE' && res.statusCode === 404) ? resolve(text) : reject(new Error(`Storage answered ${res.statusCode} ${/<Code>([^<]+)/.exec(text)?.[1] ?? ''}`.trim())))
    })
    q.on('error', reject); q.on('timeout', () => q.destroy(new Error('Storage timeout')))
    if (file) createReadStream(file.path).on('error', e => q.destroy(e)).pipe(q); else q.end()
  })
}
/** Whether the bucket can keep files that nobody may delete before their time. It has to be chosen when the bucket is made. */
export const locking = (s: S3): Promise<boolean> => call({ ...s, prefix: '' }, 'GET', '', undefined, 'object-lock=').then(t => /<ObjectLockEnabled>Enabled/.test(t), e => { if (/ 404 |NotFound/.test((e as Error).message)) return false; throw e })
/** Address that allows reading one object for an hour. */
export function readUrl(s: S3, key: string): string {
  const { u, path, now, scope, sign } = parts(s, key)
  const query = [['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'], ['X-Amz-Credential', `${s.accessKey}/${scope}`], ['X-Amz-Date', now], ['X-Amz-Expires', '3600'], ['X-Amz-SignedHeaders', 'host']].map(([k, v]) => `${k}=${enc(v!)}`).join('&')
  return `${u.origin}${path}?${query}&X-Amz-Signature=${sign(['GET', path, query, `host:${u.host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n'))}`
}
