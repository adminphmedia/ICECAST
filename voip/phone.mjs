// Keeps Asterisk running with the lines set in the administration and reports calls. When the administration is away, phones go on with the last settings.
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

const API = process.env.ORCA_API_URL ?? 'http://127.0.0.1:8080', TOKEN = process.env.ORCA_NODE_TOKEN, DATA = '/data', ETC = '/etc/asterisk', LOG = '/var/log/asterisk/cdr-custom/orca.csv'

/** One stream for everybody who listens to the station by phone. It connects again by itself. */
function play(url) {
  const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-user_agent', 'ORCA-Phone/1.0', '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5', '-rw_timeout', '10000000', '-i', url, '-vn', '-ac', '1', '-ar', '8000', '-af', 'highpass=f=200,lowpass=f=3400,acompressor=threshold=-20dB:ratio=3:makeup=4dB,alimiter=limit=0.8:level=0', '-f', 's16le', '-'], { stdio: ['ignore', 'inherit', 'ignore'] })
  p.on('close', () => setTimeout(() => play(url), 2000)); for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(s, () => { p.kill('SIGKILL'); process.exit(0) })
}
const cli = c => new Promise(r => execFile('asterisk', ['-rx', c], { timeout: 10_000 }, (e, out) => r(e ? '' : out)))
const line = v => String(v ?? '').replace(/[\r\n;]/g, ''), call = (path, o = {}) => fetch(API + path, { ...o, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20_000) })

