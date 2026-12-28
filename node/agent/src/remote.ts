/** The second place for recordings: a network disk (NAS) mounted at /archive, or S3 compatible storage. */
import type { ArchiveStorage } from '../../../api/src/monitoring.ts'
import { call, readUrl } from './s3.ts'
import { execText } from './service.ts'
import { DATA } from './util.ts'

export const NAS = process.env.ORCA_ARCHIVE_MOUNT ?? '/archive'
/** Proves that the network disk is really there. Without it, a disk that failed to mount would look like an empty folder. */
const MARK = '.orca-archive'

/** Every access to the network disk happens in a separate process: a NAS that stops answering can hold up that process, never the agent. */
async function sh(script: string, args: string[], ms: number): Promise<string> {
  const r = await Promise.race([
    execText('sh', ['-c', `set -eu; cd "$1" || exit 3; [ -f ${MARK} ] || { echo "The network disk is not connected"; exit 3; }; ${script}`, 'sh', NAS, ...args], ms),
    new Promise<{ code: number; text: string; out: string }>(res => setTimeout(() => res({ code: 1, text: 'The network disk does not answer', out: '' }), ms + 2000).unref()),
  ])
  if (r.code !== 0) throw new Error(r.text.trim().split('\n').at(-1)?.slice(0, 200) || 'The network disk does not answer')
  return r.out
}

export async function put(s: ArchiveStorage, key: string, file: string, sha256: string): Promise<void> {
  if (s.type === 's3') return void await call(s, 'PUT', key, { path: file, sha256 })
  // Finished under another name, checked, then renamed: a half-copied file never looks like a recording.
  await sh('mkdir -p "$(dirname "$2")"; dd if="$3" of="$2.part" bs=1M conv=fsync 2>/dev/null; [ "$(sha256sum < "$2.part" | cut -c1-64)" = "$4" ] || { rm -f "$2.part"; echo "The copy does not match the recording"; exit 1; }; mv "$2.part" "$2"', [key, file, sha256], 600_000)
}
export async function del(s: ArchiveStorage, key: string): Promise<void> {
  if (s.type === 's3') return void await call(s, 'DELETE', key)
  await sh('rm -f "$2"; rmdir "$(dirname "$2")" 2>/dev/null || true', [key], 30_000)
}
/** What ffmpeg opens to read a recording. */
export const source = (s: ArchiveStorage, key: string) => s.type === 's3' ? readUrl(s, key) : `file:${NAS}/${key}`
export async function hash(s: ArchiveStorage, key: string): Promise<string | null> {
  return s.type === 's3' ? call(s, 'HEAD', key).then(() => null) : (await sh('sha256sum < "$2"', [key], 600_000)).slice(0, 64)
}
export async function space(s: ArchiveStorage): Promise<{ totalBytes: number; freeBytes: number } | null> {
  if (s.type === 's3') return null
  const [total, free] = (await sh('df -P -B1 . | tail -1 | awk \'{print $2, $4}\'', [], 20_000)).trim().split(' ').map(Number)
  return { totalBytes: total!, freeBytes: free! }
}
/** Marks the disk as ours. Done only when the administrator asks for it, with the disk connected. */
export async function prepareNas(): Promise<void> {
  const r = await execText('sh', ['-c', `cd "$1" || { echo "The folder ${NAS} is missing"; exit 1; }; [ -f ${MARK} ] && exit 0; [ "$(stat -c %d .)" != "$(stat -c %d "$2")" ] && [ "$(stat -c %d .)" != "$(stat -c %d /)" ] || { echo "No network disk is connected. Mount the NAS on the server, set ORCA_ARCHIVE_DIR and start the server again"; exit 1; }; touch ${MARK} 2>/dev/null || { echo "The network disk does not allow writing. Allow it for the user 10001"; exit 1; }`, 'sh', NAS, DATA], 20_000)
  if (r.code !== 0) throw new Error(r.text.trim().split('\n').at(-1)?.slice(0, 200) || 'The network disk does not answer')
}
