import { z } from 'zod'

/** Everything that can go wrong with a station, from the most serious to the least. The order decides which one names an incident. */
export const PROBLEMS = ['node-offline', 'offline', 'stream-down', 'silence', 'unreachable', 'service-failed', 'source-held', 'backup', 'channel-missing', 'clipping', 'low-level', 'high-level', 'antiphase', 'repeating', 'format', 'bitrate', 'reconnects', 'recording', 'disk', 'certificate', 'deployment', 'different-content', 'mono', 'hum', 'capacity'] as const
export type ProblemType = typeof PROBLEMS[number]
export type Severity = 'info' | 'warning' | 'critical'
/** `threshold` has a different unit for every rule, see RULE_UNITS. null = the rule has no threshold. */
export type Rule = { enabled: boolean; threshold: number | null; seconds: number; severity: Severity }
export type MonitorRules = Record<ProblemType, Rule>

const r = (severity: Severity, seconds: number, threshold: number | null = null, enabled = true): Rule => ({ enabled, threshold, seconds, severity })
export const defaultRules: MonitorRules = {
  'node-offline': r('critical', 20), offline: r('critical', 5), 'stream-down': r('critical', 10), silence: r('critical', 15, -50), unreachable: r('critical', 60), 'service-failed': r('critical', 5), 'source-held': r('warning', 0), backup: r('warning', 10),
  'channel-missing': r('warning', 20, 40), clipping: r('warning', 10, 0.1), 'low-level': r('warning', 60, -30), 'high-level': r('warning', 60, -9), antiphase: r('warning', 30, -0.3), repeating: r('warning', 10, null, false),
  format: r('warning', 10), bitrate: r('warning', 60, 20), reconnects: r('warning', 0, 3), recording: r('warning', 120), disk: r('warning', 60, 90), certificate: r('warning', 0, 14), deployment: r('warning', 60), 'different-content': r('warning', 0), mono: r('info', 300, 0.995, false), hum: r('info', 60, 25, false), capacity: r('warning', 0),
}
export const RULE_UNITS: Record<ProblemType, string | null> = {
  'node-offline': null, offline: null, 'stream-down': null, silence: 'dB', unreachable: null, 'service-failed': null, 'source-held': null, backup: null, 'channel-missing': 'dB', clipping: '%', 'low-level': 'LUFS', 'high-level': 'LUFS', antiphase: 'correlation', repeating: null,
  format: null, bitrate: '%', reconnects: 'per 10 min', recording: null, disk: '%', certificate: 'days', deployment: null, 'different-content': null, mono: 'correlation', hum: 'dB', capacity: null,
}
export const LIMITS: Partial<Record<ProblemType, [number, number]>> = { silence: [-90, -20], 'channel-missing': [10, 90], clipping: [0.001, 100], 'low-level': [-60, -10], 'high-level': [-30, 0], antiphase: [-1, 0], bitrate: [5, 90], reconnects: [2, 100], disk: [50, 99], certificate: [1, 60], mono: [0.9, 1], hum: [10, 60] }
const RuleBody = z.object({ enabled: z.boolean(), threshold: z.number().nullable().default(null), seconds: z.number().min(0).max(3600), severity: z.enum(['info', 'warning', 'critical']) })
export const RulesBody = z.partialRecord(z.enum(PROBLEMS), RuleBody).superRefine((v, c) => {
  for (const [k, x] of Object.entries(v)) {
    const l = LIMITS[k as ProblemType]
    if (l && x && (x.threshold === null || x.threshold < l[0] || x.threshold > l[1])) c.addIssue({ code: 'custom', path: [k, 'threshold'], message: `Use ${l[0]} to ${l[1]}` })
  }
})
export const mergeRules = (...layers: (Partial<MonitorRules> | null | undefined)[]): MonitorRules => Object.assign({}, defaultRules, ...layers)
/** Rules that belong to a whole server; a single station cannot change them. */
export const SERVER_PROBLEMS: ProblemType[] = ['node-offline', 'disk', 'capacity']

export type MonitorTarget = {
  rules: MonitorRules
  /** The output that is measured all the time. */
  mount: { instanceId: string; port: number; mountName: string; codec: string | null; bitrate: number | null; sampleRate: number | null; vbr: boolean } | null
  /** Sources of that output in their order. */
  order: string[]
}
export type RecorderTarget = { point: 'input' | 'output'; instanceId: string; port: number; mountName: string; username: string | null; password: string | null; encode: { codec: string; bitrateKbps: number | null; sampleRate: number; channels: number } | null; segmentSeconds: number; storage: 'local' | 'remote' | 'both' }
export type ArchiveStorage = { type: 'nas' } | { type: 's3'; endpoint: string; region: string; bucket: string; prefix: string; accessKey: string; secretKey: string; lockDays: number | null }
export type ProbeTarget = { id: string; stationId: string; url: string }

export type MonitorReport = {
  id: string; receiving: boolean; since: string | null; httpStatus: number | null; connectMs: number | null; firstByteMs: number | null; firstAudioMs: number | null; error: string | null; reconnects: number; decodeErrors: number
  codec: string | null; sampleRate: number | null; channels: number | null; bitrateKbps: number | null; mountName: string
  lufsM: number | null; lufsS: number | null; lufsI: number | null; lra: number | null; rmsL: number | null; rmsR: number | null; peakL: number | null; peakR: number | null; truePeak: number | null; correlation: number | null; clipped: number | null; hum: number | null
  spectrum: number[]; problems: ProblemType[]
  /** 0 = music, 1 = speech. */
  speech?: number | null
}
export type ProbeReport = {
  id: string; stationId: string; url: string; ok: boolean; step: 'dns' | 'connect' | 'tls' | 'http' | 'audio' | null; error: string | null; ip: string | null; httpStatus: number | null; dnsMs: number | null; connectMs: number | null; tlsMs: number | null; firstAudioMs: number | null
  certificateNotAfter: string | null; checkedAt: string; failingSince: string | null
}
export type LevelMinute = { bucket: string; stationId: string; lufs: number[]; peak: number[]; lufsAvg: number | null; peakMax: number; silentSeconds: number; badSeconds: number; seconds: number; bitrateKbps: number | null }
export type SegmentReport = { id: string; stationId: string; point: 'input' | 'output'; startedAt: string; endedAt: string; path: string; sizeBytes: number; sha256: string; codec: string | null; local: boolean; remote: boolean }
export type LevelFrame = { stationId: string; l: number; r: number; peakL: number; peakR: number; lufs: number }