/** Files of Asterisk. It only takes calls from the operator and never calls out. */
function files(c) {
  const t = c.trunk, port = t.port ?? 5060, server = `sip:${line(t.host)}:${port}${t.transport === 'udp' ? '' : `\\;transport=${t.transport}`}`, stations = [...new Set(c.lines.flatMap(l => [l.stationId, ...l.menu.map(m => m.stationId)]).filter(Boolean))]
  const ext = c.lines.map((l, i) => {
    const first = l.stationId ?? l.menu[0]?.stationId, menu = l.menu.map(m => `exten => ${m.digit},1,Set(CHANNEL(accountcode)=${m.stationId})\n same => n,Goto(listen-${i},s,on)`).join('\n')
    return `[listen-${i}]\nexten => s,1,Answer()\n same => n,Wait(0.5)\n${l.greeting ? ` same => n,Background(${DATA}/greeting-${l.greeting})\n` : ''}${l.menu.length ? ' same => n,WaitExten(6)\n' : ''}${first ? ` same => n,Set(CHANNEL(accountcode)=${first})\n` : ''} same => n(on),Set(TIMEOUT(digit)=2)\n same => n,Set(CDR(userfield)=${i})\n same => n,WaitExten(${c.maxMinutes * 60},m(st-\${CHANNEL(accountcode)}))\n same => n,Hangup()\n${menu}\nexten => i,1,Goto(s,on)\nexten => t,1,Goto(s,on)\n`
  })
  // Operators send the number with or without + and the code of the country, so the last digits decide.
  const route = c.lines.map((l, i) => `${l.number === '*' ? ' same => n,Goto(listen-' + i + ',s,1)' : ` same => n,GotoIf($["\${CLEAN:-${l.number.length}}" = "${l.number}"]?listen-${i},s,1)`}`).join('\n')
  return {
    'asterisk.conf': '[directories]\nastetcdir => /etc/asterisk\nastdbdir => /data\n[options]\nverbose = 0\n', 'logger.conf': '[logfiles]\nconsole => error,warning\n', 'cdr.conf': '[general]\nenable=yes\nunanswered=no\n', 'cdr_custom.conf': '[mappings]\norca.csv => ${CDR(uniqueid)}|${CDR(accountcode)}|${CDR(userfield)}|${CDR(src)}|${CDR(start,u)}|${CDR(billsec)}|${CDR(disposition)}\n',
    'modules.conf': `[modules]\nautoload=no\n${['res_timing_timerfd', 'res_sorcery_config', 'res_sorcery_memory', 'res_sorcery_astdb', 'res_pjproject', 'res_pjsip', 'res_pjsip_session', 'res_pjsip_pubsub', 'res_pjsip_sdp_rtp', 'res_pjsip_outbound_registration', 'res_pjsip_outbound_authenticator_digest', 'res_pjsip_authenticator_digest', 'res_pjsip_endpoint_identifier_ip', 'res_pjsip_endpoint_identifier_user', 'res_pjsip_caller_id', 'res_pjsip_dtmf_info', 'res_pjsip_rfc3326', 'res_pjsip_registrar', 'res_pjsip_logger', 'res_rtp_asterisk', 'res_srtp', 'res_musiconhold', 'chan_pjsip', 'pbx_config', 'codec_ulaw', 'codec_alaw', 'codec_g722', 'codec_gsm', 'codec_resample', 'format_wav', 'format_pcm', 'format_sln', 'app_echo', 'app_record', 'func_callerid', 'func_cdr', 'func_channel', 'func_timeout', 'func_groupcount', 'func_strings', 'func_logic', 'cdr_custom', 'bridge_simple'].map(m => `load => ${m}.so`).join('\n')}\n`,
    // Read by Asterisk although nothing in them is needed.
    ...Object.fromEntries(['stasis', 'udptl', 'acl', 'indications', 'features', 'cel', 'ccss', 'pjproject'].map(n => [`${n}.conf`, '[general]\n'])),
    'rtp.conf': '[general]\nrtpstart=10000\nrtpend=10199\n', 'musiconhold.conf': stations.map(id => `[st-${id}]\nmode=custom\napplication=/usr/bin/node /opt/orca/phone.mjs play ${line(c.streams[id])}\nformat=slin\n`).join('\n'),
    'pjsip.conf': `[global]\ntype=global\nuser_agent=ORCA-Phone\n[transport]\ntype=transport\nprotocol=${t.transport}\nbind=0.0.0.0:${c.listenPort}\n${c.publicIp ? `external_media_address=${line(c.publicIp)}\nexternal_signaling_address=${line(c.publicIp)}\nlocal_net=10.0.0.0/8\nlocal_net=172.16.0.0/12\nlocal_net=192.168.0.0/16\n` : ''}[operator]\ntype=endpoint\ntransport=transport\ncontext=incoming\ndisallow=all\nallow=alaw,ulaw,g722\naors=operator\ndirect_media=no\nrtp_symmetric=yes\nforce_rport=yes\nrewrite_contact=yes\nrtp_timeout=60\nmoh_suggest=default\n${t.username ? 'outbound_auth=operator\n' : ''}[operator]\ntype=aor\ncontact=${server}\n[operator]\ntype=identify\nendpoint=operator\n${[t.host, ...t.addresses].map(a => `match=${line(a)}`).join('\n')}\n${t.username ? `[operator]\ntype=auth\nauth_type=userpass\nusername=${line(t.username)}\npassword=${String(t.password ?? '').replace(/[\r\n]/g, '').replace(/;/g, '\\;')}\n` : ''}${t.register ? `[operator]\ntype=registration\ntransport=transport\noutbound_auth=operator\nserver_uri=${server}\nclient_uri=sip:${line(t.username)}@${line(t.host)}:${port}\ncontact_user=${line(t.username)}\nretry_interval=30\nforbidden_retry_interval=300\nexpiration=300\n` : ''}`,
    'extensions.conf': `[general]\nstatic=yes\n[incoming]\nexten => _[+0-9a-zA-Z].,1,Set(CLEAN=\${FILTER(0-9,\${EXTEN})})\n same => n,Set(GROUP()=calls)\n same => n,GotoIf($[\${GROUP_COUNT(calls)} > ${c.maxCalls}]?full)\n same => n,Set(TIMEOUT(absolute)=${c.maxMinutes * 60 + 60})\n${route}\n same => n,Hangup(1)\n same => n(full),Hangup(17)\n${ext.join('')}`,
  }
}
async function greeting(id) {
  const to = `${DATA}/greeting-${id}.wav`; if (existsSync(to)) return
  const r = await call(`/api/v1/voip/greetings/${id}`); if (!r.ok) throw new Error(`greeting: HTTP ${r.status}`)
  writeFileSync(`${DATA}/in`, Buffer.from(await r.arrayBuffer())); await new Promise((ok, no) => execFile('ffmpeg', ['-y', '-loglevel', 'error', '-i', `${DATA}/in`, '-ac', '1', '-ar', '8000', '-af', 'loudnorm=I=-18:TP=-2', '-c:a', 'pcm_s16le', `${DATA}/new.wav`], { timeout: 60_000 }, e => e ? no(e) : ok())); renameSync(`${DATA}/new.wav`, to)
}
async function main() {
  mkdirSync(DATA, { recursive: true }); mkdirSync(ETC, { recursive: true }); mkdirSync('/var/log/asterisk/cdr-custom', { recursive: true })
  let ast = null, now = '', error = null, sent = 0; const state = `${DATA}/config.json`; try { sent = Number(readFileSync(`${DATA}/sent`, 'utf8')) } catch { /* the first run */ }
  let c = existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')) : null
  const apply = async () => {
    const key = createHash('sha256').update(JSON.stringify(c)).digest('hex'); if (key === now) { if (c?.enabled && !ast) start(); return }
    if (!c.enabled) { now = key; ast?.kill('SIGTERM'); return }
    for (const l of c.lines) if (l.greeting) await greeting(l.greeting)
    for (const [name, text] of Object.entries(files(c))) writeFileSync(`${ETC}/${name}`, text, { mode: 0o600 })
    // A new way to the operator needs a restart; the rest is changed while people listen.
    const way = JSON.stringify([c.trunk.transport, c.listenPort, c.publicIp, c.trunk.host]), was = ast?.way
    if (ast && was === way) for (const m of ['pjsip reload', 'module reload res_pjsip_outbound_registration', 'dialplan reload', 'moh reload']) await cli(m); else if (ast) ast.kill('SIGTERM')
    now = key; if (!ast) start(); ast.way = way
  }
  const start = () => { const p = spawn('asterisk', ['-f', '-C', `${ETC}/asterisk.conf`], { stdio: 'inherit' }); p.way = JSON.stringify([c.trunk.transport, c.listenPort, c.publicIp, c.trunk.host]); ast = p; p.on('close', () => { if (ast === p) ast = null }) }
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { ast?.kill('SIGTERM'); process.exit(0) })
  for (;;) {
    try {
      const calls = existsSync(LOG) ? readFileSync(LOG, 'utf8').split('\n').filter(Boolean) : [], fresh = calls.slice(sent > calls.length ? 0 : sent).slice(0, 500).map(l => l.split('|')).filter(f => f.length >= 7 && Number(f[4])).map(f => ({ id: f[0], stationId: f[1] || null, line: Number(f[2] || -1), caller: f[3], startedAt: new Date(Number(f[4]) * 1000).toISOString(), seconds: Number(f[5]) }))
      const reg = ast && c?.trunk.register ? await cli('pjsip show registrations') : '', ch = ast ? (await cli('core show channels concise')).split('\n').filter(Boolean).map(l => l.split('!')) : []
      const r = await call('/api/v1/voip/report', { method: 'POST', body: JSON.stringify({ running: !!ast, registered: c?.trunk?.register ? /\bRegistered\b/.test(reg) : null, error, active: ch.map(f => ({ stationId: f[8] || null, seconds: Number(f[11]) || 0 })), calls: fresh }) })
      if (r.ok) { if (sent > calls.length) sent = 0; sent = Math.min(calls.length, sent + 500); writeFileSync(`${DATA}/sent`, String(sent)); const v = (await r.json()).config; if (JSON.stringify(v) !== JSON.stringify(c)) { c = v; writeFileSync(state, JSON.stringify(c), { mode: 0o600 }) } }
    } catch (e) { console.error('Administration:', e.message) }
    try { if (c) await apply(); error = null } catch (e) { error = e.message.slice(0, 300); console.error('Phones:', error) }
    await new Promise(r => setTimeout(r, 5000))
  }
}

if (process.argv[2] === 'play') { play(process.argv[3]) } else await main()
