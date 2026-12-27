import type { Row } from './db.ts'

/** A programme of the weekly schedule, or a single one on a given date. */
export type Programme = {
  title: string; description: string | null; host: string | null; artworkUrl: string | null; color: string | null
  /** info = only announced; the others also choose what is on air. */
  kind: 'info' | 'playlist' | 'source' | 'live'; refId: string | null; outputIds: string[] | null
  /** 1 = Monday. Empty = only on `date`. */
  days: number[]; date: string | null; validFrom: string | null; validTo: string | null; startTime: string; durationMinutes: number
  podcastId: string | null; recordInput: boolean
  /** Changes of single days: null = cancelled. */
  exceptions: Record<string, null | { startTime?: string; durationMinutes?: number; title?: string; host?: string | null; refId?: string | null }>
}
export type Occurrence = { programmeId: string; date: string; from: Date; to: Date; title: string; description: string | null; host: string | null; artworkUrl: string | null; color: string | null; kind: Programme['kind']; refId: string | null; outputIds: string[] | null; podcastId: string | null; changed: boolean }

const parts = (tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
/** The moment when the clock in the zone shows the given time. In the hour skipped in spring it is the time right after it. */
export function zoned(date: string, time: string, tz: string): Date {
  const want = Date.parse(`${date}T${time}:00Z`), f = parts(tz), shown = (t: number) => { const p = Object.fromEntries(f.formatToParts(t).map(x => [x.type, x.value])); return Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`) }
  let t = want
  for (let i = 0; i < 3; i++) t += want - shown(t)
  return new Date(t)
}
export const dateIn = (t: Date | number, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(t)
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400e3).toISOString().slice(0, 10)
export const weekday = (d: string) => new Date(`${d}T12:00:00Z`).getUTCDay() || 7

export function occurrences(rows: Row[], from: Date, to: Date, tz: string): Occurrence[] {
  const out: Occurrence[] = []
  for (let d = addDays(dateIn(from, tz), -1); d <= dateIn(to, tz); d = addDays(d, 1)) for (const r of rows) {
    const p = r.data as Programme, x = p.exceptions?.[d]
    if (p.days.length ? !p.days.includes(weekday(d)) || (p.validFrom && d < p.validFrom) || (p.validTo && d > p.validTo) : p.date !== d) continue
    if (x === null) continue
    const a = zoned(d, x?.startTime ?? p.startTime, tz), b = new Date(a.getTime() + (x?.durationMinutes ?? p.durationMinutes) * 60e3)
    if (b <= from || a >= to) continue
    out.push({ programmeId: r.id, date: d, from: a, to: b, title: x?.title ?? p.title, description: p.description, host: x?.host !== undefined ? x.host : p.host, artworkUrl: p.artworkUrl, color: p.color, kind: p.kind, refId: x?.refId !== undefined ? x.refId : p.refId, outputIds: p.outputIds, podcastId: p.podcastId, changed: !!x })
  }
  return out.sort((a, b) => a.from.getTime() - b.from.getTime())
}
/** Two programmes that would decide about the same output at the same time. */
export function collisions(list: Occurrence[]): { from: Date; to: Date; titles: [string, string]; programmeIds: [string, string] }[] {
  const on = list.filter(o => o.kind !== 'info'), out = []
  for (let i = 0; i < on.length; i++) for (let j = i + 1; j < on.length && on[j]!.from < on[i]!.to; j++) {
    const a = on[i]!, b = on[j]!
    if (a.outputIds && b.outputIds && !a.outputIds.some(o => b.outputIds!.includes(o))) continue
    out.push({ from: b.from, to: a.to < b.to ? a.to : b.to, titles: [a.title, b.title] as [string, string], programmeIds: [a.programmeId, b.programmeId] as [string, string] })
  }
  return out
}
