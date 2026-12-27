import { readFileSync, statfsSync } from 'node:fs'
import type { HostStat } from '../../../api/src/live.ts'
import { DATA } from './util.ts'

let prev = { at: 0, busy: 0, total: 0, out: 0, in: 0 }
export function hostStat(): HostStat {
  const read = (f: string) => { try { return readFileSync(f, 'utf8') } catch { return '' } }
  const c = (read('/proc/stat').split('\n')[0] ?? '').trim().split(/\s+/).slice(1).map(Number), total = c.slice(0, 8).reduce((a, b) => a + b, 0), busy = total - (c[3] ?? 0) - (c[4] ?? 0)
  const mem = Object.fromEntries(read('/proc/meminfo').split('\n').map(l => l.split(/:\s+/)).map(([k, v]) => [k, parseInt(v ?? '0') * 1024]))
  let out = 0, inn = 0, errors = 0
  for (const l of read('/proc/net/dev').split('\n').slice(2)) {
    const [name, rest] = l.split(':')
    if (!rest || /^\s*(lo|docker|veth|br-|virbr|tun|wg)/.test(name!)) continue
    const f = rest.trim().split(/\s+/).map(Number)
    inn += f[0]!; out += f[8]!; errors += f[2]! + f[10]!
  }
  const fs = statfsSync(DATA), now = Date.now(), dt = (now - prev.at) / 1000, first = !prev.at
  const r: HostStat = {
    cpuPercent: first || total === prev.total ? 0 : Math.round((busy - prev.busy) / (total - prev.total) * 1000) / 10, loadAverage: Number(read('/proc/loadavg').split(' ')[0]), memoryTotalBytes: mem.MemTotal ?? 0, memoryUsedBytes: (mem.MemTotal ?? 0) - (mem.MemAvailable ?? 0),
    diskTotalBytes: fs.blocks * fs.bsize, diskUsedBytes: (fs.blocks - fs.bavail) * fs.bsize, netOutBps: first ? 0 : Math.max(0, Math.round((out - prev.out) * 8 / dt)), netInBps: first ? 0 : Math.max(0, Math.round((inn - prev.in) * 8 / dt)), netErrors: errors,
    openFiles: Number(read('/proc/sys/fs/file-nr').split('\t')[0]) || 0, connections: Number(/^TCP: inuse (\d+)/m.exec(read('/proc/net/sockstat'))?.[1] ?? 0),
  }
  prev = { at: now, busy, total, out, in: inn }
  return r
}
