import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const DATA = process.env.ORCA_DATA_DIR ?? '/data'
export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/** Written to a side file first, so a crash never leaves half a file behind. */
export function writeAtomic(file: string, text: string | Buffer, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(`${file}.new`, text, { mode })
  renameSync(`${file}.new`, file)
}
export const readText = (file: string): string | null => { try { return readFileSync(file, 'utf8') } catch { return null } }
export function readJson<T>(file: string, fallback: T): T { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback } }

const LOG = `${DATA}/agent/agent.log`
export function log(message: string): void {
  // Addresses may contain passwords.
  const line = `${new Date().toISOString()} ${message.replace(/\/\/[^@/\s]*@/g, '//…@')}`
  console.log(line)
  try { mkdirSync(dirname(LOG), { recursive: true }); if (existsSync(LOG) && statSync(LOG).size > 5e6) renameSync(LOG, `${LOG}.old`); appendFileSync(LOG, line + '\n') } catch { /* a full disk must not stop the agent */ }
}

/** Follows a growing file across restarts of the agent and rotation of the file. */
export class Tail {
  file: string; fd: number | null = null; inode = 0; offset = 0
  constructor(file: string, state?: { inode: number; offset: number }) { this.file = file; if (state) { this.inode = state.inode; this.offset = state.offset } else if (existsSync(file)) { const s = statSync(file); this.inode = s.ino; this.offset = s.size } }
  private open(file: string): boolean { try { this.fd = openSync(file, 'r'); return true } catch { return false } }
  private drain(out: string[]): void {
    const buf = Buffer.allocUnsafe(1 << 16), size = fstatSync(this.fd!).size
    if (size < this.offset) { this.offset = 0; this.chunks = [] }   // truncated
    for (;;) {
      const n = readSync(this.fd!, buf, 0, buf.length, this.offset)
      if (!n) break
      this.offset += n
      this.chunks.push(Buffer.from(buf.subarray(0, n)))
    }
    if (!this.chunks.length) return
    const all = Buffer.concat(this.chunks), end = all.lastIndexOf(10)
    this.chunks = end < 0 ? [all] : all.length > end + 1 ? [all.subarray(end + 1)] : []
    if (end >= 0) out.push(...all.toString('utf8', 0, end).split('\n'))
  }
  private chunks: Buffer[] = []
  lines(): string[] {
    const out: string[] = []
    if (this.fd === null) {
      if (!existsSync(this.file)) return out
      const ino = statSync(this.file).ino
      if (this.inode && ino !== this.inode) {
        // Rotated while the agent was not running: finish the old file first.
        if (existsSync(`${this.file}.old`) && statSync(`${this.file}.old`).ino === this.inode && this.open(`${this.file}.old`)) { this.drain(out); closeSync(this.fd!); this.fd = null }
        this.offset = 0; this.chunks = []
      }
      if (!this.open(this.file)) return out
      this.inode = fstatSync(this.fd!).ino
    }
    this.drain(out)
    let now = 0
    try { now = statSync(this.file).ino } catch { return out }
    if (now !== this.inode) { this.drain(out); closeSync(this.fd!); this.fd = null; this.inode = 0; this.offset = 0; this.chunks = []; out.push(...this.lines()) }
    return out
  }
  get saved() { return { inode: this.inode, offset: this.offset - this.chunks.reduce((n, c) => n + c.length, 0) } }
}
export function capLog(file: string, max = 20e6): void { try { if (statSync(file).size > max) { writeFileSync(`${file}.old`, readFileSync(file)); truncateSync(file) } } catch { /* not there yet */ } }
