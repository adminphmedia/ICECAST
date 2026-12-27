import { randomUUID } from 'node:crypto'
import type { MonitorRules, ProblemType } from '../../../api/src/monitoring.ts'

export type ProblemEvent = { kind: 'problem-start' | 'problem-end'; id: string; stationId: string; problem: ProblemType; at: number; value: number | null }

/**
 * Turns measurements into problems. A problem starts when its condition holds for the time set in the rule and
 * ends when the opposite holds for a moment, so a short glitch neither raises nor closes an alarm.
 */
export class Tracker {
  rules: MonitorRules
  private stationId: string; private emit: (e: ProblemEvent) => void
  private state = new Map<ProblemType, { badSince: number; goodSince: number; id: string; value: number | null }>()
  constructor(stationId: string, rules: MonitorRules, emit: (e: ProblemEvent) => void) { this.stationId = stationId; this.rules = rules; this.emit = emit }
  check(problem: ProblemType, bad: boolean, value: number | null = null, now = Date.now()): string | null {
    const r = this.rules[problem], s = this.state.get(problem) ?? { badSince: 0, goodSince: 0, id: '', value: null }
    this.state.set(problem, s)
    if (bad && r.enabled) {
      s.goodSince = 0
      s.badSince ||= now
      if (!s.id && now - s.badSince >= r.seconds * 1000) {
        s.id = randomUUID()
        this.emit({ kind: 'problem-start', id: s.id, stationId: this.stationId, problem, at: s.badSince / 1000, value })
        return s.id
      }
      return null
    }
    s.goodSince ||= now
    if (!s.id) { s.badSince = 0; return null }
    if (now - s.goodSince >= Math.min(10, Math.max(3, r.seconds)) * 1000 || !r.enabled) {
      this.emit({ kind: 'problem-end', id: s.id, stationId: this.stationId, problem, at: s.goodSince / 1000, value: null })
      s.id = ''; s.badSince = 0
    }
    return null
  }
  active(): ProblemType[] { return [...this.state].filter(([, s]) => s.id).map(([p]) => p) }
  close(): void { const now = Date.now() / 1000; for (const [p, s] of this.state) if (s.id) { this.emit({ kind: 'problem-end', id: s.id, stationId: this.stationId, problem: p, at: now, value: null }); s.id = ''; s.badSince = 0 } }
}
