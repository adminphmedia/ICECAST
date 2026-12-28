import { accessOf, isLimited, tokenSecret, withToken } from './access.ts'
import type { Access } from './access.ts'
import { geoSha } from './geo.ts'
import { createHash } from 'node:crypto'
import { q, one, type Row } from './db.ts'
import { decrypt, derive } from './crypto.ts'
import { wakeNode } from './live.ts'
import { mergeRules, SERVER_PROBLEMS, type ArchiveStorage, type MonitorRules, type MonitorTarget, type ProbeTarget, type RecorderTarget } from './monitoring.ts'
import { masterMe } from './masterme.ts'
import { occurrences } from './schedule.ts'
import { edgeOutputs, relayAddresses } from './network.ts'
import { listenUrl } from './views.ts'
import { type IcecastConfig, Mount, renderIcecast, renderKh, type RenderContext } from './icecast.ts'

/** Everything a node needs to broadcast on its own. The agent stores it on disk, so an API outage does not stop anything. */
export type DesiredState = {
  /** Intro and fallback files served by Icecast. */
  webFiles: { id: string; sha256: string; ext: string }[]
  revision: number
  maintenance: boolean
  instances: { id: string; name: string; engine: string; port: number; adminUser: string; adminPassword: string; files: Record<string, string>; publicMounts: Record<string, { stationId: string | null; codec: string | null; bitrate: number | null }> }[]
  stations: { id: string; name: string; script: string; playlists: Record<string, string[]>; media: { id: string; sha256: string; ext: string }[]; sources: Record<string, { instanceId: string; mountName: string }>; outputs: string[]; forced: { outputId: string | null; sourceId: string; untilAt: string | null }[]; monitor: MonitorTarget; recorders: RecorderTarget[]
    /** Presenters whose entries are recorded on their own, whatever is on air. */
    takes?: { sourceId: string; instanceId: string; port: number; mountName: string; username: string; password: string }[]
    /** What the schedule of the next days puts on air. The agent follows it on its own, also without the API. */
    plan: { from: string; to: string; sourceId: string | null; playlistId: string | null; outputIds: string[] | null }[]
    /** When presenters may broadcast, by source. */
    windows: Record<string, { from: string; to: string }[]>; dj: DjState | null
    /** Chooses the way of processing by what is heard: seconds before it changes. */
    byContent?: { holdSeconds: number } | null
    /** Sources whose sound is judged. Without `act` the score is only shown. */
    quality?: Record<string, { act: boolean; minScore: number; holdSeconds: number; returnSeconds: number }>
    /** Sources received over several links. */
    joined?: string[]
    hls: { outputId: string; instanceId: string; mountName: string; segmentSeconds: number; bitrateKbps: number; /** The API makes a list of its own for every listener and needs to know what is in this one. */ feed?: boolean }[]
    /** Sources with marks of advertising breaks. */
    marks?: Record<string, string> }[]
  probes: ProbeTarget[]; probeSeconds: number
  storage: ArchiveStorage | null
  /** Stations with a limited access, and the database of countries for them. */
  gates: Record<string, { countryMode: 'off' | 'allow' | 'deny'; countries: string[]; allowNetworks: string[]; denyNetworks: string[]; tokenSecret: string | null; maxPerIp: number | null; relayPass?: string }>; geo: string | null
  /** Files of stations that would move here after a failure of their server. */
  spare: { id: string; media: { id: string; sha256: string; ext: string }[] }[]
}

export type DjTrack = { id: string; ext: string; artist: string | null; title: string; seconds: number | null; cueIn: number | null; cueOut: number | null; gainDb: number; weight: number; category: string | null; folder: string; /** Never chosen as music. */ spot?: boolean
  /** Own way of beginning and ending. `overlap` = the next song begins this many seconds before the end. */
  fadeIn?: number; fadeOut?: number; overlap?: number; loudEnd?: number }
export type DjPlaylist = {
  id: string; name: string; kind: 'rotation' | 'songs' | 'minutes' | 'hourly' | 'plan'; order: 'shuffle' | 'random' | 'sequential'; weight: number; everySongs: number; everyMinutes: number; atMinute: number; interrupt: boolean; music: boolean
  days: number[]; fromTime: string | null; toTime: string | null; trackIds: string[]
  /** A group: songs come from these playlists, `songs` from each in turn. */
  members?: { playlistId: string; songs: number }[]
  /** Advertising: plays only between these times. */
  startsAt?: string; endsAt?: string
}
export type DjState = { sourceId: string; timezone: string; crossfadeSeconds: number; artistMinutes: number; titleMinutes: number; playlists: DjPlaylist[]; tracks: DjTrack[]
  /** The next song begins when the one before it gets quiet. */
  smart?: boolean
  /** Voices recorded in advance, to be mixed between two songs. */
  voices?: { id: string; name: string; fileId: string; ext: string; cueIn: number; cueOut: number; gainDb: number; playAt: string | null; beforeFileId: string | null; afterFileId: string | null; overlapStart: number; overlapEnd: number; duckDb: number; fadeSeconds: number }[] }

export const NODE_DATA = '/data'
export const engineSecret = (instanceId: string) => derive(`engine:${instanceId}`)
export const outputSecret = (outputId: string) => derive(`output:${outputId}`)
export const ENGINE_USER = 'orca-engine'

/** Liquidsoap string literal. '#' is escaped because "#{...}" would be evaluated. */
const liq = (s: string) => JSON.stringify(s).replaceAll('#', '\\x23')
const f = (n: number) => { const s = String(Number(n)); return /[.e]/.test(s) ? s : `${s}.` }

export const mimeOf: Record<string, string> = { mp3: 'audio/mpeg', aac: 'audio/aac', 'he-aac': 'audio/aac', 'he-aac-v2': 'audio/aac', opus: 'audio/ogg', vorbis: 'audio/ogg', flac: 'audio/ogg' }

