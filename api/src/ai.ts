import Anthropic from '@anthropic-ai/sdk'
import { openAsBlob } from 'node:fs'
import { z } from 'zod'
import { q, one } from './db.ts'
import { decrypt } from './crypto.ts'
import { ApiError } from './errors.ts'

/** Outside services. Nothing is sent anywhere until the administrator enters one, and each has a daily limit. */
export type AiSettings = {
  speech: { enabled: boolean; url: string; keyEnc: string | null; model: string; language: string | null; minutesPerDay: number | null }
  text: { enabled: boolean; provider: 'anthropic' | 'openai'; url: string | null; keyEnc: string | null; model: string; tokensPerDay: number | null }
  voice: { enabled: boolean; url: string; keyEnc: string | null; model: string; voice: string; charactersPerDay: number | null }
  acoustid: { enabled: boolean; keyEnc: string | null }
}
export const aiDefaults: AiSettings = {
  speech: { enabled: false, url: '', keyEnc: null, model: 'whisper-1', language: 'cs', minutesPerDay: 1440 },
  text: { enabled: false, provider: 'anthropic', url: null, keyEnc: null, model: 'claude-opus-5-6', tokensPerDay: 2_000_000 },
  voice: { enabled: false, url: '', keyEnc: null, model: 'tts-1', voice: 'alloy', charactersPerDay: 20_000 },
  acoustid: { enabled: false, keyEnc: null },
}
export async function aiSettings(): Promise<AiSettings> {
  const s = (await one("select value from settings where key='ai'"))?.value ?? {}
  return Object.fromEntries(Object.entries(aiDefaults).map(([k, d]) => [k, { ...d, ...s[k] }])) as AiSettings
}
type Kind = 'speech' | 'text' | 'voice'
const off = (what: string) => new ApiError(409, 'ai_not_configured', `${what} is not set up`)
/** Speech is counted in seconds, text in tokens, voice in characters. */
export const used = async (kind: Kind): Promise<number> => (await one('select coalesce(sum(input+output),0)::float8 n from ai_usage where kind=$1 and day=current_date', [kind]))!.n
async function count(kind: Kind, model: string, input: number, output = 0): Promise<void> {
  await q('insert into ai_usage(day,kind,model,input,output,calls) values (current_date,$1,$2,$3,$4,1) on conflict (day,kind,model) do update set input=ai_usage.input+excluded.input, output=ai_usage.output+excluded.output, calls=ai_usage.calls+1', [kind, model, input, output])
}
async function within(kind: Kind, limit: number | null): Promise<void> {
  if (limit !== null && await used(kind) >= limit) throw new ApiError(429, 'ai_limit', 'The daily limit of the outside service has been reached')
}
const bearer = (enc: string | null): Record<string, string> => enc ? { Authorization: `Bearer ${decrypt(enc)}` } : {}
async function answer(r: Response): Promise<Response> {
  if (r.ok) return r
  const text = (await r.text().catch(() => '')).slice(0, 300)
  throw new ApiError(502, 'ai_failed', `The outside service answered ${r.status}: ${text}`)
}
const send = (url: string, init: RequestInit, ms: number) => fetch(url, { ...init, signal: AbortSignal.timeout(ms), redirect: 'error' }).catch(e => { throw new ApiError(502, 'ai_failed', `The outside service cannot be reached: ${(e as Error).cause ? ((e as Error).cause as Error).message : (e as Error).message}`) })

