export const codecLabel = (codec: string, kbps: number | null) => `${{ mp3: 'MP3', aac: 'AAC', 'he-aac': 'HE-AAC', 'he-aac-v2': 'HE-AAC v2', opus: 'Opus', vorbis: 'Ogg Vorbis', flac: 'FLAC' }[codec] ?? codec}${kbps ? ` ${kbps} kb/s` : ''}`

type Data = { slug: string; name: string; description: string | null; logoUrl: string | null; color: string | null; nowPlaying: { artist: string | null; title: string; artworkUrl: string | null } | null; streams: { url: string; fallbackUrl?: string; type: string; codec: string | null; label: string }[]; css: string; installable: boolean; chromecast: boolean; embed: boolean; more: boolean; ads: boolean; lang: 'cs' | 'en' }
const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const T = { cs: { ad: 'Reklama', play: 'Přehrát', stop: 'Zastavit', volume: 'Hlasitost', quality: 'Kvalita', connecting: 'Připojuji…', error: 'Vysílání teď není dostupné. Zkouším to znovu.', open: 'Otevřít v přehrávači', more: 'Program a další', live: 'Živě', back: 'Zpět o 30 s', begin: 'Od začátku pořadu', air: 'AirPlay', cast: 'Přehrát na televizi nebo reproduktoru' }, en: { ad: 'Advertisement', play: 'Play', stop: 'Stop', volume: 'Volume', quality: 'Quality', connecting: 'Connecting…', error: 'The broadcast is not available right now. Trying again.', open: 'Open in a player', more: 'Programme and more', live: 'Live', back: 'Back 30 s', begin: 'From the start of the programme', air: 'AirPlay', cast: 'Play on a TV or speaker' } }