function encoder(p: Row): string {
  const rate = p.sampleRate as number, ch = p.channels as number, br = (p.bitrateKbps ?? 128) as number
  switch (p.codec) {
    case 'mp3': return p.vbr ? `%mp3.vbr(samplerate=${rate}, stereo=${ch === 2}, quality=${br >= 192 ? 2 : br >= 128 ? 4 : 6})` : `%mp3(bitrate=${br}, samplerate=${rate}, stereo=${ch === 2})`
    case 'aac': case 'he-aac': case 'he-aac-v2': {
      const profile = { aac: 2, 'he-aac': 5, 'he-aac-v2': 29 }[p.codec as string]
      return `%external(process=${liq(`fdkaac -S -p ${profile} -b ${br * 1000} -f 2 -I -o - -`)}, samplerate=${rate}, channels=${ch}, header=true, restart_on_crash=true)`
    }
    case 'opus': return `%ogg(%opus(bitrate=${br}, samplerate=48000, channels=${ch}, application="audio"))`
    case 'vorbis': return `%ogg(%vorbis.cbr(bitrate=${br}, samplerate=${rate}, channels=${ch}))`
    case 'flac': return `%ogg(%flac(samplerate=${rate}, channels=${ch}, compression=5, bits_per_sample=16))`
  }
  throw new Error(`Unknown codec ${p.codec}`)
}

function processing(v: string, p: Row): string[] {
  if (!p?.enabled) return [`${v} = limit(threshold=-1., ${v})`]
  const out: string[] = []
  if (p.inputGainDb) out.push(`${v} = amplify(lin_of_dB(${f(p.inputGainDb)}), ${v})`)
  if (p.balanceDb) out.push(`${v} = stereo.pan(${f(Math.max(-1, Math.min(1, p.balanceDb / 12)))}, ${v})`)
  // Anything below 5 Hz is a fault of the sound card, not sound.
  if (p.removeDc) out.push(`${v} = filter.iir.butterworth.high(frequency=5., order=1, ${v})`)
  if (p.highpassHz) out.push(`${v} = filter.iir.butterworth.high(frequency=${f(p.highpassHz)}, order=2, ${v})`)
  if (p.lowpassHz) out.push(`${v} = filter.iir.butterworth.low(frequency=${f(p.lowpassHz)}, order=2, ${v})`)
  for (const e of p.equalizer ?? []) if (e.gainDb) out.push(`${v} = filter.iir.eq.peak(frequency=${f(e.frequency)}, gain=${f(e.gainDb)}, q=${f(e.q)}, ${v})`)
  if (p.agc?.enabled) out.push(`${v} = normalize(lufs=true, track_sensitive=false, target=${f(p.agc.targetLufs)}, up=${f({ slow: 30, medium: 10, fast: 4 }[p.agc.speed as string] ?? 10)}, down=${f({ slow: 1, medium: 0.4, fast: 0.1 }[p.agc.speed as string] ?? 0.4)}, gain_min=${f(-p.agc.maxGainDb)}, gain_max=${f(p.agc.maxGainDb)}, ${v})`)
  if (p.multiband?.enabled && p.multiband.bands.length) out.push(`${v} = compress.multiband(limit=false, ${v}, [${[...p.multiband.bands].sort((a: Row, b: Row) => a.frequency - b.frequency).map((b: Row) => `{frequency=${f(b.frequency)}, attack=${f(b.attackMs)}, release=${f(b.releaseMs)}, ratio=${f(b.ratio)}, threshold=${f(b.thresholdDb)}, gain=${f(b.gainDb)}}`).join(', ')}])`)
  if (p.compressor?.enabled) out.push(`${v} = compress(threshold=${f(p.compressor.thresholdDb)}, ratio=${f(p.compressor.ratio)}, attack=${f(p.compressor.attackMs)}, release=${f(p.compressor.releaseMs)}, ${v})`)
  if (p.stereoWidth && p.stereoWidth !== 1) out.push(`${v} = stereo.width(${f(p.stereoWidth - 1)}, ${v})`)
  if (p.normalize?.enabled) out.push(`${v} = normalize(lufs=true, track_sensitive=false, target=${f(p.normalize.targetLufs)}, ${v})`)
  // The program and its presets are copied by the administrator to /data/tools; it is not part of this server.
  if (p.stereoTool?.enabled) out.push(`${v} = if file.exists("${NODE_DATA}/tools/stereo_tool") then (pipe(process=${liq(`${NODE_DATA}/tools/stereo_tool - - -q -s ${NODE_DATA}/tools/${p.stereoTool.preset}`)}, buffer=0.5, restart=true, restart_on_error=true, ${v}):source(audio=pcm(stereo))) else ${v} end`)
  // Built into the image. A server that was not updated yet leaves it out.
  if (p.masterMe?.enabled) out.push('%ifdef ladspa.master_me', `${v} = (ladspa.master_me(${masterMe(p.masterMe)}, ${v}):source(audio=pcm(stereo)))`, '%endif')
  if (p.outputGainDb) out.push(`${v} = amplify(lin_of_dB(${f(p.outputGainDb)}), ${v})`)
  // The limiter is always last and cannot be switched off: it protects against clipping.
  out.push(`${v} = limit(threshold=${f(p.limiter?.enabled ? Math.min(0, p.limiter.thresholdDb) : -1)}, ${v})`)
  return out
}

type Ctx = { schedule: Row[]; playlists: Row[]; instances: Row[]; sources: Row[]; outputs: Row[]; profiles: Map<string, Row>; allOutputs: Row[]; /** Outputs of stations from other servers. */ edges: Row[]; campaigns: Row[]; voices: Row[] }
export const portOf = (i: Row) => (i.active as IcecastConfig).listenSockets.find(s => s.type === 'normal' && !s.shoutcastCompat)!.port

export function routesFor(station: Row, outputId: string, sources: Row[]): Row[] {
  const enabled = sources.filter(s => s.enabled)
  const routes = ((station.routing.routes ?? []) as Row[]).filter(r => r.outputId === outputId)
  if (!routes.length) return [...enabled].sort((a, b) => a.priority - b.priority)
  return routes.sort((a, b) => a.priority - b.priority).map(r => enabled.find(s => s.id === r.sourceId)).filter(Boolean) as Row[]
}

function sourceUrl(s: Row, ingest: Row, ctx: Ctx): string | null {
  if (s.data.kind === 'pull') return s.data.url
  if (s.data.kind === 'push') return `http://${ENGINE_USER}:${engineSecret(ingest.id)}@127.0.0.1:${portOf(ingest)}${encodeURI(s.data.mountName)}`
  if (s.data.kind === 'station') {
    const o = ctx.allOutputs.find(o => o.station_id === s.data.stationSourceId && o.enabled && o.instance_id && o.data.type === 'icecast')
    if (!o) return null
    const local = ctx.instances.find(i => i.id === o.instance_id)
    return local ? `http://127.0.0.1:${portOf(local)}${encodeURI(o.mount_name)}` : o.public_host ? `http://${o.public_host}:${portOf({ active: o.active })}${encodeURI(o.mount_name)}` : null
  }
  return null
}