// ---- speech to text ------------------------------------------------------------------------------------------------
export type Spoken = { start: number; end: number; text: string; speaker: string | null; words: { t: number; w: string }[] | null }
const Heard = z.object({ language: z.string().nullish(), duration: z.number().nullish(), segments: z.array(z.looseObject({ start: z.number(), end: z.number(), text: z.string(), no_speech_prob: z.number().nullish(), compression_ratio: z.number().nullish(), speaker: z.union([z.string(), z.number()]).nullish() })).default([]), words: z.array(z.looseObject({ word: z.string(), start: z.number() })).nullish() })
/** Any service that speaks the interface of OpenAI Whisper: a paid one, or a program on an own computer. */
export async function transcribe(file: string, seconds: number, set?: AiSettings['speech']): Promise<{ language: string | null; parts: Spoken[]; model: string }> {
  const s = set ?? (await aiSettings()).speech
  if (!s.enabled || !s.url) throw off('Speech recognition')
  await within('speech', s.minutesPerDay === null ? null : s.minutesPerDay * 60)
  const f = new FormData()
  f.set('file', await openAsBlob(file, { type: 'audio/mpeg' }), 'audio.mp3'); f.set('model', s.model); f.set('response_format', 'verbose_json')
  f.append('timestamp_granularities[]', 'segment'); f.append('timestamp_granularities[]', 'word')
  if (s.language) f.set('language', s.language)
  const r = Heard.safeParse(await (await answer(await send(`${s.url.replace(/\/$/, '')}/audio/transcriptions`, { method: 'POST', headers: bearer(s.keyEnc), body: f }, 1800_000))).json().catch(() => null))
  if (!r.success) throw new ApiError(502, 'ai_failed', 'The speech service sent an answer without time marks (verbose_json)')
  await count('speech', s.model, seconds)
  const words = r.data.words?.map(w => ({ t: w.start, w: w.word.trim() })) ?? null
  // In music the model likes to invent sentences, often one and the same again and again.
  const parts = r.data.segments.filter(x => x.text.trim() && (x.no_speech_prob ?? 0) < 0.6 && (x.compression_ratio ?? 0) < 2.6).map(x => ({ start: x.start, end: Math.max(x.end, x.start), text: x.text.trim(), speaker: x.speaker === null || x.speaker === undefined ? null : String(x.speaker), words: words && words.filter(w => w.t >= x.start && w.t < x.end) }))
  return { language: r.data.language ?? s.language, model: s.model, parts: parts.filter((p, i) => !(i > 1 && p.text === parts[i - 1]!.text && p.text === parts[i - 2]!.text)) }
}

