import assert from 'node:assert/strict'
import { createECDH, randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { test } from 'node:test'

process.env.DATABASE_URL ??= 'postgres://unused'
process.env.ORCA_MASTER_KEY ??= 'x'.repeat(40)
const { encrypt } = await import('../src/crypto.ts'), { pool } = await import('../src/db.ts'), { deliver, testMessage } = await import('../src/notify.ts'), { allowedEndpoint } = await import('../src/push.ts'), { plain } = await import('../src/sms.ts'), { sendMail } = await import('../src/mail.ts')

type Call = { url: string; headers: Record<string, string>; body: string }
/** Catches what would go to the outside service. */
async function caught(type: string, config: object, answers: [number, string][] = [[200, '{}']], severity = 'critical'): Promise<Call[]> {
  const calls: Call[] = [], real = globalThis.fetch
  globalThis.fetch = (async (url: string, i: RequestInit) => { const [status, text] = answers[Math.min(calls.length, answers.length - 1)]!; calls.push({ url: String(url), headers: Object.fromEntries(new Headers(i.headers)), body: i.body instanceof Uint8Array ? 'binary' : String(i.body ?? '') }); return new Response(status === 204 ? null : text, { status }) }) as typeof fetch
  const m = { event: 'opened', severity, subject: 'KRITICKÉ: Rádio <Ž>: vysílání stojí', lines: [['Pravděpodobná příčina', 'Není zdroj'], ['Začátek', 'teď']], data: { id: 'i1' } } as never
  try { await deliver({ type, config_enc: encrypt(JSON.stringify(config)) }, m) } finally { globalThis.fetch = real }
  return calls
}

test('Telegram, Slack and Teams get the shape they document', async () => {
  const [t] = await caught('telegram', { botToken: '1:abc', chatId: '-100' })
  assert.equal(t!.url, 'https://api.telegram.org/bot1:abc/sendMessage'); assert.equal(JSON.parse(t!.body).chat_id, '-100'); assert.match(JSON.parse(t!.body).text, /vysílání stojí\n\nPravděpodobná/)
  const [s] = await caught('slack', { url: 'https://hooks.slack.com/x' })
  assert.match(JSON.parse(s!.body).attachments[0].text, /Rádio &lt;Ž&gt;/)
  const [c] = await caught('teams', { url: 'https://x.example/hook' }), card = JSON.parse(c!.body).attachments[0]
  assert.equal(card.contentType, 'application/vnd.microsoft.card.adaptive'); assert.deepEqual(card.content.body[1].facts[1], { title: 'Začátek', value: 'teď' })
})
test('SMS providers', async () => {
  const to = ['+420601000000'], g = await caught('sms', { provider: 'gosms', clientId: 'a', clientSecret: 'b', channel: 6, to }, [[200, '{"access_token":"tok"}'], [201, '{"recipients":{"invalid":[]}}']])
  assert.equal(g[1]!.headers.authorization, 'Bearer tok'); assert.deepEqual(JSON.parse(g[1]!.body), { message: 'KRITICKE: Radio <Z>: vysilani stoji\nNeni zdroj', recipients: '+420601000000', channel: 6 })
  const [b] = await caught('sms', { provider: 'smsbrana', login: 'l', password: 'p', to }, [[200, '<result><err>0</err></result>']])
  const p = new URLSearchParams(b!.body); assert.equal(p.get('action'), 'send_sms'); assert.match(p.get('auth')!, /^[0-9a-f]{32}$/); assert.equal(p.get('password'), null)
  await assert.rejects(caught('sms', { provider: 'smsbrana', login: 'l', password: 'p', to }, [[200, '<result><err>3</err></result>']]), /error 3/)
  const [t] = await caught('sms', { provider: 'twilio', accountSid: 'AC1', authToken: 't', from: '+1500', to }, [[201, '{}']])
  assert.match(t!.url, /Accounts\/AC1\/Messages\.json$/); assert.equal(new URLSearchParams(t!.body).get('From'), '+1500')
  const [h] = await caught('sms', { provider: 'http', url: 'https://gw.example/s?n={to}', method: 'POST', contentType: 'application/json', body: '{"t":"{text}"}', to })
  assert.equal(h!.url, 'https://gw.example/s?n=%2B420601000000'); assert.match(JSON.parse(h!.body).t, /\n/)
  assert.equal(plain('Příliš – žluťoučký 😀'), 'Prilis - zlutoucky ??')
})
test('one failing number does not repeat the message to the others', async () => {
  const c = { provider: 'http', url: 'https://gw.example/{to}/{text}', method: 'GET', contentType: 'text/plain', to: ['+420601000000', '+420602000000'] }
  assert.equal((await caught('sms', c, [[500, 'no'], [200, 'ok']])).length, 2)
  await assert.rejects(caught('sms', c, [[500, 'no']]), /answered 500/)
})
test('push services', async () => {
  const [n] = await caught('push', { provider: 'ntfy', server: 'https://ntfy.sh', topic: 'x', token: 'tk' }); assert.equal(JSON.parse(n!.body).priority, 5); assert.equal(n!.headers.authorization, 'Bearer tk')
  const [p] = await caught('push', { provider: 'pushover', token: 't', user: 'u', emergency: true }); assert.equal(new URLSearchParams(p!.body).get('retry'), '60')
  const ec = createECDH('prime256v1'); ec.generateKeys()
  const saved = new Map<string, string>(), asked: string[] = []
  pool.query = (async (t: string, a: unknown[] = []) => { asked.push(t); if (/^insert into settings/.test(t)) saved.set('k', a[0] as string); return { rows: /from settings/.test(t) ? saved.has('k') ? [{ value: JSON.parse(saved.get('k')!) }] : [] : /from push_subscriptions p/.test(t) ? [{ id: 's', endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: ec.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') } }] : [], rowCount: 0 } }) as never
  const [w] = await caught('push', { provider: 'browser', userIds: ['u'] }, [[201, '']]); assert.equal(w!.headers['content-encoding'], 'aes128gcm'); assert.match(w!.headers.authorization!, /^vapid t=/); assert.equal(w!.headers.urgency, 'high')
  await assert.rejects(caught('push', { provider: 'browser', userIds: ['u'] }, [[410, '']]), /no longer/); assert.ok(asked.some(t => /^delete from push_subscriptions/.test(t)))
  for (const [u, ok] of [['https://fcm.googleapis.com/x', true], ['https://updates.push.services.mozilla.com/x', true], ['https://web.push.apple.com/x', true], ['http://fcm.googleapis.com/x', false], ['https://127.0.0.1/x', false], ['https://fcm.googleapis.com.evil.example/x', false], ['https://fcm.googleapis.com:8000/', false]] as const) assert.equal(allowedEndpoint(u), ok, u)
})
test('a secret in the address never reaches the error', async () => {
  await assert.rejects(caught('telegram', { botToken: '1:TAJNE', chatId: '1' }, [[401, '{"description":"Unauthorized"}']]), e => /401/.test((e as Error).message) && !/TAJNE/.test((e as Error).message))
})
test('e-mail goes out over SMTP', async () => {
  let mail = ''
  const srv = createServer(s => { let data = false; s.write('220 x\r\n'); s.on('data', d => { const t = d.toString(); if (data) { mail += t; if (/\r\n\.\r\n$/.test(mail)) { data = false; s.write('250 ok\r\n') } return } if (/^DATA/.test(t)) { data = true; s.write('354 go\r\n') } else if (/^QUIT/.test(t)) s.end('221 bye\r\n'); else s.write('250 ok\r\n') }) })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const m = testMessage('cs')
  await sendMail('a@example.org, b@example.org', m.subject, m.lines[0]![1], { host: '127.0.0.1', port: (srv.address() as { port: number }).port, security: 'none', username: null, password: null, from: 'orca@example.org' })
  srv.close()
  assert.match(mail, /To: a@example\.org, b@example\.org/); assert.match(mail, /Subject: =\?UTF-8/)
})
