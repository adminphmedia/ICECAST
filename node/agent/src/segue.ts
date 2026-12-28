import { ffmpeg } from './fingerprint.ts'

/** A song at one side of the voice: where it really starts and ends in its file. */
export type Side = { file: string; cueIn: number; cueOut: number; gainDb: number }
export type VoiceCut = { file: string; cueIn: number; cueOut: number; gainDb: number; overlapStart: number; overlapEnd: number; duckDb: number; fadeSeconds: number }
/** Both joins overlap by this much, so that they cannot be heard. */
export const JOIN = 0.1
const n = (v: number) => String(Math.round(v * 1000) / 1000)

/** Mixes the end of one song, the voice and the beginning of the next one. Returns where the first song has to stop and the second one to start. */
export async function segue(before: Side | null, voice: VoiceCut, after: Side | null, out: string[], lead = 2): Promise<{ cutBefore: number | null; cutAfter: number | null; seconds: number; voiceAt: number; afterAt: number | null }> {
  const f = voice.fadeSeconds, L = Math.max(lead, f + 0.5), V = Math.max(0.1, voice.cueOut - voice.cueIn), duck = 10 ** (voice.duckDb / 20)
  const os = before ? Math.min(voice.overlapStart, V, Math.max(0, before.cueOut - before.cueIn - L)) : 0, oe = after ? Math.min(voice.overlapEnd, V, Math.max(0, after.cueOut - after.cueIn - L)) : 0
  const start = before ? Math.max(before.cueIn, before.cueOut - os - L) : 0, voiceAt = before ? before.cueOut - os - start : 0, afterAt = after ? voiceAt + V - oe : null, seconds = voiceAt + V + (after ? L : 0.3)
  const inputs: string[] = [], chains: string[] = [], names: string[] = []
  const add = (s: { file: string }, from: number, length: number, gainDb: number, more: string, at: number) => {
    const i = names.length
    inputs.push('-ss', n(from), '-t', n(length), '-i', s.file)
    chains.push(`[${i}:a:0]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=${n(gainDb)}dB${more}${at > 0 ? `,adelay=${Math.round(at * 48000)}S:all=1` : ''}[x${i}]`); names.push(`[x${i}]`)
  }
  // The music goes down just before the first word and returns after the last one.
  const move = (e: string) => `,asetnsamples=n=64:p=0,volume=eval=frame:volume='${e}'`
  if (before) add(before, start, L + os, before.gainDb, os > 0 ? move(`1-(1-${n(duck)})*clip((t-${n(voiceAt - f)})/${n(f)},0,1)`) : '', 0)
  add(voice, voice.cueIn, V, voice.gainDb, '', voiceAt)
  if (after) add(after, after.cueIn, oe + L, after.gainDb, oe > 0 ? move(`${n(duck)}+(1-${n(duck)})*clip((t-${n(oe)})/${n(f)},0,1)`) : '', afterAt!)
  await ffmpeg(['-y', ...inputs, '-filter_complex', `${chains.join(';')};${names.join('')}amix=inputs=${names.length}:normalize=0:duration=longest,alimiter=limit=0.95:level=0,apad,atrim=0:${n(seconds)}[o]`, '-map', '[o]', ...out])
  return { cutBefore: before ? start + JOIN : null, cutAfter: after ? after.cueIn + oe + L - JOIN : null, seconds, voiceAt, afterAt }
}