// ---- language model ------------------------------------------------------------------------------------------------
export type AiTool = { name: string; description: string; schema: Record<string, unknown>; run: (args: Record<string, unknown>) => Promise<string> }
/** Where the request may be answered by another model when the first one declines. */
const FALLBACK = /^claude-(fable-5-[12]|opus-5(-[56])?|sonnet-5-[56])$/
const extra = (model: string) => FALLBACK.test(model) ? { betas: ['server-side-fallback-2026-07-01' as const], fallbacks: 'default' as const } : {}
const claude = (s: AiSettings['text']) => new Anthropic({ apiKey: s.keyEnc ? decrypt(s.keyEnc) : null, authToken: null, ...(s.url ? { baseURL: s.url } : {}), timeout: 300_000 })
function claudeError(e: unknown): never {
  if (e instanceof Anthropic.AuthenticationError) throw new ApiError(502, 'ai_failed', 'The key of the language model is not valid')
  if (e instanceof Anthropic.RateLimitError) throw new ApiError(502, 'ai_failed', 'The language model is overloaded, try it later')
  if (e instanceof Anthropic.APIError) throw new ApiError(502, 'ai_failed', `The language model answered: ${e.message.slice(0, 300)}`)
  throw e
}
async function ready(): Promise<AiSettings['text']> {
  const s = (await aiSettings()).text
  if (!s.enabled || (s.provider === 'openai' ? !s.url : !s.keyEnc)) throw off('The language model')
  await within('text', s.tokensPerDay)
  return s
}
type Chat = { choices?: { finish_reason?: string; message?: { content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } }
async function chat(s: AiSettings['text'], body: object): Promise<NonNullable<NonNullable<Chat['choices']>[0]['message']>> {
  const r = await (await answer(await send(`${s.url!.replace(/\/$/, '')}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...bearer(s.keyEnc) }, body: JSON.stringify({ model: s.model, ...body }) }, 300_000))).json() as Chat
  await count('text', s.model, r.usage?.prompt_tokens ?? 0, r.usage?.completion_tokens ?? 0)
  const m = r.choices?.[0]?.message
  if (!m) throw new ApiError(502, 'ai_failed', 'The language model sent an empty answer')
  return m
}
async function counted(s: AiSettings['text'], params: Omit<Anthropic.Beta.MessageCreateParamsNonStreaming, 'model' | 'max_tokens'>): Promise<Anthropic.Beta.BetaMessage> {
  try {
    const r = await claude(s).beta.messages.create({ model: s.model, max_tokens: 16_000, ...extra(s.model), ...params })
    await count('text', s.model, r.usage.input_tokens + (r.usage.cache_read_input_tokens ?? 0) + (r.usage.cache_creation_input_tokens ?? 0), r.usage.output_tokens)
    return r
  } catch (e) { return claudeError(e) }
}
const textOf = (r: Anthropic.Beta.BetaMessage) => r.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n').trim()

/** One question, one answer in the wanted shape. */
export async function think<T extends z.ZodType>(o: { system: string; prompt: string; shape: T }): Promise<{ value: z.infer<T>; model: string }> {
  const s = await ready(), schema = z.toJSONSchema(o.shape) as Record<string, unknown>
  delete schema.$schema
  const read = (t: string) => { try { return o.shape.safeParse(JSON.parse(t.replace(/^\s*```(?:json)?|```\s*$/g, ''))) } catch { return null } }
  for (let i = 0; i < 2; i++) {
    let text = ''
    if (s.provider === 'anthropic') {
      const r = await counted(s, { system: o.system, messages: [{ role: 'user', content: o.prompt }], output_config: { effort: 'medium', format: { type: 'json_schema', schema } } })
      if (r.stop_reason === 'refusal') throw new ApiError(502, 'ai_declined', 'The language model declined to answer')
      if (r.stop_reason === 'end_turn') text = textOf(r)
    } else text = (await chat(s, { messages: [{ role: 'system', content: `${o.system}\nAnswer only with JSON of this schema:\n${JSON.stringify(schema)}` }, { role: 'user', content: o.prompt }], response_format: { type: 'json_object' } })).content ?? ''
    const v = read(text)
    if (v?.success) return { value: v.data as z.infer<T>, model: s.model }
  }
  throw new ApiError(502, 'ai_failed', 'The language model did not keep to the agreed form')
}

/** The model may look things up with the given tools until it knows the answer. */
export async function converse(o: { system: string; prompt: string; tools: AiTool[]; rounds?: number }): Promise<{ text: string; model: string }> {
  const s = await ready(), limit = o.rounds ?? 12
  const run = async (name: string, args: unknown): Promise<{ text: string; bad: boolean }> => {
    const t = o.tools.find(t => t.name === name)
    try { return t ? { text: await t.run((args ?? {}) as Record<string, unknown>), bad: false } : { text: 'Unknown tool', bad: true } } catch (e) { return { text: (e as Error).message, bad: true } }
  }
  const end = 'You have used all lookups. Answer now from what you already know from them.'
  if (s.provider === 'anthropic') {
    const tools: Anthropic.Beta.BetaTool[] = o.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Beta.BetaTool.InputSchema })), messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: o.prompt }]
    for (let i = 0; ; i++) {
      const r = await counted(s, { system: o.system, messages, tools, cache_control: { type: 'ephemeral' }, output_config: { effort: 'medium' }, ...(i >= limit ? { tool_choice: { type: 'none' as const } } : {}) })
      if (r.stop_reason === 'refusal') throw new ApiError(502, 'ai_declined', 'The language model declined to answer')
      if (r.stop_reason !== 'tool_use') { const text = textOf(r); if (!text) throw new ApiError(502, 'ai_failed', 'The language model sent an empty answer'); return { text, model: s.model } }
      messages.push({ role: 'assistant', content: r.content as Anthropic.Beta.BetaContentBlockParam[] })
      const calls = r.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use'), results = await Promise.all(calls.map(async c => { const x = await run(c.name, c.input); return { type: 'tool_result' as const, tool_use_id: c.id, content: x.text, ...(x.bad ? { is_error: true } : {}) } }))
      messages.push({ role: 'user', content: [...results, ...(i + 1 >= limit ? [{ type: 'text' as const, text: end }] : [])] })
    }
  }
  const messages: object[] = [{ role: 'system', content: o.system }, { role: 'user', content: o.prompt }]
  for (let i = 0; ; i++) {
    const last = i >= limit, m = await chat(s, { messages, ...(last ? {} : { tools: o.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } })) }) })
    if (last || !m.tool_calls?.length) { if (!m.content?.trim()) throw new ApiError(502, 'ai_failed', 'The language model sent an empty answer'); return { text: m.content.trim(), model: s.model } }
    messages.push({ role: 'assistant', content: m.content ?? null, tool_calls: m.tool_calls })
    for (const c of m.tool_calls) { let a: unknown = null; try { a = JSON.parse(c.function.arguments || '{}') } catch { /* told to the model below */ } messages.push({ role: 'tool', tool_call_id: c.id, content: a === null ? 'The arguments are not valid JSON' : (await run(c.function.name, a)).text }) }
    if (i + 1 >= limit) messages.push({ role: 'user', content: end })
  }
}

// ---- text to speech ------------------------------------------------------------------------------------------------
export async function speak(text: string): Promise<Buffer> {
  const s = (await aiSettings()).voice
  if (!s.enabled || !s.url) throw off('The synthetic voice')
  await within('voice', s.charactersPerDay)
  const r = await answer(await send(`${s.url.replace(/\/$/, '')}/audio/speech`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...bearer(s.keyEnc) }, body: JSON.stringify({ model: s.model, voice: s.voice, input: text, response_format: 'mp3' }) }, 300_000)), b = Buffer.from(await r.arrayBuffer())
  await count('voice', s.model, text.length)
  return b
}
