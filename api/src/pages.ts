import { onColor } from './player.ts'

export const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
export type Lang = 'cs' | 'en'
export const TXT = {
  cs: { season: 'Série', episode: 'Díl', schedule: 'Program', history: 'Co hrálo', requests: 'Písničky na přání', ondemand: 'K poslechu', podcasts: 'Podcasty', listen: 'Poslouchat', empty: 'Zatím tu nic není.', search: 'Hledat interpreta nebo skladbu', name: 'Vaše jméno', message: 'Vzkaz', send: 'Poslat přání', sent: 'Děkujeme, přání jsme přijali.', limit: 'Dnes už jste poslali přání, zkuste to prosím později.', choose: 'Vyberte skladbu.', now: 'Právě vysíláme', download: 'Stáhnout', subscribe: 'Odebírat (RSS)', chapters: 'Kapitoly' },
  en: { season: 'Season', episode: 'Episode', schedule: 'Programme', history: 'What was played', requests: 'Song requests', ondemand: 'On demand', podcasts: 'Podcasts', listen: 'Listen', empty: 'There is nothing here yet.', search: 'Find an artist or a song', name: 'Your name', message: 'Message', send: 'Send the request', sent: 'Thank you, we have your request.', limit: 'You have already sent requests, please try again later.', choose: 'Choose a song.', now: 'On air now', download: 'Download', subscribe: 'Subscribe (RSS)', chapters: 'Chapters' },
}
export type Frame = { slug: string; name: string; logoUrl: string | null; color: string | null; lang: Lang; css: string; tabs: { id: string; label: string }[]; active: string; title: string; embed: boolean }
export function frame(f: Frame, body: string): string {
  const color = f.color ?? '#1f6feb'
  return `<!DOCTYPE html>
<html lang="${f.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(f.title)} · ${esc(f.name)}</title>${f.logoUrl ? `<link rel="icon" href="${esc(f.logoUrl)}">` : ''}
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--text:#15181d;--muted:#5b6472;--line:#dfe3e8;--brand:${color};--on:${onColor(color)}}
@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--text:#eef1f5;--muted:#a0a8b5;--line:#2b303a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif;padding:${f.embed ? '0' : '16px'}}
main{max-width:760px;margin:auto;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px}header{display:flex;gap:14px;align-items:center;margin-bottom:12px}header img{width:48px;height:48px;border-radius:8px;object-fit:cover}
h1{font-size:19px;margin:0;overflow-wrap:anywhere}h2{font-size:15px;margin:20px 0 4px}nav{display:flex;gap:4px 14px;flex-wrap:wrap;border-bottom:1px solid var(--line);margin-bottom:8px}nav a{padding:8px 0;color:var(--muted);text-decoration:none;border-bottom:2px solid transparent}nav a[aria-current]{color:var(--text);border-color:var(--brand);font-weight:600}
ul{list-style:none;margin:0;padding:0}li{display:flex;gap:12px;align-items:center;padding:10px 0;border-bottom:1px solid var(--line)}li:last-child{border:0}li img{width:44px;height:44px;border-radius:6px;object-fit:cover;flex:none}time{flex:none;min-width:92px;color:var(--muted);font-variant-numeric:tabular-nums}
b{font-weight:600;overflow-wrap:anywhere}small{color:var(--muted);display:block}.on{background:color-mix(in srgb,var(--brand) 10%,transparent);margin:0 -10px;padding:10px;border-radius:8px}.grow{flex:1;min-width:0}
input,textarea{width:100%;padding:10px;font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:8px;margin:4px 0 10px}button,.b{padding:9px 16px;border:0;border-radius:8px;background:var(--brand);color:var(--on);font:inherit;font-weight:600;cursor:pointer;text-decoration:none;display:inline-block}
:focus-visible{outline:3px solid var(--brand);outline-offset:2px}audio{width:100%;height:40px}p.m{color:var(--muted)}label.pick{display:flex;gap:10px;width:100%;cursor:pointer}label.pick input{width:auto;margin:0}summary{cursor:pointer;color:var(--muted)}
${f.css.replaceAll('<', '')}</style></head><body><main>${f.embed ? '' : `<header>${f.logoUrl ? `<img src="${esc(f.logoUrl)}" alt="">` : ''}<h1>${esc(f.name)}</h1></header>
<nav>${f.tabs.map(t => `<a href="/player/${f.slug}${t.id ? `/${t.id}` : ''}"${t.id === f.active ? ' aria-current="page"' : ''}>${esc(t.label)}</a>`).join('')}</nav>`}${body}</main></body></html>`
}
const time = (d: Date | string, tz: string, lang: Lang) => new Intl.DateTimeFormat(lang === 'cs' ? 'cs-CZ' : 'en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(new Date(d))
const day = (d: Date | string, tz: string, lang: Lang) => new Intl.DateTimeFormat(lang === 'cs' ? 'cs-CZ' : 'en-GB', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(d))
const none = (lang: Lang) => `<p class="m">${TXT[lang].empty}</p>`
export type Slot = { name: string; description: string | null; start: string; end: string; imageUrl: string | null; presenters: { name: string }[] }
export function schedulePage(items: Slot[], tz: string, lang: Lang): string {
  const now = Date.now()
  return [...Map.groupBy(items, i => day(i.start, tz, lang))].map(([d, l]) => `<h2>${esc(d)}</h2><ul>${l.map(i => { const on = Date.parse(i.start) <= now && Date.parse(i.end) > now; return `<li${on ? ' class="on"' : ''}><time>${time(i.start, tz, lang)}–${time(i.end, tz, lang)}</time>${i.imageUrl ? `<img src="${esc(i.imageUrl)}" alt="">` : ''}<div class="grow"><b>${esc(i.name)}</b>${i.presenters.length ? `<small>${esc(i.presenters.map(p => p.name).join(', '))}</small>` : ''}${i.description ? `<small>${esc(i.description)}</small>` : ''}${on ? `<small>${TXT[lang].now}</small>` : ''}</div></li>` }).join('')}</ul>`).join('') || none(lang)
}
export const historyPage = (l: { time: Date; artist: string | null; title: string; artworkUrl: string | null }[], tz: string, lang: Lang) => l.length ? `<ul>${l.map(t => `<li><time>${time(t.time, tz, lang)}</time>${t.artworkUrl ? `<img src="${esc(t.artworkUrl)}" alt="" loading="lazy">` : ''}<div class="grow"><b>${esc(t.title)}</b>${t.artist ? `<small>${esc(t.artist)}</small>` : ''}</div></li>`).join('')}</ul>` : none(lang)
export function requestsPage(slug: string, songs: { id: string; artist: string | null; title: string }[], search: string, done: 'sent' | 'limit' | null, lang: Lang): string {
  const t = TXT[lang]
  return `${done ? `<p role="status"><b>${t[done]}</b></p>` : ''}<form method="get"><label>${t.search}<input type="search" name="q" value="${esc(search)}"></label></form>
<form method="post" action="/player/${slug}/requests"><ul>${songs.map(s => `<li><label class="pick"><input type="radio" name="fileId" value="${s.id}" required><span><b>${esc(s.title)}</b>${s.artist ? `<small>${esc(s.artist)}</small>` : ''}</span></label></li>`).join('') || none(lang)}</ul>
${songs.length ? `<label>${t.name}<input name="name" maxlength="80" autocomplete="name"></label><label>${t.message}<textarea name="message" maxlength="300" rows="2"></textarea></label><button>${t.send}</button>` : ''}</form>`
}
export const listenPage = (songs: { artist: string | null; title: string; url: string }[], download: boolean, lang: Lang) => songs.length ? `<ul>${songs.map(s => `<li><div class="grow"><b>${esc(s.title)}</b>${s.artist ? `<small>${esc(s.artist)}</small>` : ''}<audio controls preload="none" src="${esc(s.url)}"${download ? '' : ' controlslist="nodownload"'}></audio></div></li>`).join('')}</ul>` : none(lang)
export const podcastsPage = (l: { slug: string; title: string; description: string; artworkUrl: string | null }[], lang: Lang) => l.length ? `<ul>${l.map(p => `<li>${p.artworkUrl ? `<img src="${esc(p.artworkUrl)}" alt="">` : ''}<div class="grow"><a href="/podcasts/${p.slug}"><b>${esc(p.title)}</b></a><small>${esc(p.description.slice(0, 200))}</small></div></li>`).join('')}</ul>` : none(lang)
export function podcastPage(p: { slug: string; title: string; description: string }, episodes: { id: string; title: string; description: string; publishedAt: Date; ext: string; season?: number | null; episode?: number | null; chapters: { start: number; title: string }[] }[], tz: string, lang: Lang): string {
  const t = TXT[lang], at = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
  return `<p class="m">${esc(p.description)}</p><p><a class="b" href="/podcasts/${p.slug}/feed.xml">${t.subscribe}</a></p><ul>${episodes.map(e => `<li><div class="grow"><b>${esc(e.title)}</b><small>${esc([e.season || e.episode ? [e.season && `${t.season} ${e.season}`, e.episode && `${t.episode} ${e.episode}`].filter(Boolean).join(', ') : '', day(e.publishedAt, tz, lang)].filter(Boolean).join(' · '))}</small>${e.description ? `<p>${esc(e.description)}</p>` : ''}<audio controls preload="none" src="/podcasts/${p.slug}/${e.id}.${e.ext}"></audio>${e.chapters.length ? `<details><summary>${t.chapters}</summary>${e.chapters.map(c => `<small>${at(c.start)} ${esc(c.title)}</small>`).join('')}</details>` : ''}</div></li>`).join('') || none(lang)}</ul>`
}

/** Programme data for hybrid radio (ETSI TS 102 818). */
const X = '<?xml version="1.0" encoding="UTF-8"?>\n'
export function siXml(s: { name: string; short: string; description: string | null; website: string | null; logoUrl: string | null; genre: string | null; bearers: { id: string; mime?: string; bitrate?: number | null }[]; fqdn: string; sid: string }): string {
  return `${X}<serviceInformation xmlns="http://www.worlddab.org/schemas/spi/33" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="1" creationTime="${new Date().toISOString()}" originator="ORCA STREAM"><services><service><shortName>${esc([...s.short].slice(0, 8).join(''))}</shortName><mediumName>${esc([...s.name].slice(0, 16).join(''))}</mediumName><longName>${esc([...s.name].slice(0, 128).join(''))}</longName>${s.description ? `<mediaDescription><shortDescription>${esc([...s.description].slice(0, 180).join(''))}</shortDescription></mediaDescription>` : ''}${s.logoUrl ? `<mediaDescription><multimedia type="logo_unrestricted" url="${esc(s.logoUrl)}"/></mediaDescription>` : ''}${s.website ? `<link uri="${esc(s.website)}"/>` : ''}${s.bearers.map(b => `<bearer id="${esc(b.id)}"${b.mime ? ` mimeValue="${esc(b.mime)}"` : ''}${b.bitrate ? ` bitrate="${b.bitrate}"` : ''}/>`).join('')}<radiodns fqdn="${esc(s.fqdn)}" serviceIdentifier="${esc(s.sid)}"/></service></services></serviceInformation>`
}
export function piXml(items: (Slot & { id?: string })[], from: Date, to: Date): string {
  const long = (a: string, b: string) => `PT${Math.round((Date.parse(b) - Date.parse(a)) / 60e3)}M`
  return `${X}<epg xmlns="http://www.worlddab.org/schemas/spi/33"><schedule version="1" creationTime="${new Date().toISOString()}" originator="ORCA STREAM"><scope startTime="${from.toISOString()}" stopTime="${to.toISOString()}"/>${items.map((i, n) => `<programme shortId="${(Math.floor(Date.parse(i.start) / 60e3) + n) % 16777215}"><mediumName>${esc([...i.name].slice(0, 16).join(''))}</mediumName><longName>${esc([...i.name].slice(0, 128).join(''))}</longName><location><time time="${i.start}" duration="${long(i.start, i.end)}"/></location>${i.description ? `<mediaDescription><shortDescription>${esc([...i.description].slice(0, 180).join(''))}</shortDescription></mediaDescription>` : ''}</programme>`).join('')}</schedule></epg>`
}
