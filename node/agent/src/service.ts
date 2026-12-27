import { spawn, execFile } from 'node:child_process'
import { existsSync, openSync, closeSync, readFileSync, readdirSync, rmSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { log, readJson, sleep, writeAtomic } from './util.ts'

const startTime = (pid: number): string | null => { try { const s = readFileSync(`/proc/${pid}/stat`, 'utf8'), f = s.slice(s.lastIndexOf(')') + 2).split(' '); return f[0] === 'Z' ? null : f[19]! } catch { return null } }

/**
 * A supervised process that outlives the agent. The agent remembers its pid and start time and picks it up again
 * after its own restart, so updating or crashing the agent never interrupts a broadcast.
 */
export class Service {
  name: string; kind: 'icecast' | 'engine' | 'recorder'; id: string; pidFile: string; logFile: string
  command: () => [string, string[]]
  /** Every engine process has its own socket: during a takeover two of them run side by side. */
  socket = ''
  pid = 0; since = 0; restarts = 0; wanted = true; busy = false; failedAt: number[] = []; nextTry = 0
  private cpu = { at: 0, ticks: 0, percent: 0 }
  onRestart: () => void = () => {}
  constructor(o: { name: string; kind: 'icecast' | 'engine' | 'recorder'; id: string; pidFile: string; logFile: string; command: () => [string, string[]] }) {
    this.name = o.name; this.kind = o.kind; this.id = o.id; this.pidFile = o.pidFile; this.logFile = o.logFile; this.command = o.command
    const p = readJson<{ pid: number; start: string; since: number; socket: string } | null>(o.pidFile, null)
    if (p && startTime(p.pid) === p.start) { this.pid = p.pid; this.since = p.since; this.socket = p.socket; log(`${o.name}: still running (pid ${p.pid}), taking over`) }
  }
  get running(): boolean { return this.pid > 0 && startTime(this.pid) !== null }
  start(): void {
    const [cmd, args] = this.command()
    if (this.kind === 'engine') this.socket = `${dirname(this.pidFile)}/engine-${Date.now()}.sock`
    mkdirSync(dirname(this.logFile), { recursive: true })
    const out = openSync(this.logFile, 'a', 0o600)
    const c = spawn(cmd, args, { detached: true, stdio: ['ignore', out, out], cwd: dirname(this.pidFile), env: { PATH: process.env.PATH, HOME: '/tmp', TZ: process.env.TZ, LIQ_CACHE_USER_DIR: '/data/cache', LD_LIBRARY_PATH: '/usr/local/lib', ORCA_SOCKET: this.socket } })
    closeSync(out)
    c.on('error', e => log(`${this.name}: cannot start: ${e.message}`))
    c.unref()
    this.pid = c.pid ?? 0
    this.since = Date.now()
    this.save()
    log(`${this.name}: started (pid ${this.pid})`)
  }
  private save(): void { if (this.pid) writeAtomic(this.pidFile, JSON.stringify({ pid: this.pid, start: startTime(this.pid), since: this.since, socket: this.socket })); else rmSync(this.pidFile, { force: true }) }
  adopt(p: { pid: number; socket: string; since: number }): void { this.pid = p.pid; this.socket = p.socket; this.since = p.since; this.save() }
  static async kill(pid: number, name: string): Promise<void> {
    const born = startTime(pid)
    if (!pid || born === null) return
    try { process.kill(pid, 'SIGTERM') } catch { return }
    for (let i = 0; i < 50 && startTime(pid) === born; i++) await sleep(100)
    if (startTime(pid) === born) { log(`${name}: did not stop, killing`); try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } } }
  }
  async stop(): Promise<void> { const p = this.pid; this.pid = 0; rmSync(this.pidFile, { force: true }); await Service.kill(p, this.name); log(`${this.name}: stopped`) }
  signal(s: NodeJS.Signals): void { if (this.running) process.kill(this.pid, s) }
  /** Restarts a dead process: first at once, then with growing pauses up to 30 s. */
  tend(): void {
    if (!this.wanted || this.busy || this.running || Date.now() < this.nextTry) return
    if (this.pid) {
      this.failedAt = [...this.failedAt.filter(t => Date.now() - t < 300e3), Date.now()]
      this.restarts++
      this.nextTry = Date.now() + Math.min(30e3, 1000 * 2 ** (this.failedAt.length - 1))
      log(`${this.name}: ended unexpectedly, attempt ${this.failedAt.length}`)
      this.onRestart()
    }
    this.start()
  }
  report() {
    const up = this.running
    let memory = null, files = null
    if (up) {
      try {
        const s = readFileSync(`/proc/${this.pid}/stat`, 'utf8'), f = s.slice(s.lastIndexOf(')') + 2).split(' ')
        const ticks = Number(f[11]) + Number(f[12]), now = Date.now()
        if (this.cpu.at && now - this.cpu.at >= 1000) { this.cpu.percent = Math.max(0, (ticks - this.cpu.ticks) * 10 / ((now - this.cpu.at) / 1000) / 10); this.cpu.at = now; this.cpu.ticks = ticks } else if (!this.cpu.at) this.cpu = { at: now, ticks, percent: 0 }
        memory = Number(f[21]) * 4096
        files = readdirSync(`/proc/${this.pid}/fd`).length
      } catch { /* just ended */ }
    }
    return { name: this.name, kind: this.kind, id: this.id, status: !this.wanted ? 'stopped' as const : up ? 'running' as const : this.failedAt.length > 3 ? 'failed' as const : 'starting' as const, since: up ? new Date(this.since).toISOString() : null, restarts: this.restarts, cpuPercent: up ? Math.round(this.cpu.percent * 10) / 10 : null, memoryBytes: memory, openFiles: files, connections: null }
  }
}

export const execText = (cmd: string, args: string[], ms = 30_000) => new Promise<{ code: number; text: string; out: string }>(r => execFile(cmd, args, { timeout: ms, maxBuffer: 20e6, env: { PATH: process.env.PATH, HOME: '/tmp', LIQ_CACHE_USER_DIR: '/data/cache', LD_LIBRARY_PATH: '/usr/local/lib' } }, (e, out, err) => r({ code: e ? typeof e.code === 'number' ? e.code : 1 : 0, text: out + err, out })))
export const exists = existsSync
