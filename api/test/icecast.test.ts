import assert from 'node:assert/strict'
import { test } from 'node:test'
process.env.DATABASE_URL ??= 'postgres://unused'
process.env.ORCA_MASTER_KEY ??= 'x'.repeat(40)
const { defaultConfig, importXml, mask, unmask, renderIcecast, renderKh, validateConfig, Mount, MASK } = await import('../src/icecast.ts')

const ctx = { dataDir: '/data/i', webRoot: '/w', adminRoot: '/a', reportDb: '/r.xml', geoipPath: null, hasCertificate: false }

test('render and import give back the same configuration', () => {
  const c = defaultConfig('radio.example.org')
  c.mounts.push(Mount.parse({
    mountName: '/živě.mp3', streamName: 'Rádio "A" & <B>', maxListeners: 5, fallbackMount: '/b.mp3', fallbackOverride: 'own', dumpFile: 'z-%F.mp3', dumpFileInterpolation: 'strftime',
    roles: [{ type: 'static', allowMethods: ['source', 'put'], allowWeb: false, options: { username: 'dj', password: 'p&"w' }, onDenyAction: 'redirect', onDenyArgument: '/x' }, { type: 'anonymous', denyAll: true }],
    events: [{ trigger: 'source-connect', type: 'exec', executable: '/x', arguments: ['a b'] }],
  }))
  c.relays.push({ localMount: '/r.mp3', onDemand: true, upstreams: [{ type: 'normal', uri: 'http://a.example/x', server: null, port: null, mount: null, username: null, password: null, bindAddress: null, relayShoutcastMetadata: true }] })
  const back = importXml(renderIcecast(c, ctx), c).config
  assert.deepEqual(JSON.parse(JSON.stringify(back)), JSON.parse(JSON.stringify(c)))
})
test('secrets are masked and restored by identity, not position', () => {
  const c = defaultConfig()
  c.mounts.push(Mount.parse({ mountName: '/a', password: 'aaa' }), Mount.parse({ mountName: '/b', password: 'bbb' }))
  const m = mask(c)
  assert.equal(m.authentication.adminPassword, MASK)
  assert.ok(!JSON.stringify(m).includes('bbb'))
  m.mounts.reverse()
  assert.deepEqual(unmask(m, c).mounts.map(x => x.password), ['bbb', 'aaa'])
})
test('validation finds loops, duplicate ports and default passwords', () => {
  const c = defaultConfig()
  c.mounts.push(Mount.parse({ mountName: '/a', fallbackMount: '/b' }), Mount.parse({ mountName: '/b', fallbackMount: '/a' }))
  c.listenSockets.push({ ...c.listenSockets[0]!, id: 'x' })
  c.authentication.sourcePassword = 'hackme'
  const codes = validateConfig(c).errors.map(e => e.code)
  for (const code of ['fallback_loop', 'port_in_use', 'default_password']) assert.ok(codes.includes(code), code)
  assert.deepEqual(validateConfig(defaultConfig('radio.cz')).errors, [])
})
test('old 2.4 style files import', () => {
  const { config } = importXml(`<icecast><hostname>x.cz</hostname><limits><clients>10</clients><sources>2</sources></limits><authentication><source-password>s</source-password><admin-password>a</admin-password></authentication>
    <listen-socket><port>8000</port></listen-socket><listen-socket><port>8443</port><ssl>1</ssl></listen-socket>
    <mount><mount-name>/l</mount-name><no-yp>1</no-yp><fallback-override>1</fallback-override><authentication type="url"><option name="listener_add" value="http://a/b"/></authentication></mount>
    <paths><alias source="/" dest="/status.xsl"/></paths><logging><loglevel>4</loglevel></logging></icecast>`, defaultConfig())
  assert.equal(config.listenSockets[1]!.tls, 'rfc2818')
  assert.equal(config.mounts[0]!.public, 'no')
  assert.equal(config.mounts[0]!.fallbackOverride, 'all')
  assert.equal(config.mounts[0]!.roles[0]!.options.clientAdd, 'http://a/b')
  assert.equal(config.logging.logLevel, 'debug')
  assert.throws(() => importXml('<!DOCTYPE x [<!ENTITY a "b">]><icecast/>', defaultConfig()))
})
test('KH output is well formed', () => assert.match(renderKh(defaultConfig(), ctx), /<\/icecast>\n$/))