export function stationScript(st: Row, ctx: Ctx): string {
  const sources = ctx.sources.filter(s => s.station_id === st.id && s.enabled)
  const outputs = ctx.outputs.filter(o => o.station_id === st.id && o.enabled && (o.data.type === 'hls' ? o.instance_id : o.profile_id && ['icecast', 'remote'].includes(o.data.type)))
  const ingest = ctx.instances[0]!
  const dir = `${NODE_DATA}/stations/${st.id}`
  const L = [
    `# ${st.name.replace(/[\r\n]/g, ' ')} - generated by ORCA STREAM`,
    '%include "/opt/orca/orca.liq"',
    'settings.log.stdout := true', 'settings.log.level := 3',
    'settings.server.socket := true', 'settings.server.socket.path := environment.get(default="/tmp/engine.sock", "ORCA_SOCKET")', 'settings.server.socket.permissions := 0o600', '',
  ]
  const usable: Row[] = [], djs: string[] = []
  sources.forEach((s, i) => {
    const n = `s${i}`, d = s.data
    if (d.kind === 'playlist') {
      if (!d.playlist?.fileIds?.length) return
      L.push(`${n} = playlist(id=${liq(`in_${s.id}`)}, mode=${liq(d.playlist.mode === 'random' ? 'randomize' : 'normal')}, reload_mode="watch", ${liq(`${dir}/${s.id}.m3u`)})`)
    } else if (d.kind === 'autodj') {
      L.push(`dj${i} = orca_dj(name=${liq(s.id)}, fade=${f(d.autodj?.crossfadeSeconds ?? 3)}${d.autodj?.transition === 'smart' ? ', overlap=true' : ''})`, `${n} = dj${i}.source`)
      djs.push(`dj${i}`)
    } else if (joined(s)) {
      const c = { status: `${dir}/links-${s.id}.json`, latencyMs: d.linkLatencyMs ?? 2000, links: [{ url: d.url, sdp: d.sdp }, ...(d.links ?? [])].map(l => l.sdp ? { sdp: l.sdp } : /^livewire:/.test(l.url) ? { sdp: livewireSdp(l.url) } : { url: ffmpegUrl(l.url) }) }
      L.push(`${n} = (input.external.rawaudio(id=${liq(`in_${s.id}`)}, samplerate=48000, channels=2, buffer=0.3, max=5., restart=true, restart_on_error=true, ${liq(`node --disable-warning=ExperimentalWarning /opt/orca/node/agent/src/join.ts ${Buffer.from(JSON.stringify(c)).toString('base64')}`)}):source(audio=pcm(stereo)))`)
    } else if (d.kind === 'pull' && !/^https?:/.test(d.url) || d.kind === 'pull' && /\.m3u8(\?|$)/.test(d.url) || d.demux) {
      // SRT, RTMP, RTSP, RTP, HLS and video: FFmpeg opens them and only the sound is used.
      L.push(`${n} = (input.ffmpeg(id=${liq(`in_${s.id}`)}, self_sync=false, max_buffer=5., poll_delay=2., ${/^(srt|rtmps?|https?):/.test(d.url) ? 'int_args=[("rw_timeout", 10000000)], ' : ''}${liq(ffmpegUrl(d.url))}):source(audio=pcm(stereo)))`)
    } else {
      const url = sourceUrl(s, ingest, ctx)
      if (!url) return
      L.push(`${n} = input.http(id=${liq(`in_${s.id}`)}, self_sync=false, max_buffer=5., poll_delay=2., timeout=${f(d.connectTimeout ?? 10)}, user_agent="ORCA-Engine/1.0", ${liq(url)})`)
    }
    // Everything downstream is stereo; mono studios are upmixed here.
    L.push(`g${i} = orca_guard(name=${liq(s.id)}, silence_db=${f(d.silenceThresholdDb ?? -50)}, silence_seconds=${f(['playlist', 'autodj'].includes(d.kind) ? 0 : d.silenceSeconds ?? 0)}, recovery=${f(['playlist', 'autodj'].includes(d.kind) || d.dj ? 0 : d.recoverySeconds ?? 30)}, max_switches=${['playlist', 'autodj'].includes(d.kind) ? 0 : st.routing.maxSwitchesPer10Min ?? 3}${typeof d.matchLufs === 'number' ? `, match_lufs=${f(d.matchLufs)}` : ''}${d.dj ? ', scheduled=true' : ''}${['playlist', 'autodj'].includes(d.kind) ? ', music=true' : ''}${d.quality?.allowMusic ? ', stays=false' : ''}, ${n})`)
    usable.push({ ...s, var: `g${i}` })
  })
  L.push('')
  L.push('ins = orca_inserts()', 'content_mode = ref("music")', '')
  // Every output has its own switch: any of them can be moved to another source without restarting the engine.
  // Manual selections live in files next to the script, so changing them does not change the script either.
  outputs.forEach((o, k) => {
    const v = `p${k}`, sw = `sw${k}`, p = ctx.profiles.get(o.profile_id) ?? { data: { channels: 2 } } as Row, d = o.data
    L.push(`${sw} = orca_switch(outputs=[${liq(o.id)}], forced=orca_saved(${liq(`${dir}/forced-${o.id}`)}), crossfade=${f(st.routing.crossfadeSeconds ?? 0.5)}, inserts=[ins], [${routesFor(st, o.id, usable).map(s => s.var).join(', ')}])`)
    L.push(`${v} = ${sw}.source`)
    if (!k) L.push(`b0 = ${v}`)
    const other = st.processing?.byContent
    if (st.processing?.enabled && other?.enabled) {
      L.push(`${v}s = ${v}`, ...processing(v, st.processing), ...processing(`${v}s`, { ...st.processing, ...other.speech, enabled: true }), `${v} = orca_by_content(mode=content_mode, ${v}, ${v}s)`)
    } else L.push(...processing(v, st.processing))
    if (!k) L.push(`a0 = ${v}`)
    if (d.gainDb) L.push(`${v} = limit(threshold=-1., amplify(lin_of_dB(${f(d.gainDb)}), ${v}))`)
    if (d.delaySeconds) L.push(`${v} = delay_line(${f(d.delaySeconds)}, ${v})`)
    if (st.data.customScript?.enabled) L.push(...String(st.data.customScript.code).replace(/\r/g, '').split('\n').map(x => k ? '' : x).filter(Boolean), `${v} = custom(${v})`)
    L.push(`${v} = mksafe(${v})`)
    if (d.type === 'hls') {
      const seg = d.hls?.segmentSeconds ?? 4, keep = Math.max(5, Math.round((d.hls?.windowMinutes ?? 1) * 60 / seg)), list = [...new Set((d.hls?.bitratesKbps ?? [128]) as number[])].sort((a, b) => a - b)
      const dirHls = `${NODE_DATA}/web${o.mount_name}`
      L.push(`output.file.hls(id=${liq(`out_${o.id}`)}, playlist="live.m3u8", segment_duration=${f(seg)}, segments=${keep}, segments_overhead=5, perm=0o644, dir_perm=0o755, persist_at=${liq(`${dirHls}/state.json`)}, on_start=fun () -> orca_event("output-up", [("output", ${liq(o.id)})]), ${liq(dirHls)}, [${list.map(b => `("a${b}", %ffmpeg(format="mpegts", %audio(codec="aac", b="${b}k", ar=${d.hls?.sampleRate ?? 48000}, channels=2)).{id3=true})`).join(', ')}], ${v})`, '')
      return
    }
    if (p.data.channels === 1) L.push(`${v} = mean(${v})`)
    const shout = d.type === 'remote' && d.remote.protocol === 'shoutcast'
    const common = `id=${liq(`out_${o.id}`)}, name=${liq(st.name)}, genre=${liq(st.data.genre ?? '')}, url=${liq(st.data.website ?? '')}, public=${!!d.public}${shout ? '' : `, description=${liq(st.data.description ?? '')}, format=${liq(mimeOf[p.data.codec]!)}`}, on_connect=fun () -> orca_event("output-up", [("output", ${liq(o.id)})]), on_disconnect=fun () -> orca_event("output-down", [("output", ${liq(o.id)})])`
    if (d.type === 'remote') {
      const r = d.remote
      L.push(`${shout ? 'output.shoutcast' : 'output.icecast'}(${common}, host=${liq(r.host)}, port=${r.port}, user=${liq(r.username ?? 'source')}, password=${liq(o.password_enc ? decrypt(o.password_enc) : '')}${shout ? '' : `, mount=${liq(r.mountName ?? '/stream')}`}${r.tls ? ', transport=http.transport.ssl()' : ''}, ${encoder(p.data)}, ${v})`)
    } else {
      const inst = ctx.instances.find(i => i.id === o.instance_id)
      if (inst) L.push(`output.icecast(${common}, host="127.0.0.1", port=${portOf(inst)}, user="source", password=${liq(outputSecret(o.id))}, mount=${liq(o.mount_name)}, send_icy_metadata=${!['opus', 'vorbis', 'flac'].includes(p.data.codec)}, ${encoder(p.data)}, ${v})`)
    }
    L.push('')
  })
  L.push(`orca_control(station=${liq(st.data.fallbackTitle || st.name)}, guards=[${usable.map(s => s.var).join(', ')}], switches=[${outputs.map((_, k) => `sw${k}`).join(', ')}], djs=[${djs.join(', ')}], inserts=[ins], mode=content_mode${outputs.length ? `, tap=orca_tap(name=${liq(`${dir}/tap`)}, b0, a0)` : ''})`)
  if (!outputs.length) L.push('output.dummy(blank())')
  return L.join('\n') + '\n'
}

