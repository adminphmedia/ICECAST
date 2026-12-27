import { readdirSync, readFileSync, statSync } from 'node:fs'
import { type App, z } from '../http.ts'
import { isStaff } from '../auth.ts'
import { notFound } from '../errors.ts'

type Doc = { slug: string; title: string; summary: string; category: string; order: number; audience: 'all' | 'admin'; updatedAt: string; markdown: string }
type Hint = { title: string; what: string; how: string; steps: string[]; docSlug: string }
const root = new URL('../../../docs/', import.meta.url)
const docs = { cs: new Map<string, Doc>(), en: new Map<string, Doc>() }
const hints = {} as Record<'cs' | 'en', Record<string, Hint>>

export function loadDocs(): void {
  for (const lang of ['cs', 'en'] as const) {
    for (const f of readdirSync(new URL(`${lang}/`, root)).filter(f => f.endsWith('.md'))) {
      const file = new URL(`${lang}/${f}`, root), m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(readFileSync(file, 'utf8'))
      if (!m) throw new Error(`Missing front matter in ${f}`)
      const h = Object.fromEntries(m[1]!.split('\n').map(l => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()])), slug = f.replace(/^\d+-|\.md$/g, '')
      docs[lang].set(slug, { slug, title: h.title!, summary: h.summary!, category: h.category!, order: parseInt(f, 10), audience: h.audience === 'all' ? 'all' : 'admin', updatedAt: statSync(file).mtime.toISOString(), markdown: m[2]!.trim() })
    }
    hints[lang] = JSON.parse(readFileSync(new URL(`${lang}/hints.json`, root), 'utf8'))
  }
}
export const allDocs = () => ({ docs, hints })
/** Sections shown to people of a single station. */
export const STATION_HINTS = ['dashboard-station', 'station-overview', 'station-listeners', 'station-tracks', 'station-export', 'station-connection', 'account', 'players', 'archive', 'audience', 'reports', 'quality', 'monitoring', 'incidents']

export default async function (app: App) {
  const L = z.object({ lang: z.enum(['cs', 'en']).default('cs') }), any = { config: { perm: 'any' as const } }
  const seen = (lang: 'cs' | 'en', staff: boolean) => [...docs[lang].values()].filter(d => staff || d.audience === 'all').sort((a, b) => a.order - b.order)
  app.get('/docs', { ...any, schema: { querystring: L } }, async req => ({ sections: seen(req.query.lang, isStaff(req.actor)).map(({ slug, title, summary, category, order }) => ({ slug, title, summary, category, order })) }))
  app.get('/docs/hints', { ...any, schema: { querystring: L } }, async req => isStaff(req.actor) ? hints[req.query.lang] : Object.fromEntries(Object.entries(hints[req.query.lang]).filter(([k]) => STATION_HINTS.includes(k))))
  app.get('/docs/search', { ...any, schema: { querystring: L.extend({ q: z.string().max(100) }) } }, async req => {
    const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(), words = fold(req.query.q).split(/\s+/).filter(Boolean)
    if (!words.length) return []
    return seen(req.query.lang, isStaff(req.actor)).map(d => {
      const plain = d.markdown.replace(/[#*`>|]/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' '), t = fold(d.title), b = fold(plain)
      if (!words.every(w => t.includes(w) || b.includes(w))) return null
      const at = Math.max(0, b.indexOf(words[0]!) - 60)
      return { slug: d.slug, title: d.title, excerpt: (at ? '…' : '') + plain.slice(at, at + 200).trim() + '…', score: words.filter(w => t.includes(w)).length * 10 + words.reduce((n, w) => n + b.split(w).length - 1, 0) }
    }).filter(x => x !== null).sort((a, b) => b.score - a.score).slice(0, 20).map(({ score: _s, ...d }) => d)
  })
  app.get('/docs/:slug', { ...any, schema: { params: z.object({ slug: z.string() }), querystring: L } }, async req => {
    const d = docs[req.query.lang].get(req.params.slug)
    if (!d || (d.audience === 'admin' && !isStaff(req.actor))) throw notFound()
    return { slug: d.slug, title: d.title, updatedAt: d.updatedAt, markdown: d.markdown }
  })
}