/** Text colour that stays readable on the station's own colour. */
export function onColor(hex: string): string {
  const [r, g, b] = [1, 3, 5].map(i => { const v = parseInt(hex.slice(i, i + 2), 16) / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? '#111' : '#fff'
}

/** A self-contained page, meant to be opened directly or placed in an iframe. */
export function playerPage(d: Data): string {
  const t = T[d.lang], color = d.color ?? '#1f6feb', data = JSON.stringify({ slug: d.slug, name: d.name, logo: d.logoUrl, streams: d.streams, now: d.nowPlaying, ads: d.ads, t }).replaceAll('<', '\\u003c')
  return `<!DOCTYPE html>
<html lang="${d.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(d.name)}</title>
<meta property="og:title" content="${esc(d.name)}">${d.description ? `<meta property="og:description" content="${esc(d.description)}">` : ''}${d.logoUrl ? `<meta property="og:image" content="${esc(d.logoUrl)}"><link rel="icon" href="${esc(d.logoUrl)}">` : ''}
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--text:#15181d;--muted:#5b6472;--line:#dfe3e8;--brand:${color};--on:${onColor(color)}}
@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--text:#eef1f5;--muted:#a0a8b5;--line:#2b303a}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:16px/1.45 system-ui,sans-serif;padding:12px}
main{width:100%;max-width:440px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;display:grid;grid-template-columns:auto 1fr;gap:6px 16px;align-items:center}
img{width:72px;height:72px;border-radius:10px;object-fit:cover;background:var(--line)}h1{font-size:18px;margin:0;overflow-wrap:anywhere}
#now{margin:2px 0 0;color:var(--muted);min-height:1.45em;overflow-wrap:anywhere}.row{grid-column:1/-1;display:flex;gap:14px;align-items:center;margin-top:10px}
#play{flex:none;width:56px;height:56px;border:0;border-radius:50%;background:var(--brand);color:var(--on);cursor:pointer;display:grid;place-items:center}#play svg{width:24px;height:24px;fill:currentColor}
:focus-visible{outline:3px solid var(--brand);outline-offset:3px}input{flex:1;min-width:0;accent-color:var(--brand);height:28px}select{font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px;max-width:50%}
a{color:var(--muted);font-size:14px}.nologo{grid-template-columns:1fr}[hidden]{display:none!important}.t{padding:7px 12px;border:1px solid var(--line);border-radius:8px;background:none;color:inherit;font:inherit;font-size:14px;cursor:pointer}
${d.embed ? 'body{padding:0;background:none}main{max-width:none}' : ''}${d.css.replaceAll('<', '')}
</style>${d.installable && !d.embed ? `<link rel="manifest" href="/player/${d.slug}/manifest.webmanifest"><meta name="theme-color" content="${color}">` : ''}</head><body><main id="box" class="${d.logoUrl ? '' : 'nologo'}"><img id="art"${d.logoUrl ? ` src="${esc(d.logoUrl)}"` : ' hidden'} alt="">
<div><h1>${esc(d.name)}</h1><p id="now" aria-live="polite"></p></div>
<div class="row"><button id="play" aria-label="${t.play}"></button><input id="vol" type="range" min="0" max="1" step="0.02" aria-label="${t.volume}">${d.streams.length > 1 ? `<select id="q" aria-label="${t.quality}">${d.streams.map((s, i) => `<option value="${i}">${esc(s.label)}</option>`).join('')}</select>` : ''}</div>
<div class="row" id="shift" hidden><button class="t" id="back">${t.back}</button><button class="t" id="begin" hidden>${t.begin}</button><input id="seek" type="range" min="0" max="100" step="1" aria-label="${t.back}"><button class="t" id="live">${t.live}</button></div>
<div class="row" style="margin-top:4px"><a href="/api/v1/public/stations/${d.slug}.m3u">${t.open}</a>${d.more ? `<a href="/player/${d.slug}/schedule"${d.embed ? ' target="_blank"' : ''}>${t.more}</a>` : ''}${d.chromecast ? `<button class="t" id="cast" hidden>${t.cast}</button>` : ''}<button class="t" id="air" hidden>${t.air}</button></div></main>
<script>
const D=${data},$=i=>document.getElementById(i),audio=new Audio(),btn=$('play'),now=$('now'),q=$('q');audio.preload='none';
const icon=on=>'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+(on?'M6 6h12v12H6z':'M7 4l14 8-14 8z')+'"/></svg>';
let want=false,wait=1000,timer,msg='';
const types={mp3:'audio/mpeg',aac:'audio/aac','he-aac':'audio/aac','he-aac-v2':'audio/aac',opus:'audio/ogg; codecs=opus',vorbis:'audio/ogg; codecs=vorbis',flac:'audio/ogg; codecs=flac'};
const isHls=s=>s&&s.type==='hls',native=audio.canPlayType('application/vnd.apple.mpegurl');let hls=null,lost=false,at=Date.now();
let cur=Math.max(0,D.streams.findIndex(s=>!isHls(s)&&(!s.codec||audio.canPlayType(types[s.codec]||''))));if(q)q.value=cur;
function show(){now.textContent=msg||(D.now?(D.now.artist?D.now.artist+' – ':'')+D.now.title:'');btn.innerHTML=icon(want);btn.setAttribute('aria-label',want?D.t.stop:D.t.play);
 const a=$('art'),u=D.now&&D.now.artworkUrl||D.logo;a.hidden=!u;$('box').className=u?'':'nologo';if(u&&a.getAttribute('src')!==u)a.src=u
 if('mediaSession'in navigator)navigator.mediaSession.metadata=new MediaMetadata({title:D.now?D.now.title:D.name,artist:D.now&&D.now.artist||D.name,artwork:[{src:D.now&&D.now.artworkUrl||D.logo||''}].filter(x=>x.src)})}
let ad=null;
// How it plays for the listener: no name, no number of the device, one line when the listening ends.
let xp=null;const xpNew=()=>{if(!xp)xp={at:performance.now(),startMs:null,stalls:0,stalledMs:0,since:0}};
function xpEnd(failed){if(!xp)return;const x=xp;xp=null;if(x.since)x.stalledMs+=performance.now()-x.since;const s=(performance.now()-x.at)/1000;if(x.startMs===null&&!failed)return;
 navigator.sendBeacon&&navigator.sendBeacon('/api/v1/public/stations/'+D.slug+'/experience',new Blob([JSON.stringify({startMs:x.startMs===null?null:Math.round(x.startMs),stalls:x.stalls,stalledMs:Math.round(x.stalledMs),seconds:Math.round(s),failed:!!failed,codec:(D.streams[cur]||{}).codec||null})],{type:'text/plain'}))}
audio.onwaiting=()=>{if(xp&&xp.startMs!==null&&!xp.since){xp.since=performance.now();xp.stalls++}};addEventListener('pagehide',()=>xpEnd(false));
function start(){if(!D.streams.length)return;want=true;msg=D.t.connecting;show();drop();
 if(D.ads){D.ads=false;fetch('/api/v1/public/stations/'+D.slug+'/ad?platform='+(window.self===window.top?'web':'embed'),{signal:AbortSignal.timeout(4000)}).then(r=>r.status===200?r.json():null).catch(()=>null).then(a=>{if(!want)return;if(!a)return start();
  ad=a;msg=D.t.ad;show();const v=audio.volume,done=()=>{if(ad!==a)return;ad=null;audio.volume=Number($('vol').value);if(want)start()},say=x=>fetch('/api/v1/public/ads/'+a.token+'/'+x,{method:'POST',keepalive:true}).catch(()=>{});
  audio.volume=Math.min(1,v*Math.pow(10,a.gainDb/20));audio.src=a.url;a.begin=()=>{a.begin=null;say('start')};a.end=()=>{say('complete');done()};a.fail=done;audio.play().catch(e=>{if(e.name==='NotAllowedError'){ad=null;stop()}else done()})});return}
 if(Date.now()-at>36e5){at=Date.now();fetch('/api/v1/public/stations/'+D.slug).then(r=>r.json()).then(x=>{D.streams=x.streams;start()}).catch(retry);return}
 xpNew();const s=D.streams[cur],u=lost&&s.fallbackUrl||s.url,go=()=>audio.play().catch(e=>{if(e.name==='NotAllowedError')stop()});$('shift').hidden=!isHls(s);
 if(isHls(s)&&!native){const run=()=>{if(!want)return;hls=new Hls({liveSyncDurationCount:3});hls.on(Hls.Events.ERROR,(e,x)=>{if(x.fatal){if(s.fallbackUrl)lost=!lost;retry()}});hls.loadSource(u);hls.attachMedia(audio);hls.on(Hls.Events.MANIFEST_PARSED,go)};if(window.Hls)run();else{const e=document.createElement('script');e.src='/player/hls.js';e.onload=run;e.onerror=retry;document.head.append(e)}return}
 audio.src=isHls(s)?u:u+(u.includes('?')?'&':'?')+'t='+Date.now();go()}
function drop(){if(hls){hls.destroy();hls=null}}
const span=()=>audio.seekable.length?[audio.seekable.start(0),audio.seekable.end(audio.seekable.length-1)]:null;
audio.ontimeupdate=()=>{const r=span();if(!r||$('shift').hidden||document.activeElement===$('seek'))return;$('seek').max=Math.round(r[1]-r[0]);$('seek').value=Math.round(audio.currentTime-r[0]);programme();$('begin').hidden=!began||(Date.now()-began)/1000>r[1]-r[0]};
// The programme on air can be heard from its start as long as the stream still keeps that part.
let began=0,asked=0;function programme(){if(Date.now()-asked<6e4)return;asked=Date.now();fetch('/api/v1/public/stations/'+D.slug+'/schedule').then(r=>r.json()).then(l=>{const n=Date.now(),i=l.flatMap(x=>x.items).find(i=>Date.parse(i.start)<=n&&Date.parse(i.end)>n);began=i?Date.parse(i.start):0}).catch(()=>{})}
$('begin').onclick=()=>{const r=span();if(r&&began)audio.currentTime=Math.max(r[0],r[1]-(Date.now()-began)/1000)};
if(window.WebKitPlaybackTargetAvailabilityEvent){audio.addEventListener('webkitplaybacktargetavailabilitychanged',e=>{$('air').hidden=e.availability!=='available'});$('air').onclick=()=>audio.webkitShowPlaybackTargetPicker()}
$('seek').onchange=e=>{const r=span();if(r)audio.currentTime=r[0]+Number(e.target.value);e.target.blur()};$('back').onclick=()=>{const r=span();if(r)audio.currentTime=Math.max(r[0],audio.currentTime-30)};$('live').onclick=()=>{const r=span();if(r)audio.currentTime=hls&&hls.liveSyncPosition||r[1]-6};
function stop(){xpEnd(false);want=false;if(ad){ad=null;audio.volume=Number($('vol').value)}drop();clearTimeout(timer);msg='';audio.removeAttribute('src');audio.load();show()}
function retry(){if(!want)return;if(xp){if(xp.startMs===null)xpEnd(true);else if(!xp.since){xp.since=performance.now();xp.stalls++}}msg=D.t.error;show();clearTimeout(timer);timer=setTimeout(start,wait);wait=Math.min(wait*2,30000)}
audio.onplaying=()=>{if(ad){ad.begin&&ad.begin();return}if(xp){const n=performance.now();if(xp.startMs===null)xp.startMs=n-xp.at;else if(xp.since){xp.stalledMs+=n-xp.since;xp.since=0}}msg='';wait=1000;show()};audio.onerror=()=>ad?ad.fail():!hls&&audio.getAttribute('src')&&((D.streams[cur]||{}).fallbackUrl&&(lost=!lost),retry());audio.onended=()=>ad?ad.end():retry();
btn.onclick=()=>want?stop():start();$('vol').value=audio.volume=Number(localStorage.getItem('vol')||.9);$('vol').oninput=e=>{audio.volume=e.target.value;localStorage.setItem('vol',e.target.value)};
if(q)q.onchange=()=>{cur=Number(q.value);if(want)start()};
if('mediaSession'in navigator){navigator.mediaSession.setActionHandler('play',start);navigator.mediaSession.setActionHandler('pause',stop);navigator.mediaSession.setActionHandler('stop',stop)}
new EventSource('/api/v1/public/stations/'+D.slug+'/events').addEventListener('now-playing',e=>{D.now=JSON.parse(e.data);show()});show();${d.installable && !d.embed ? `if('serviceWorker'in navigator)navigator.serviceWorker.register('/player/'+D.slug+'/sw.js',{scope:'/player/'+D.slug}).catch(()=>{});` : ''}
${d.chromecast ? `window.__onGCastApiAvailable=ok=>{if(!ok)return;const c=cast.framework.CastContext.getInstance();c.setOptions({receiverApplicationId:chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,autoJoinPolicy:'origin_scoped'});const b=$('cast');b.hidden=false;b.onclick=async()=>{await c.requestSession();const s=D.streams[cur],m=new chrome.cast.media.MediaInfo(s.url,isHls(s)?'application/vnd.apple.mpegurl':types[s.codec]||'audio/mpeg');m.streamType='LIVE';m.metadata=new chrome.cast.media.GenericMediaMetadata();m.metadata.title=D.name;await c.getCurrentSession().loadMedia(new chrome.cast.media.LoadRequest(m));stop()}};` : ''}
</script>${d.chromecast ? '<script src="https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1" async></script>' : ''}</body></html>`
}

type Share = { name: string; station: string; color: string | null; timezone: string; from: Date; to: Date; status: string; audioUrl: string | null; download: boolean; wrong: boolean; lang: 'cs' | 'en' }
const S = {
  cs: { password: 'Heslo', open: 'Otevřít', wrong: 'Heslo není správné.', locked: 'Záznam je chráněný heslem.', preparing: 'Záznam se připravuje. Stránka se sama obnoví.', failed: 'Záznam se nepodařilo připravit.', download: 'Stáhnout' },
  en: { password: 'Password', open: 'Open', wrong: 'The password is not correct.', locked: 'The recording is protected by a password.', preparing: 'The recording is being prepared. The page refreshes itself.', failed: 'The recording could not be prepared.', download: 'Download' },
}
/** Page of a shared piece of the archive. Works without scripts. */
export function sharePage(d: Share): string {
  const t = S[d.lang], color = d.color ?? '#1f6feb', fmt = new Intl.DateTimeFormat(d.lang === 'cs' ? 'cs-CZ' : 'en-GB', { timeZone: d.timezone, dateStyle: 'long', timeStyle: 'medium' })
  const body = d.audioUrl ? `<audio controls preload="metadata" src="${esc(d.audioUrl)}"${d.download ? '' : ' controlslist="nodownload"'}></audio>${d.download ? `<a class="b" href="${esc(d.audioUrl)}&amp;download=1">${t.download}</a>` : ''}`
    : d.status === 'preparing' ? `<p>${t.preparing}</p>` : d.status === 'failed' ? `<p>${t.failed}</p>`
    : `<form method="post"><p>${t.locked}</p>${d.wrong ? `<p class="e" role="alert">${t.wrong}</p>` : ''}<label>${t.password}<input type="password" name="password" required autofocus autocomplete="off"></label><button class="b">${t.open}</button></form>`
  return `<!DOCTYPE html>
<html lang="${d.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(d.name)}</title>${d.status === 'preparing' ? '<meta http-equiv="refresh" content="4">' : ''}
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--text:#15181d;--muted:#5b6472;--line:#dfe3e8;--brand:${color};--on:${onColor(color)}}
@media(prefers-color-scheme:dark){:root{--bg:#0f1216;--card:#181c22;--text:#eef1f5;--muted:#9aa4b2;--line:#2b323c}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif;padding:16px}
main{width:100%;max-width:520px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}h1{font-size:20px;margin:0 0 4px;overflow-wrap:anywhere}p{margin:0 0 16px;color:var(--muted)}.e{color:#d92d20}
audio{width:100%;display:block}label{display:block;margin-bottom:12px}input{display:block;width:100%;margin-top:4px;padding:10px;font:inherit;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:inherit}
.b{display:inline-block;margin-top:16px;padding:10px 18px;border:0;border-radius:8px;background:var(--brand);color:var(--on);font:inherit;font-weight:600;text-decoration:none;cursor:pointer}form .b{margin-top:0}
</style></head><body><main><h1>${esc(d.name)}</h1><p>${esc(d.station)} · ${esc(fmt.format(d.from))} – ${esc(new Intl.DateTimeFormat(d.lang === 'cs' ? 'cs-CZ' : 'en-GB', { timeZone: d.timezone, timeStyle: 'medium' }).format(d.to))}</p>${body}</main></body></html>`
}