/** Sources that arrive over more links, or as sound in a studio network, are put together by a separate small program. */
const joined = (s: Row) => s.data.kind === 'pull' && (!!s.data.links?.length || !!s.data.sdp || /^livewire:/.test(s.data.url ?? ''))
/** Livewire sends every channel to an address made from its number: stereo, 24 bits, 48 kHz. */
export function livewireSdp(url: string): string {
  const n = Number(/^livewire:\/\/(\d+)/.exec(url)?.[1] ?? 0)
  return `v=0\no=- ${n} 1 IN IP4 0.0.0.0\ns=Livewire ${n}\nc=IN IP4 239.192.${n >> 8}.${n & 255}/32\nt=0 0\nm=audio 5004 RTP/AVP 96\na=rtpmap:96 L24/48000/2\n`
}
/** SRT is told to wait for the studio instead of calling it when the address has no server name. */
const ffmpegUrl = (u: string) => /^srt:\/\/(0\.0\.0\.0|\[::\]|):/.test(u) && !/mode=/.test(u) ? `${u}${u.includes('?') ? '&' : '?'}mode=listener` : u

/** Programmes, times of presenters and music for the agent. Eight days ahead, renewed every day. */
function programme(st: Row, ctx: Ctx, sources: Row[], media: Row[]) {
  const tz = st.data.timezone || 'Europe/Prague', now = new Date(), list = occurrences(ctx.schedule.filter(r => r.station_id === st.id), new Date(now.getTime() - 60e3), new Date(now.getTime() + 8 * 86400e3), tz), auto = sources.find(s => s.data.kind === 'autodj')
  const span = (o: { from: Date; to: Date }) => ({ from: o.from.toISOString(), to: o.to.toISOString() })
  const plan = list.filter(o => o.kind !== 'info' && o.kind !== 'live').map(o => ({ ...span(o), sourceId: o.kind === 'source' ? o.refId : auto?.id ?? null, playlistId: o.kind === 'playlist' ? o.refId : null, outputIds: o.outputIds })).filter(o => o.sourceId && sources.some(s => s.id === o.sourceId))
  const windows: Record<string, { from: string; to: string }[]> = {}
  for (const s of sources.filter(s => s.data.dj)) {
    const w = (s.data.dj.windows ?? []) as { days: number[]; from: string; to: string }[], always = !w.length && !s.data.dj.onlySchedule
    // Ten minutes before the programme they can already connect.
    windows[s.id] = always ? [{ from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' }] : [
      ...occurrences(w.map((x, i) => ({ id: String(i), data: { days: x.days, date: null, startTime: x.from, durationMinutes: ((Number(x.to.slice(0, 2)) * 60 + Number(x.to.slice(3)) - Number(x.from.slice(0, 2)) * 60 - Number(x.from.slice(3)) + 1440) % 1440) || 1440, exceptions: {} } })), now, new Date(now.getTime() + 8 * 86400e3), tz).map(span),
      ...list.filter(o => o.kind === 'live' && o.refId === s.id).map(o => ({ from: new Date(o.from.getTime() - 600e3).toISOString(), to: o.to.toISOString() })),
    ]
  }
  const music = media.filter(m => m.station_id === st.id && m.kind === 'music'), ads = campaignsOf(st, ctx), spots = spotsOf(ads, media)
  const own = (m: Row) => Object.fromEntries(['fadeIn', 'fadeOut', 'overlap', 'loudEnd'].filter(k => typeof m.meta[k] === 'number').map(k => [k, m.meta[k]]))
  const dj: DjState | null = auto ? {
    sourceId: auto.id, timezone: tz, crossfadeSeconds: auto.data.autodj?.crossfadeSeconds ?? 3, artistMinutes: auto.data.autodj?.artistMinutes ?? 30, titleMinutes: auto.data.autodj?.titleMinutes ?? 120, smart: auto.data.autodj?.transition === 'smart',
    playlists: ctx.playlists.filter(p => p.station_id === st.id && p.enabled).map(p => ({ id: p.id, name: p.name, ...p.data, trackIds: p.data.members?.length ? [] : playlistTracks(p, music).map(m => m.id) })).concat(ads.map(c => ({ id: c.id, name: c.name, kind: 'minutes', order: 'shuffle', weight: 1, everySongs: 0, everyMinutes: c.data.everyMinutes, atMinute: 0, interrupt: false, music: false, days: c.data.weekdays, fromTime: c.data.hours?.from ?? null, toTime: c.data.hours?.to ?? null, startsAt: c.data.from, endsAt: c.data.to, trackIds: spots.filter(m => c.data.spotIds.includes(m.id)).map(m => m.id) }))),
    tracks: music.map(m => ({ id: m.id, ext: fileRef(m).ext, artist: m.meta.artist ?? null, title: m.meta.title ?? m.name.replace(/\.[^.]+$/, ''), seconds: m.meta.seconds ?? null, cueIn: m.meta.cueIn ?? null, cueOut: m.meta.cueOut ?? null, gainDb: m.meta.gainDb ?? 0, weight: m.meta.weight ?? 1, category: m.meta.category ?? null, folder: m.meta.folder ?? '', ...own(m) })).concat(spots.map(m => ({ id: m.id, ext: fileRef(m).ext, artist: null, title: m.meta.advertiser || m.name.replace(/\.[^.]+$/, ''), seconds: m.meta.seconds ?? null, cueIn: m.meta.cueIn ?? null, cueOut: m.meta.cueOut ?? null, gainDb: m.meta.gainDb ?? 0, weight: 1, category: null, folder: '', spot: true }) as never)),
    voices: ctx.voices.filter(v => v.station_id === st.id).flatMap(v => { const m = media.find(m => m.id === v.file_id); return m ? [{ id: v.id, name: v.name, fileId: m.id, ext: fileRef(m).ext, gainDb: m.meta.gainDb ?? 0, playAt: v.play_at?.toISOString() ?? null, beforeFileId: v.before_file_id, afterFileId: v.after_file_id, ...v.data }] : [] }),
  } : null
  return { plan, windows, dj }
}
/** Campaigns that this station puts on air. */
const campaignsOf = (st: Row, ctx: Ctx) => ctx.campaigns.filter(c => !c.data.stationIds.length || c.data.stationIds.includes(st.id))
const spotsOf = (ads: Row[], media: Row[]) => media.filter(m => m.kind === 'spot' && m.meta.status === 'approved' && ads.some(c => c.data.spotIds.includes(m.id)))
/** Chosen songs in their order, then everything from the chosen categories and folders. A group has the songs of its playlists. */
export function playlistTracks(p: Row, music: Row[], all: Row[] = [], seen = new Set<string>()): Row[] {
  if (p.data.members?.length) {
    if (seen.has(p.id)) return []
    seen.add(p.id)
    return [...new Set((p.data.members as { playlistId: string }[]).flatMap(m => { const l = all.find(x => x.id === m.playlistId); return l ? playlistTracks(l, music, all, seen) : [] }))]
  }
  const own = (p.data.fileIds as string[]).map(id => music.find(m => m.id === id)).filter((m): m is Row => !!m), has = new Set(own.map(m => m.id))
  return [...own, ...music.filter(m => !has.has(m.id) && ((p.data.categories ?? []).includes(m.meta.category) || (p.data.folders ?? []).some((f: string) => m.meta.folder === f || (m.meta.folder ?? '').startsWith(`${f}/`))))]
}

/** Mounts and relays that belong to stations. They are added to what the admin wrote by hand. */
export function managedMounts(inst: Row, ctx: Ctx, stations: Row[]): { mounts: Mount[]; relays: IcecastConfig['relays']; rates: Record<string, number> } {
  const mounts: Mount[] = [], relays: IcecastConfig['relays'] = [], rates: Record<string, number> = {}
  const denyAll = { type: 'anonymous', denyAll: true }
  for (const st of stations) {
    if (!st.active) continue
    if (inst.id === ctx.instances[0]?.id) {
      for (const s of ctx.sources.filter(s => s.station_id === st.id && s.enabled && s.data.kind === 'push')) {
        mounts.push(Mount.parse({
          managed: true, stationId: st.id, mountName: s.data.mountName, hidden: true, public: 'no', charset: s.data.charset ?? 'UTF-8', streamName: `${st.name} – ${s.data.name}`,
          roles: [
            { name: 'studio', type: 'static', matchMethods: ['source', 'put', 'get', 'post', 'options'], allowMethods: ['source', 'put', 'options'], allowAdmin: ['metadata', 'metadata.json', 'metadata.xsl'], allowWeb: false, options: { username: s.data.username || 'source', password: s.password_enc ? decrypt(s.password_enc) : derive(`unset:${s.id}`) } },
            { name: 'engine', type: 'static', matchMethods: ['get', 'head', 'options'], allowMethods: ['get', 'head', 'options'], allowWeb: true, options: { username: ENGINE_USER, password: engineSecret(inst.id) } },
            denyAll,
          ],
        }))
      }
    }
    for (const o of ctx.outputs.filter(o => o.station_id === st.id && o.enabled && o.instance_id === inst.id && o.data.type === 'icecast')) {
      const p = o.profile_id ? ctx.profiles.get(o.profile_id) : null
      const limits = [o.data.maxListeners, st.data.maxListeners].filter((x): x is number => typeof x === 'number')
      mounts.push(Mount.parse({
        managed: true, stationId: st.id, mountName: o.mount_name, username: 'source', password: outputSecret(o.id), // Our own monitor, recorder and check must not take places of listeners.
        maxListeners: limits.length && Math.min(...limits) > 0 ? Math.min(...limits) + 3 : limits.length ? 0 : null, streamName: st.name, streamDescription: st.data.description || null,
        streamUrl: st.data.website || null, genre: st.data.genre || null, bitrate: p?.data.bitrateKbps ? String(p.data.bitrateKbps) : null, contentType: p ? mimeOf[p.data.codec] : null, public: o.data.public ? 'yes' : 'no', hidden: !o.data.public, charset: 'UTF-8',
        roles: gateRoles(st),
        // About five seconds of audio for a quick start. The server-wide size would mean a long delay at low bitrates.
        burstSize: p?.data.bitrateKbps ? Math.max(16384, p.data.bitrateKbps * 625) : null,
      }))
      if (st.data.maxBandwidthBps) rates[o.mount_name] = st.data.maxBandwidthBps
      if (!p) {
        const src = routesFor(st, o.id, ctx.sources.filter(s => s.station_id === st.id)).find(s => s.data.kind !== 'playlist')
        const url = src && ctx.instances[0] ? sourceUrl(src, ctx.instances[0], ctx) : null
        if (url) {
          const u = new URL(url), user = decodeURIComponent(u.username), pw = decodeURIComponent(u.password)
          u.username = u.password = ''
          relays.push({ localMount: o.mount_name, onDemand: false, upstreams: [{ type: 'normal', uri: u.href, server: null, port: null, mount: null, username: user || null, password: pw || null, bindAddress: null, relayShoutcastMetadata: true }] })
        }
      }
    }
  }
  for (const o of ctx.edges.filter(o => o.edge_instance === inst.id && isActive({ ...o.st, expires_at: o.st.expires_at && new Date(o.st.expires_at) }))) {
    const st = o.st as Row, p = o.profile_id ? ctx.profiles.get(o.profile_id) : null
    mounts.push(Mount.parse({ managed: true, stationId: st.id, mountName: o.mount_name, streamName: st.name, streamDescription: st.data.description || null, streamUrl: st.data.website || null, genre: st.data.genre || null, public: 'no', hidden: !o.data.public, charset: 'UTF-8', roles: gateRoles(st), burstSize: p?.data.bitrateKbps ? Math.max(16384, p.data.bitrateKbps * 625) : null }))
    relays.push({ localMount: o.mount_name, onDemand: false, upstreams: relayAddresses(o).map(uri => ({ type: 'normal' as const, uri, server: null, port: null, mount: null, username: null, password: null, bindAddress: null, relayShoutcastMetadata: true })) })
  }
  return { mounts, relays: relays.filter(r => r.upstreams.length), rates }
}
/** Lets our own servers through every limit of a station. */
export const relayPass = (st: Row) => derive(`relay:${st.id}`).slice(0, 32)
const gateRoles = (st: Row) => isLimited(accessOf(st)) ? [{ name: 'gate', type: 'url' as const, matchMethods: ['get', 'post'], options: { clientAdd: `http://127.0.0.1:${GATE_PORT}/gate/${st.id}`, clientRemove: `http://127.0.0.1:${GATE_PORT}/gate/${st.id}` } }] : []

async function context(nodeId: string): Promise<{ ctx: Ctx; stations: Row[] }> {
  const instances = await q('select * from instances where node_id=$1 order by created_at, id', [nodeId])
  const stations = await q('select * from stations where node_id=$1 order by created_at, id', [nodeId])
  const ids = stations.map(s => s.id)
  const sources = await q('select * from sources where station_id = any($1) order by priority, id', [ids])
  const outputs = await q('select * from outputs where station_id = any($1) or instance_id = any($2) order by position, id', [ids, instances.map(i => i.id)])
  const allOutputs = await q('select o.*, i.active, n.public_host from outputs o join instances i on i.id=o.instance_id join nodes n on n.id=i.node_id order by o.position')
  const profiles = new Map((await q('select * from encoder_profiles')).map(p => [p.id as string, p]))
  const [schedule, playlists] = await Promise.all([q('select * from programmes where station_id=any($1)', [ids]), q('select * from playlists where station_id=any($1) order by position, id', [ids])])
  const campaigns = await q("select * from campaigns where status='running' and data->>'type'='broadcast' and (data->>'from')::timestamptz<=now()+interval '1 day' and (data->>'to')::timestamptz>now()")
  return { ctx: { schedule, playlists, instances, sources, outputs, profiles, allOutputs, campaigns, voices: await q("select * from voice_tracks where station_id=any($1) and status='ready' and (play_at is null or play_at<now()+interval '8 days') order by play_at nulls first, created_at", [ids]), edges: await edgeOutputs(nodeId) }, stations }
}

export const renderContext = (inst: Row, cert: boolean): RenderContext => ({
  dataDir: `${NODE_DATA}/instances/${inst.id}`, webRoot: `${NODE_DATA}/web`, adminRoot: '/usr/share/icecast2/admin', reportDb: '/usr/share/icecast2/report-db.xml', geoipPath: `${NODE_DATA}/geoip.mmdb`, hasCertificate: cert,
})

/** The configuration as Icecast will see it: the admin's part plus station mounts and internal sockets. */
export async function fullConfig(inst: Row, base: IcecastConfig): Promise<{ config: IcecastConfig; rates: Record<string, number>; ctx: Ctx; stations: Row[] }> {
  const { ctx, stations } = await context(inst.node_id)
  const me = ctx.instances.find(i => i.id === inst.id)
  if (me) me.active = base
  const m = managedMounts({ ...inst, active: base }, ctx, stations)
  const config = structuredClone(base)
  config.mounts = [...base.mounts.filter(x => !m.mounts.some(y => y.mountName === x.mountName)), ...m.mounts]
  config.relays = [...base.relays, ...m.relays]
  // Caddy on the same machine forwards listeners; take their real address from X-Forwarded-For.
  if (!config.listenSockets.some(s => s.id === 'orca-proxy')) {
    config.listenSockets.push({ id: 'orca-proxy', type: 'virtual', port: 8000, clientAddress: '127.0.0.1', bindAddress: null, tls: 'disabled', shoutcastMount: null, shoutcastCompat: false, trustedProxies: [], onBehalfOf: null, soSndbuf: null, listenBacklog: null, roles: [], httpHeaders: [] })
    for (const s of config.listenSockets) if (s.type === 'normal' && !s.trustedProxies.length) s.trustedProxies = ['orca-proxy']
  }
  return { config, rates: m.rates, ctx, stations }
}

export async function render(inst: Row, base: IcecastConfig): Promise<string> {
  const { config, rates } = await fullConfig(inst, base)
  const rc = renderContext(inst, !!base.security.tlsCertificateId)
  return inst.engine === 'icecast-kh' ? renderKh(config, rc, rates) : renderIcecast(config, rc)
}

// Icecast compares a 32-character hex value as MD5. The list itself is stored encrypted; this file exists only on the node.
export const GATE_PORT = 7990
const htpasswd = (pw: string) => createHash('md5').update(pw).digest('hex')

const fileRef = (m: Row) => ({ id: m.id as string, sha256: m.sha256 as string, ext: (m.name.match(/\.[a-z0-9]{2,5}$/i)?.[0] ?? '').toLowerCase() })

/** Settings of monitoring that hold for every station unless it has its own. */
/** During an attack fewer connections from one address are accepted on every station. */
const guarded = (a: Access, shield: Shield | null): Access => shield && Date.parse(shield.until) > Date.now() ? { ...a, maxPerIp: Math.min(a.maxPerIp ?? Infinity, shield.maxPerIp) } : a
export type Shield = { until: string; maxPerIp: number; by: string }
export type MonitoringSettings = { shield: Shield | null; rules: Partial<MonitorRules>; slaTargetPercent: number; probeSeconds: number; heartbeatUrl: string | null }
export async function monitoringSettings(): Promise<MonitoringSettings> {
  const s = Object.fromEntries((await q("select key, value from settings where key in ('monitoring','shield')")).map(r => [r.key, r.value]))
  return { rules: {}, slaTargetPercent: 99.9, probeSeconds: 60, heartbeatUrl: null, ...s.monitoring, shield: s.shield ?? null }
}
export const stationRules = (general: MonitoringSettings, st: Row): MonitorRules => mergeRules(general.rules, Object.fromEntries(Object.entries(st.monitoring?.rules ?? {}).filter(([k]) => !SERVER_PROBLEMS.includes(k as never))) as Partial<MonitorRules>)
export async function archiveStorage(): Promise<ArchiveStorage | null> {
  const v = (await one("select value from settings where key='archive-storage'"))?.value
  return !v || v.type === 'none' ? null : v.type === 'nas' ? { type: 'nas' } : { ...v, secretKey: decrypt(v.secretKey) }
}
export const recordingDefaults = { enabled: false, points: ['output'] as ('input' | 'output')[], mode: 'copy' as 'copy' | 'encode', profileId: null as string | null, segmentMinutes: 10, retentionDays: 30, storage: 'local' as 'local' | 'remote' | 'both' }

/** Active stations have not run out and are not switched off. */
export const isActive = (st: Row) => st.active && !(st.expires_at && st.expires_at < new Date())

async function probes(nodeId: string): Promise<ProbeTarget[]> {
  const rows = await q(`select o.id, o.station_id, o.mount_name, i.active, n.id node, n.public_host, s.access from outputs o join stations s on s.id=o.station_id join instances i on i.id=o.instance_id join nodes n on n.id=i.node_id
    where o.enabled and o.data->>'type'='icecast' and s.active and (s.expires_at is null or s.expires_at>now()) and not n.maintenance order by o.id`)
  // A server without a public name can only be checked from itself.
  return rows.filter(o => o.node === nodeId || (o.public_host && o.public_host !== 'localhost')).map(o => ({ id: o.id, stationId: o.station_id, // Our own check comes from another server and needs a ticket too.
    url: withToken(listenUrl(o.public_host, portOf(o), o.mount_name), { id: o.station_id, access: o.access }, new Date('2099-01-01')) }))
}

export async function desiredState(nodeId: string): Promise<DesiredState> {
  const node = (await one('select * from nodes where id=$1', [nodeId]))!
  const { ctx, stations } = await context(nodeId)
  const media = await q('select * from media_files where station_id = any($1) or (station_id is null and kind=\'spot\')', [stations.map(s => s.id)])
  const general = await monitoringSettings()
  const out: DesiredState = { gates: Object.fromEntries([...stations, ...ctx.edges.map(o => o.st as Row)].map(st => [st, guarded(accessOf(st), general.shield)] as const).filter(([, a]) => isLimited(a)).map(([st, a]) => [st.id, { countryMode: a.countryMode, countries: a.countries, allowNetworks: a.allowNetworks, denyNetworks: a.denyNetworks, relayPass: relayPass(st), tokenSecret: a.tokenRequired ? tokenSecret(st) : null, maxPerIp: a.maxPerIp }])), geo: geoSha(),
    probes: await probes(nodeId), probeSeconds: general.probeSeconds, storage: await archiveStorage(), revision: node.desired_revision, maintenance: node.maintenance, instances: [], stations: [], spare: [], webFiles: (await q('select * from media_files where station_id is null')).map(fileRef) }
  out.spare = await Promise.all((await q("select id from stations where network->>'standbyNodeId'=$1 and node_id<>$1::uuid and active", [nodeId])).map(async s => ({ id: s.id as string, media: (await q("select * from media_files where station_id=$1 and kind='music'", [s.id])).map(fileRef) })))
  for (const inst of ctx.instances) {
    const active = inst.active as IcecastConfig
    const files: Record<string, string> = { 'icecast.xml': await render(inst, active) }
    if (active.paths.allowIp.length) files['allow-ip'] = active.paths.allowIp.join('\n') + '\n'
    if (active.paths.denyIp.length) files['deny-ip'] = active.paths.denyIp.join('\n') + '\n'
    if (active.security.tlsCertificateId) {
      const c = await one('select * from certificates where id=$1', [active.security.tlsCertificateId])
      if (c) { files['tls.crt'] = c.cert_pem; files['tls.key'] = decrypt(c.key_enc) }
    }
    const listIds = new Set([...active.authentication.roles, ...active.mounts.flatMap(m => m.roles), ...active.listenSockets.flatMap(s => s.roles)].map(r => r.options.userListId).filter(Boolean))
    for (const id of listIds) {
      const users = await q('select * from user_list_users where list_id=$1 order by username', [id])
      files[`auth/${id}.htpasswd`] = users.map(u => `${u.username}:${htpasswd(decrypt(u.password_enc))}\n`).join('')
    }
    const publicMounts: DesiredState['instances'][0]['publicMounts'] = {}
    for (const m of active.mounts) if (m.mountName) publicMounts[m.mountName] = { stationId: m.stationId, codec: null, bitrate: null }
    for (const o of ctx.outputs.filter(o => o.instance_id === inst.id && o.enabled)) {
      const p = o.profile_id ? ctx.profiles.get(o.profile_id)?.data : null
      publicMounts[o.mount_name] = o.data.type === 'hls' ? { stationId: o.station_id, codec: 'aac', bitrate: Math.max(...(o.data.hls?.bitratesKbps ?? [128])) } : { stationId: o.station_id, codec: p?.codec ?? null, bitrate: p?.bitrateKbps ?? null }
    }
    for (const o of ctx.edges.filter(o => o.edge_instance === inst.id)) { const p = o.profile_id ? ctx.profiles.get(o.profile_id)?.data : null; publicMounts[o.mount_name] = { stationId: o.station_id, codec: p?.codec ?? null, bitrate: p?.bitrateKbps ?? null } }
    out.instances.push({ id: inst.id, name: inst.name, engine: inst.engine, port: portOf(inst), adminUser: active.authentication.adminUser, adminPassword: active.authentication.adminPassword ?? '', files, publicMounts })
  }
  for (const st of stations) {
    if (!isActive(st) || !ctx.instances.length) continue
    const sources = ctx.sources.filter(s => s.station_id === st.id && s.enabled)
    const files = [...media.filter(m => m.station_id === st.id && m.kind === 'music'), ...(sources.some(s => s.data.kind === 'autodj') ? spotsOf(campaignsOf(st, ctx), media) : []), ...media.filter(m => m.kind === 'voicetrack' && ctx.voices.some(v => v.file_id === m.id && v.station_id === st.id))].map(fileRef)
    const main = ctx.outputs.find(o => o.station_id === st.id && o.enabled && o.data.type === 'icecast' && ctx.instances.some(i => i.id === o.instance_id)), profile = main?.profile_id ? ctx.profiles.get(main.profile_id)?.data : null
    const at = main && { instanceId: main.instance_id as string, port: portOf(ctx.instances.find(i => i.id === main.instance_id)!), mountName: main.mount_name as string }
    const rec = { ...recordingDefaults, ...st.recording }, encode = rec.mode === 'encode' && rec.profileId ? ctx.profiles.get(rec.profileId)?.data ?? null : null
    const studio = [...sources].sort((a, b) => a.priority - b.priority).find(s => s.data.kind === 'push'), ingest = ctx.instances[0]!
    const common = { encode: encode && { codec: encode.codec, bitrateKbps: encode.bitrateKbps, sampleRate: encode.sampleRate, channels: encode.channels }, segmentSeconds: rec.segmentMinutes * 60, storage: rec.storage }
    const recorders: RecorderTarget[] = !rec.enabled ? [] : [
      ...(rec.points.includes('output') && at ? [{ point: 'output' as const, ...at, username: null, password: null, ...common }] : []),
      ...(rec.points.includes('input') && studio ? [{ point: 'input' as const, instanceId: ingest.id, port: portOf(ingest), mountName: studio.data.mountName, username: ENGINE_USER, password: engineSecret(ingest.id), ...common }] : []),
    ]
    out.stations.push({
      monitor: { rules: stationRules(general, st), order: main?.profile_id ? routesFor(st, main.id, sources).map(s => s.id) : [], mount: at ? { ...at, codec: profile?.codec ?? null, bitrate: profile?.bitrateKbps ?? null, sampleRate: profile?.sampleRate ?? null, vbr: !!profile?.vbr } : null }, recorders,
      takes: sources.filter(s => s.data.kind === 'push' && s.data.dj?.record).map(s => ({ sourceId: s.id, instanceId: ingest.id, port: portOf(ingest), mountName: s.data.mountName, username: ENGINE_USER, password: engineSecret(ingest.id) })),
      id: st.id, name: st.name, script: stationScript(st, ctx), media: files,
      playlists: Object.fromEntries(sources.filter(s => s.data.kind === 'playlist').map(s => [s.id, (s.data.playlist?.fileIds ?? []).map((id: string) => files.find(x => x.id === id)).filter(Boolean).map((x: { id: string; ext: string }) => `${NODE_DATA}/stations/${st.id}/media/${x.id}${x.ext}`)])),
      sources: Object.fromEntries(sources.filter(s => s.data.kind === 'push').map(s => [s.id, { instanceId: ctx.instances[0]!.id, mountName: s.data.mountName }])),
      outputs: ctx.outputs.filter(o => o.station_id === st.id && o.enabled && (o.profile_id || o.data.type === 'hls')).map(o => o.id), ...programme(st, ctx, sources, media),
      hls: ctx.outputs.filter(o => o.station_id === st.id && o.enabled && o.data.type === 'hls' && o.instance_id).map(o => ({ outputId: o.id, instanceId: o.instance_id, mountName: o.mount_name, segmentSeconds: o.data.hls?.segmentSeconds ?? 4, bitrateKbps: Math.max(...(o.data.hls?.bitratesKbps ?? [128])), feed: !!st.insertion?.enabled })),
      marks: st.insertion?.enabled && st.insertion.scteIn ? Object.fromEntries(sources.filter(s => s.data.kind === 'pull' && s.data.url && !/^(livewire|rtmps?):/.test(s.data.url) && !/^srt:\/\/(0\.0\.0\.0|\[::\]|):/.test(s.data.url)).map(s => [s.id, s.data.url])) : {},
      forced: st.routing.overrides ?? [],
      byContent: st.processing?.enabled && st.processing.byContent?.enabled ? { holdSeconds: st.processing.byContent.holdSeconds } : null,
      quality: Object.fromEntries(sources.filter(s => !['playlist', 'autodj'].includes(s.data.kind)).map(s => { const x = s.data.quality; return [s.id, { act: !!x?.enabled, minScore: x?.minScore ?? 60, holdSeconds: x?.holdSeconds ?? 10, returnSeconds: x?.returnSeconds ?? 60 }] })),
      joined: sources.filter(joined).map(s => s.id),
    })
  }
  return out
}

export async function touchNode(nodeId: string): Promise<number> {
  const r = await one('update nodes set desired_revision = desired_revision + 1 where id=$1 returning desired_revision', [nodeId])
  wakeNode(nodeId)
  return r?.desired_revision ?? 0
}
