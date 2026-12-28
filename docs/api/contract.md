# API kontrakt – ORCA STREAM API (v1, server 0.7.1)

Backend pro administraci. UI (Lovable) mluví **jen** s tímto API, nikdy přímo s Icecastem. Icecast **2.5.0**, volitelně Icecast KH.

Označení **[E1]–[E5]** je etapa. Všechny sekce jsou hotové a odpovídají serveru 0.5.0. Starší server na novější cesty odpoví 404 nebo 501 `not_available`, UI pak ukáže, že je potřeba aktualizace. Které moduly jsou živé, říká `GET /system/features` → `{features: Record<string, boolean>}` (klíč = modul, např. `monitoring`, `archive`).

## 1. Základy

| Věc | Hodnota |
|---|---|
| Base path | `{API_URL}/api/v1`, `API_URL` je v UI konfigurovatelná (env `VITE_API_URL`). Musí být HTTPS, jinak prohlížeč volání z https stránky zablokuje. |
| Přihlášení | `Authorization: Bearer <token>`, žádné cookies. Token je neprůhledný řetězec, platí 12 h od posledního použití. 401 = odhlásit a na login. |
| CORS | Server povolí originy z env `CORS_ORIGINS` (doména Lovable aplikace). |
| Formát | JSON, UTF-8, klíče camelCase. Časy ISO 8601 v UTC, velikosti v bajtech, trvání v sekundách. |
| Jazyk | API vrací kódy chyb, texty překládá UI. Dokumentace má `?lang=cs\|en`. |
| Tajné hodnoty | Uložené heslo se vrací jako `"********"`. Poslání `"********"` zpět = beze změny. `null` = smazat. |
| Stránkování | `?page=1&pageSize=50` (max 200) → `{ items, page, pageSize, total }` |
| Období | `?from=ISO&to=ISO` (výchozí posledních 24 h); časové řady navíc `&step=auto\|minute\|hour\|day` |

### Chyby
```ts
type ApiError = { error: { code: string; message: string; fields?: { path: string; code: string; message: string }[] } }
```
| HTTP | code |
|---|---|
| 400 | `validation_failed` (s `fields`, `path` např. `mounts.0.maxListeners`), `bad_request` |
| 401 | `unauthenticated`, `invalid_credentials` |
| 403 | `forbidden`, `password_change_required` |
| 404 | `not_found` |
| 409 | `conflict` (duplicitní název), `draft_changed`, `source_offline` |
| 429 | `rate_limited` (hlavička `Retry-After`) |
| 501 | `not_available` (modul ještě není nasazený) |
| 502 | `node_offline`, `icecast_unavailable`, `icecast_error` |

### Role a oprávnění
| role | rozsah | práva |
|---|---|---|
| `admin` | vše | všechno; zatím jediný mění nastavení |
| `operator` | vše | čtení všeho, přepínání zdrojů, incidenty |
| `customer` | stanice svého zákazníka | čtení, reporty, uživatelé vlastních stanic |
| `station` | přiřazené stanice | čtení dat a statistik |

UI se řídí polem `Me.permissions` (ne názvem role): `system:read|write, instances:read|write|control, stations:read|write, routing:read|write|switch, media:read|write, metadata:write, stats:read, monitoring:read, incidents:read|write, archive:read|export|write, users:read|write, customers:read|write, billing:read|write, ads:read|write, audit:read, apikeys:write`.
Značka (S) = dostupné i rolím `customer` a `station`, vždy jen pro jejich stanice. IP posluchačů vidí zkrácené (`203.0.113.x`). Cizí objekt vrací 404.

## 2. Přihlášení a účet (oba)
```
POST /auth/login            {username,password,totp?} → {token, expiresAt, user: Me}   | 401 `totp_required`
POST /auth/totp/setup       → {secret, otpauthUrl} · POST /auth/totp/enable {code} → {recoveryCodes[]} · POST /auth/totp/disable {password}
POST /auth/logout           → 204
POST /auth/forgot-password  {email} → 204 vždy · POST /auth/reset-password {token,newPassword} → 204
GET  /setup → {needed} · POST /setup {token, username, password, hostname} → {token, user}     první spuštění, token vypíše instalace
GET  /auth/me               → Me
PUT  /auth/me               {language?, theme?} → Me
POST /auth/change-password  {currentPassword,newPassword} → 204   (min. 10 znaků)
```
```ts
type Me = { id: string; username: string; role: 'admin'|'operator'|'customer'|'station'; permissions: string[]; totpEnabled: boolean;
  customerId: string|null; stations: { id: string; name: string }[];   // prázdné u admin a operator = všechny
  language: 'cs'|'en'; theme: 'light'|'dark'|'system'; mustChangePassword: boolean }
```

## 3. Živá data
```
POST /stream/ticket  (S) → {ticket}            jednorázový, platí 30 s
GET  /stream?ticket=… (S)                      SSE (text/event-stream)
```
Prohlížečový `EventSource` neumí hlavičku Authorization, proto ticket. Po odpojení vzít nový ticket.

| event | data | interval |
|---|---|---|
| `server` | `ServerStatus` (jen admin) | 5 s |
| `mounts` | `LiveMount[]` (station: jen svoje) | 5 s |
| `track` | `{mountName, title, artist, startedAt}` | při změně |
| `activity` | `ActivityEvent` | při události |
| `source-switch` | `{stationId, outputId, fromSourceId, toSourceId, reason, at}` | při přepnutí |
| `nodes` | `NodeStatus[]` (jen admin, operator) | 10 s |
| `levels` | `{stationId, l, r, lufs}` v dB; jen s `?levels=<stationId>` | 5× za s [E2] |
| `incident` | `Incident` | při změně [E2] |
| `config` | `{instanceId, draftRevision, activeRevision, hasPendingChanges}` (jen admin) | při změně |

## 4. Dashboard, uzly a instance (admin, operator čte)
Uzel (`node`) je server s agentem. Instance je jeden běžící Icecast na uzlu.
```
GET  /dashboard            → {listeners, listenersPeakToday, stationsOnline, stationsTotal, stationsOnBackup, bandwidthOutBps, nodesOnline, nodesTotal,
                              openIncidents, warnings, topStations:{stationId,name,listeners}[]}
GET  /dashboard/history?from&to&step&by=total|station|instance → {series:{key,label,points:{time,listeners,sources,bandwidthOutBps}[]}[]}
GET  /activity?page&stationId&type → stránka ActivityEvent
GET  /nodes                → NodeStatus[]
POST /nodes                {name, location} → {node, enrollCommand}    jednorázový příkaz pro instalaci agenta, platí 1 h
PUT|DELETE /nodes/{id}     {name, location, publicHost, maxBandwidthBps, maintenance}
GET  /nodes/{id}/history?from&to&step → {points:{time,cpuPercent,memoryPercent,netOutBps,netInBps,diskPercent}[]}
GET  /nodes/{id}/services  → {name, kind:'icecast'|'engine'|'agent', status:'running'|'stopped'|'failed'|'starting', since, restarts, cpuPercent, memoryBytes, openFiles, connections}[]
POST /nodes/{id}/services/{name}/{start|stop|restart}  {confirm:true} → 202 {commandId}
GET  /commands/{id}        → {id, status:'queued'|'running'|'done'|'failed', error, createdAt, finishedAt}
GET  /instances            → {id,nodeId,name,engine:'icecast'|'icecast-kh',role:'origin'|'edge',status:ServerStatus}[]
POST /instances            {nodeId,name,engine,role} · GET|PUT|DELETE /instances/{id}
GET  /instances/{id}/status → ServerStatus
POST /instances/{id}/reload → 202 {commandId}      stream běží dál
POST /instances/{id}/restart {confirm:true} → 202 {commandId}   odpojí posluchače i zdroje
```
```ts
type NodeStatus = { id: string; name: string; location: string; publicHost: string|null; online: boolean; lastSeenAt: string|null; agentVersion: string|null; maintenance: boolean;
  maxBandwidthBps: number|null; netOutBps: number; netInBps: number; netErrors: number; cpuPercent: number; loadAverage: number; memoryUsedBytes: number; memoryTotalBytes: number;
  diskUsedBytes: number; diskTotalBytes: number; openFiles: number; connections: number; desiredRevision: number; appliedRevision: number; applyError: string|null }
type ServerStatus = { online: boolean; version: string|null; startedAt: string|null; host: string; location: string; admin: string;
  listeners: number; listenersPeakToday: number; clients: number; clientsLimit: number; sources: number; sourcesLimit: number;
  listenerConnections: number; sourceConnections: number; bandwidthOutBps: number; bandwidthInBps: number;
  restartRequired: boolean; warnings: { code: string; params?: Record<string,string> }[] }
type ActivityEvent = { id: string; time: string; stationId: string|null; instanceId: string|null; type: 'source-switch'|'service-restart'|'node-online'|'node-offline'| 'source-connect'|'source-disconnect'|'metadata'|'listener-peak'|
  'config-applied'|'server-start'|'server-stop'|'dumpfile-opened'|'dumpfile-closed'|'dumpfile-error'|'login-failed'; mountName: string|null; detail: Record<string,string> }
```
Varovné kódy: `default_password`, `hostname_localhost`, `clients_near_limit`, `sources_near_limit`, `disk_low`, `tls_certificate_expiring`, `tls_certificate_missing`, `restart_required`, `yp_admin_email_invalid`.

## 5. Živé ovládání mountů (admin)
Vše pod `/instances/{instanceId}`.
`{mount}` je název mountu zakódovaný `encodeURIComponent`, např. `%2Flive.mp3`.
```
GET    /instances/{id}/mounts                            → LiveMount[]
GET    /instances/{id}/mounts/{mount}                    → LiveMount
GET    /instances/{id}/mounts/{mount}/listeners          → LiveListener[]
DELETE /instances/{id}/mounts/{mount}/listeners/{id}     → 204   odpojit posluchače
POST   /instances/{id}/mounts/{mount}/move-listeners     {destination, listenerId?} → 204
POST   /instances/{id}/mounts/{mount}/metadata           {title, artist?, url?} → 204   (MP3/AAC; Ogg dle zdroje)
POST   /instances/{id}/mounts/{mount}/fallback           {fallbackMount} → 204   dočasně, do odpojení zdroje
DELETE /instances/{id}/mounts/{mount}/source             → 204   odpojit zdroj
DELETE /instances/{id}/mounts/{mount}/dump               → 204   ukončit nahrávání do souboru
```
```ts
type LiveMount = { mountName: string; online: boolean; stationId: string|null; name: string|null; description: string|null; genre: string|null; url: string|null;
  contentType: string|null; subtype: string|null; bitrateKbps: number|null; sampleRate: number|null; channels: number|null; public: boolean;
  listeners: number; listenerPeak: number; maxListeners: number|null; slowListeners: number; title: string|null; artist: string|null;
  startedAt: string|null; sourceIp: string|null; sourceAgent: string|null; bytesIn: number; bytesOut: number; listenUrl: string;
  isRelay: boolean; instanceId: string; hasAuth: boolean; fallbackMount: string|null }
type LiveListener = { id: string; ip: string; country: string|null; userAgent: string|null; player: string; username: string|null; role: string|null;
  referer: string|null; connectedSeconds: number; tls: boolean; protocol: string; latitude: number|null; longitude: number|null }
```

## 6. Konfigurace Icecastu (admin)
Vše pod `/instances/{instanceId}/config`. Mounty stanic (sekce 9) se do konfigurace doplňují samy a jsou v `config.mounts` s `managed: true` (v editoru jen pro čtení, s odkazem na stanici). Ručně lze přidat libovolné další mounty.
Úpravy se ukládají do **konceptu**. Do Icecastu se dostanou až akcí *Použít*. Každá změna konceptu zvýší `draftRevision`.

```
GET  /instances/{id}/config                    → {draft: IcecastConfig, draftRevision, activeRevision, hasPendingChanges}
GET  /instances/{id}/config/{section}          → sekce z konceptu
PUT  /instances/{id}/config/{section}          celá sekce → uložená sekce + hlavička X-Draft-Revision
POST /instances/{id}/config/validate           → {valid, errors: Issue[], warnings: Issue[]}
GET  /instances/{id}/config/diff               → {xmlActive, xmlDraft, unified, changes:{path,before,after}[], requiresRestart: boolean, restartReasons: string[]}
POST /instances/{id}/config/apply              {draftRevision, note?, allowRestart?: boolean} → {revision, reloaded, restarted}
POST /instances/{id}/config/discard            → 204   zahodí koncept
GET  /instances/{id}/config/xml?which=draft|active → text/xml (hesla skrytá; ?secrets=1 s hesly pro zálohu, zapíše se do auditu)
PUT  /instances/{id}/config/xml                tělo text/xml → načte XML do konceptu (import / pokročilý editor)
GET  /instances/{id}/config/revisions?page     → stránka {revision, createdAt, createdBy, note, active}
GET  /instances/{id}/config/revisions/{n}/xml  → text/xml
POST /instances/{id}/config/revisions/{n}/restore → nahraje verzi do konceptu
```
`apply` vrací 409 `draft_changed`, pokud koncept mezitím upravil někdo jiný. Pokud změna vyžaduje restart a `allowRestart` není true, uloží se a znovu načte, zbytek počká (`restartRequired`). `Issue = {path, code, message}`.

`{section}` = `general | limits | authentication | listenSockets | httpHeaders | mounts | relays | master | directories | paths | logging | security | events`

```ts
type IcecastConfig = {
  general: { hostname: string; location: string; admin: string; serverId: string|null; fileserve: boolean };
  limits: { clients: number; sources: number; queueSize: number; burstSize: number; bodySize: number;       // výchozí 256, 16, 512000, 65536, 4096
            clientTimeout: number; headerTimeout: number; sourceTimeout: number; bodyTimeout: number;       // 2–600 s; výchozí 30, 15, 10, 25
            serverIdleTimeout: number };                                                                   // 15–3600 s, výchozí 300
  authentication: { sourcePassword: Secret; relayUser: string; relayPassword: Secret; adminUser: string; adminPassword: Secret;
                    shoutcastUser: string; roles: AuthRole[] };
  listenSockets: ListenSocket[];
  httpHeaders: HttpHeader[];
  mounts: Mount[];
  relays: Relay[];
  master: { enabled: boolean; server: string|null; port: number; updateInterval: number; username: string; password: Secret; relaysOnDemand: boolean };
  directories: { url: string; timeout: number; touchInterval: number; listenSocketId: string|null }[];      // YP
  paths: { allowIp: string[]; denyIp: string[]; mimeTypes: string|null; geoipEnabled: boolean; resources: Resource[] };
  logging: { accessLog: boolean; errorLog: boolean; playlistLog: boolean; logLevel: 'debug'|'information'|'warning'|'error';
             logSize: number /* kB */; logArchive: boolean; memoryBacklog: { error: number; access: number; playlist: number } /* 8–1024 řádků */ };
  security: { tlsCertificateId: string|null; tlsAllowedCiphers: string|null; prngSeeds: { type: 'profile'|'device'|'read-once'|'read-write'|'static'; value: Secret; size: number|null }[] };
  events: EventBinding[];
}
type Secret = string|null
type HttpHeader = { type: 'static'|'cors'; name: string; value: string|null; status: number|null }
type ListenSocket = { id: string; type: 'normal'|'virtual'; port: number; bindAddress: string|null; tls: 'disabled'|'auto'|'auto_no_plain'|'rfc2817'|'rfc2818';
  shoutcastMount: string|null; shoutcastCompat: boolean; trustedProxies: string[]; clientAddress: string|null; onBehalfOf: string|null;
  soSndbuf: number|null /* 1024–65536 */; listenBacklog: number|null /* 1–128 */; roles: AuthRole[]; httpHeaders: HttpHeader[] }
type Mount = { type: 'normal'|'default'; managed: boolean; mountName: string|null /* null jen u default */; stationId: string|null;
  username: string|null; password: Secret; clusterPassword: Secret /* zastaralé, jen pro úplnost */;
  maxListeners: number|null; maxListenerDuration: number|null;
  streamName: string|null; streamDescription: string|null; streamUrl: string|null; genre: string|null; bitrate: string|null; contentType: string|null; subtype: string|null;
  public: 'source'|'yes'|'no'; hidden: boolean; allowDirectAccess: boolean;
  intro: string|null; fallbackMount: string|null; fallbackOverride: 'none'|'all'|'own'; fallbackWhenFull: boolean;
  dumpFile: string|null /* např. zaznam-%F.mp3 */; dumpFileInterpolation: 'default'|'none'|'strftime'|'uuid'; dumpFileSizeLimit: number|null; dumpFileTimeLimit: number|null;
  burstSize: number|null; queueSize: number|null; sourceTimeout: number|null; icyMetadataInterval: number|null; charset: string|null; maxHistory: number|null;
  onConnect: string|null; onDisconnect: string|null;
  roles: AuthRole[]; httpHeaders: HttpHeader[]; events: EventBinding[] }
type AuthRole = { name: string|null; type: 'anonymous'|'static'|'legacy-password'|'htpasswd'|'url'|'enforce-auth';
  matchMethods: string[]; noMatchMethods: string[]; matchWeb: boolean|null; noMatchWeb: boolean|null; matchAdmin: string[]; noMatchAdmin: string[]; matchOrigin: string[]; noMatchOrigin: string[];
  allowMethods: string[]; denyMethods: string[];               // get, post, head, options, put, source, stats, delete, *
  allowAdmin: string[]; denyAdmin: string[];                                          // názvy admin příkazů nebo *
  allowWeb: boolean|null; allowAll: boolean|null; denyAll: boolean|null;
  connectionsPerUser: number|null; connectionDuration: number|null; mayAlter: string[]; mayNotAlter: string[]; // noop, rewrite, redirect, redirect_see_other, redirect_temporary, redirect_permanent, send_error
  onFailedAction: string|null; onFailedArgument: string|null; onDenyAction: string|null; onDenyArgument: string|null;   // hodnoty jako mayAlter
  managementUrl: string|null; httpHeaders: HttpHeader[]; options: RoleOptions }
type RoleOptions = {
  username?: string; password?: Secret;                                               // static, legacy-password, url
  userListId?: string;                                                                // htpasswd → sekce 7
  clientAdd?: string; clientRemove?: string; actionAdd?: string; actionRemove?: string; headers?: string[]; headerPrefix?: string;   // url
  headerAuth?: string; headerTimelimit?: string; headerMessage?: string; headerAlterAction?: string; headerAlterArgument?: string }  // url
type Relay = { localMount: string; onDemand: boolean; upstreams: Upstream[] }
type Upstream = { type: 'normal'|'default'; uri: string|null; server: string|null; port: number|null; mount: string|null; username: string|null; password: Secret;
  bindAddress: string|null; relayShoutcastMetadata: boolean }
type Resource = { source: string; destination: string|null; prefixMatch: boolean; listenSocketId: string|null; port: number|null; bindAddress: string|null; vhost: string|null;
  omode: 'default'|'normal'|'legacy'|'strict' }                                        // alias / přesměrování cesty
type EventBinding = { trigger: string; type: 'url'|'exec'|'log'|'terminate';
  url?: string; username?: string; password?: Secret; action?: string; legacy?: boolean; // url
  executable?: string; defaultArguments?: 'default'|'no_defaults'|'uri'|'uri_and_trigger'|'legacy'; arguments?: string[]; // exec
  prefix?: string; level?: 'debug'|'information'|'warning'|'error' }                    // log
```
Triggery událostí: `icecast-start`, `icecast-stop`, `icecast-active`, `icecast-idle`, `source-connect`, `source-disconnect`, `source-listener-attach`, `source-listeners-changed`, `source-listeners-is-zero`, `source-flags-changed`, `format-metadata-changed`, `dumpfile-opened`, `dumpfile-closed`, `dumpfile-error`.

Omezení validace: 1–65535 porty; `mountName` začíná `/`, je jedinečný, nesmí být `/admin…`; `burstSize` < `queueSize`; nejvýš jeden mount typu `default`; `fallbackMount` nesmí tvořit smyčku.

Icecast 2.5 umí za běhu načíst i porty, certifikáty a limity, takže *Použít* běžně znamená reload bez výpadku. Část nastavení mountu se projeví až při dalším připojení zdroje. `requiresRestart` je rezerva: UI ho musí umět zobrazit, ale bude většinou `false`.

### Jen ke čtení, spravuje server
`GET /instances/{id}/config/system → {baseDir, logDir, webRoot, adminRoot, pidFile, chroot, user, group}`. Tyto cesty a uživatele určuje kontejner, změna přes UI by server odstavila.

## 7. Soubory, certifikáty, seznamy posluchačů (admin)
```
GET    /files?kind=intro|fallback|recording → {id,name,kind,sizeBytes,contentType,createdAt,path}[]   path = hodnota pro intro / fallbackMount
POST   /files              multipart: file, kind=intro|fallback → soubor (max 100 MB)
GET    /files/{id}/download · DELETE /files/{id}
GET    /certificates       → {id,name,subject,issuer,notAfter,domains[]}[]
POST   /certificates       {name, certificatePem, privateKeyPem} · DELETE /certificates/{id}
GET    /user-lists         → {id,name,userCount,usedByMounts[]}[]          (htpasswd)
POST   /user-lists         {name} · DELETE /user-lists/{id}
GET    /user-lists/{id}/users → {username}[]
POST   /user-lists/{id}/users {username,password} · DELETE /user-lists/{id}/users/{username}
```

## 8. Statistiky (S)
Oddělení dat platí i tady: cizí stanice vrací 404. Volitelně `&mount=` pro jediný mount.
```
GET /stations/{id}/overview?from&to   → {live: LiveMount[], listenersNow, peak, peakAt, averageListeners, listeningHours, sessions, uniqueListeners, averageSessionSeconds, bytesOut, uptimePercent}
GET /stations/{id}/timeseries?from&to&step → {points:{time,avgListeners,maxListeners,bytesOut}[]}
GET /stations/{id}/listeners          → LiveListener[]
GET /stations/{id}/sessions?from&to&page → stránka {id,mountName,startedAt,endedAt,durationSeconds,ip,country,player,bytesOut,username}
GET /stations/{id}/breakdown?by=country|player|mount|codec|bitrate|instance|referer|hour|weekday|weekday-hour&from&to → {items:{key,sessions,listeningHours,share}[]}   weekday-hour: key "1-08" = pondělí 8 h
GET /stations/{id}/tracks?from&to&page → stránka {time,mountName,artist,title,listeners}
GET /stations/{id}/top-tracks?from&to  → {artist,title,plays,avgListeners}[]
GET /stations/{id}/outages?from&to     → {mountName,startedAt,endedAt,durationSeconds}[]
GET /stations/{id}/connection         → {mountName,host,port,tls,username,contentType,listenUrl,protocol}[]   údaje pro BUTT a další enkodéry, bez hesla
GET /stations/{id}/export?dataset=timeseries|sessions|tracks|breakdown&by=&from&to&lang=cs|en → text/csv (UTF-8 s BOM, středník)
```
Export se stahuje přes `fetch` s hlavičkou Authorization a `Blob`, ne přímým odkazem. Session = jedno ukončené připojení (z access logu); unikátní posluchač = kombinace IP a přehrávače.

## 9. Stanice, zdroje, směrování, kódování [E1]
Čtení (S), změny admin, přepínání zdrojů admin a operator. Změny se nasazují automaticky do 10 s; `StationDetail.deployment` ukazuje stav.
```
GET|POST /stations · GET|PUT|DELETE /stations/{id}
POST /stations/{id}/clone {name, slug} · POST /stations/{id}/redeploy
GET  /stations/export?ids= → JSON (bez hesel) · POST /stations/import?dryRun=1 → {create[], update[], errors[]}
GET  /stations/{id}/sources · POST · PUT|DELETE …/{sourceId}
POST /sources/test {url} nebo {sourceId} → {jobId}; GET /jobs/{id} → {status, result: StreamAnalysis|null, error}
GET  /stations/{id}/sources/{sourceId}/history → {connectedAt, disconnectedAt, ip, userAgent, reason}[]
POST /stations/{id}/sources/{sourceId}/regenerate-password → {password}      zobrazí se jen jednou
GET  /stations/{id}/outputs · POST · PUT|DELETE …/{outputId}
GET|PUT /stations/{id}/routing → RoutingMatrix
POST /stations/{id}/switch {outputId|null, sourceId|null, untilAt?: string}   sourceId null = zpět na automatiku
GET|PUT /stations/{id}/processing → Processing
GET|POST /encoder-profiles · PUT|DELETE /encoder-profiles/{id}
GET|POST /stations/{id}/media (multipart) · DELETE …/{fileId}                 nouzová hudba, znělky
POST /stations/{id}/metadata {artist?, title, artworkUrl?} (klíč stanice nebo admin) · GET /stations/{id}/now-playing (S)
POST /inspector {url} → {jobId}                                               Stream Inspector, výsledek přes /jobs/{id}
```
```ts
type Station = { id: string; name: string; slug: string; customerId: string|null; nodeId: string; instanceIds: string[]; timezone: string; contactEmail: string|null; website: string|null;
  genre: string|null; description: string|null; logoUrl: string|null; color: string|null; active: boolean; maxListeners: number|null; maxBandwidthBps: number|null;
  expiresAt: string|null /* dočasný stream */; externalIds: { dab?: string; radiohub?: string; regioplay?: string }; domains: string[];
  live: { status: 'online'|'backup'|'silent'|'offline'|'disabled'; activeSourceId: string|null; listeners: number; title: string|null; artist: string|null } }
type StationDetail = Station & { deployment: { status: 'deployed'|'pending'|'failed'; at: string|null; error: string|null } }
type Source = { id: string; name: string; kind: 'push'|'pull'|'playlist'|'station'; priority: number /* výchozí pořadí, 1 = nejvyšší */; enabled: boolean;
  url: string|null /* pull */; mountName: string|null; username: string|null; password: Secret /* push */; allowLegacyShoutcast: boolean;
  playlist: { mode: 'random'|'sequential'; fileIds: string[] }|null; stationSourceId: string|null;
  connectTimeout: number; silenceThresholdDb: number|null; silenceSeconds: number|null; recoverySeconds: number;
  status: { state: 'connected'|'connecting'|'silent'|'offline'; since: string|null; codec: string|null; bitrateKbps: number|null; sampleRate: number|null; channels: number|null; ip: string|null; userAgent: string|null; lastError: string|null } }
type Output = { id: string; name: string; type: 'icecast'|'remote'|'hls'|'dab'|'archive' /* v E1 icecast a remote */;
  remote: { host: string; port: number; tls: boolean; protocol: 'icecast'|'shoutcast'; mountName: string|null; username: string|null; password: Secret; publicUrl: string|null }|null; instanceId: string|null; mountName: string|null; profileId: string|null /* null = průchod bez překódování */;
  enabled: boolean; public: boolean; maxListeners: number|null; delaySeconds: number; gainDb: number; listenUrl: string|null;
  status: { state: 'running'|'failed'|'stopped'; activeSourceId: string|null; cpuPercent: number|null; restarts: number } }
type RoutingMatrix = { sources: {id,name}[]; outputs: {id,name,type}[]; routes: { sourceId: string; outputId: string; priority: number }[];
  overrides: { outputId: string|null; sourceId: string; untilAt: string|null; byUsername: string }[]; crossfadeSeconds: number; maxSwitchesPer10Min: number }
type EncoderProfile = { id: string; name: string; codec: 'mp3'|'aac'|'he-aac'|'he-aac-v2'|'opus'|'vorbis'|'flac'; bitrateKbps: number|null; vbr: boolean; sampleRate: number; channels: 1|2; builtIn: boolean; usedBy: number }
type Processing = { enabled: boolean; inputGainDb: number; outputGainDb: number; normalize: { enabled: boolean; targetLufs: number }; limiter: { enabled: boolean; thresholdDb: number };
  compressor: { enabled: boolean; thresholdDb: number; ratio: number; attackMs: number; releaseMs: number }; highpassHz: number|null; lowpassHz: number|null;
  equalizer: { frequency: number; gainDb: number; q: number }[]; stereoWidth: number; preset: string|null }
type StreamAnalysis = { ok: boolean; finalUrl: string; redirects: string[]; https: boolean; httpStatus: number|null; server: string|null; codec: string|null; bitrateKbps: number|null; measuredBitrateKbps: number|null;
  sampleRate: number|null; channels: number|null; dnsMs: number|null; connectMs: number|null; firstAudioMs: number|null; lufs: number|null; peakDb: number|null; silent: boolean; icy: Record<string,string>; title: string|null;
  compatibility: { platform: string; ok: boolean; note: string|null }[]; problems: { code: string; severity: 'info'|'warning'|'critical' }[] }
```
```
POST /stations/{id}/sources/{sourceId}/release → 204    znovu povolí zdroj odstavený po častých výpadcích
```
Odstavený zdroj má `status.lastError = 'too_many_outages'`. `Station` má navíc `fallbackTitle` (text, když chybí název skladby). `GET /stations` vrací `live` u všech stanic.
**Úprava zpracování nebo výstupů krátce odpojí posluchače** (přehrávače se připojí znovu). UI to má říct před uložením. Přepnutí zdroje nikoho neodpojí.

**Doplněno v etapách 2 a 3:** `Source.kind` má navíc `autodj`; zdroj má `demux` (rozdělit vícekanálový vstup), `matchLufs` (−30 až −8 nebo `null`, dorovnání hlasitosti proti ostatním zdrojům), `autodj {crossfadeSeconds, artistMinutes, titleMinutes}|null` a `dj` (vstup pro moderátory).
`Output.hls = {segmentSeconds 1–10, windowMinutes 0,5–240, bitratesKbps[] 1–6 hodnot}|null`.
`Processing` má `removeDc`, `balanceDb` (−12 až 12), `agc {enabled,targetLufs,maxGainDb,speed: slow|medium|fast}`, `multiband {enabled,bands[{frequency,thresholdDb,ratio,attackMs,releaseMs,gainDb}] nejvýš 6}`, `stereoTool {enabled,preset}|null` (potřebuje vlastní licenci a program).

Nouzová hudba běží i bez API. Zdroj `kind: 'station'` přebírá výstup jiné stanice. `status: 'backup'` = hraje jiný než nejvyšší dostupný zdroj.

## 9b. Uživatelé, zákazníci, provoz (admin)
```
GET|POST /users · PUT|DELETE /users/{id} · POST /users/{id}/reset-password → {temporaryPassword}   (jen jednou)
  User = {id,username,email,role,customerId,stationIds[],extraPermissions[],active,totpEnabled,mustChangePassword,lastLoginAt}
GET|POST /customers · GET|PUT|DELETE /customers/{id}   Customer = {id,name,companyId,vatId,email,phone,address,note,active,stationCount}
GET|POST /api-keys · DELETE /api-keys/{id} · POST /api-keys/{id}/rotate → {key}   (jen jednou)
  ApiKey = {id,name,prefix,permissions[],stationIds[],expiresAt,lastUsedAt}
GET|POST /domains · DELETE /domains/{id} · POST /domains/{id}/verify   Domain = {id,host,stationId,dnsOk,certificateStatus:'pending'|'active'|'failed',notAfter}
GET  /instances/{id}/logs/{error|access|playlist}?lines=200&search=&level= → {lines:{time,level,text}[]}
POST /instances/{id}/logs/mark → 204 · GET /instances/{id}/logs/{typ}/download → text/plain
GET  /audit?page&user&action → stránka {id,time,username,action,target,detail,ip}
GET|PUT /settings → {statsRetentionDays, sessionRetentionDays, anonymizeIpAfterDays, sampleIntervalSeconds, timezone, requireTotpRoles[], adminAllowedIps[]}
GET  /openapi.json
GET|POST /backups · GET /backups/{id}/download · POST /backups/{id}/restore {confirm:true} → {jobId} · DELETE /backups/{id}   Backup = {id,createdAt,sizeBytes,kind:'manual'|'scheduled',encrypted}
POST /backups/upload  multipart: file (stažená záloha) → Backup   400 `unreadable`, když je poškozená nebo z jiného ORCA_MASTER_KEY. Po obnově je uživatel odhlášen.
GET|PUT /backups/schedule → {enabled,time,keep}
```

## 10. Dokumentace (oba)
```
GET /docs?lang=cs|en            → {sections:{slug,title,summary,category,order}[]}
GET /docs/{slug}?lang=cs|en     → {slug,title,updatedAt,markdown}
GET /docs/hints?lang=cs|en      → Record<sectionKey,{title,what,how,steps:string[],docSlug}>
GET /docs/search?q=&lang=       → {slug,title,excerpt}[]
```
`hints` jsou texty rozbalovacích poznámek. Uživatel stanice dostane jen sekce pro stanice. Klíče: `dashboard, live, listeners, mounts, mount-basic, mount-stream, mount-fallback, mount-recording, mount-advanced, mount-access, relays, master, limits, listen-sockets, tls, authentication, roles, user-lists, directories, http-headers, aliases, ip-access, logging, logs, events, config-apply, config-history, files, stations, users, station-overview, station-listeners, station-tracks, station-export, audit, settings, security, station-connection, account, general, nodes, instances, station-setup, sources, routing, encoders, processing, media, metadata, inspector, customers, api-keys, domains, dashboard-station, monitoring, incidents, archive, audience, reports, automation, billing, ads, intelligence, autodj, players, dab, failover, digital-twin, observatory, quality, economics`. Texty jsou hotové v obou jazycích; prázdné `steps` = sekce se teprve připravuje.

## 11. Co v rozhraní nebude
- Úprava `basedir`, `logdir`, `webroot`, `adminroot`, `pidfile`, `chroot`, `changeowner`: jen čtení (viz 6).
- Vlastní moduly (`module`/`handler` u resource): Icecast je nemá pro běžné použití.
- Zastaralé volby (`burst-on-connect`, `no-yp`, `ssl-*`, starý zápis `authentication type=`): při importu XML se převedou na nové.

## 12. Co se změnilo proti návrhu 1.0
- `/server/*` → `/dashboard`, `/nodes`, `/instances/{id}`; `/live/mounts` → `/instances/{id}/mounts`; `/config` → `/instances/{id}/config`; `/logs` → `/instances/{id}/logs`.
- `Me.stationId` → `Me.stations[]`, přibylo `permissions` a dvoufázové ověření.
- Doplněno: `connection`, `weekday-hour`, historie po stanicích, chybějící volby `AuthRole`, `clusterPassword`, nové klíče nápověd.
- `/files`, `/certificates`, `/user-lists` zůstávají společné pro celý systém.

## 13. Veřejné rozhraní [E1] (bez přihlášení)
```
GET /public/stations/{slug}            → {name, description, logoUrl, color, nowPlaying:{artist,title,artworkUrl,startedAt}|null, streams:{url,codec,bitrateKbps,label}[]}
GET /public/stations/{slug}/events     SSE: event now-playing
GET /public/stations/{slug}.m3u · .pls
GET /player/{slug}                     hotová stránka přehrávače (lze vložit přes iframe)
```

## 14. Dohled a incidenty [E2, hotovo]
Časy jsou ISO 8601. `unit` u hodnot: `dB`, `LUFS`, `%`, `kb/s`, `correlation`, `days`, `per 10 min`, nebo `null`.
```
GET /monitoring/overview (S) → {online,warning,down, stations:{stationId,name,nodeId,nodeName,state,since,problems:{type,severity,since,incidentId}[],muted,lufs,listeners,…}[]}
  state: ok|warning|backup|silence|low-level|high-level|clipping|channel-missing|offline   (offline a silence = down)
GET /monitoring/streams (S) → {outputId,stationId,stationName,name,url,codec,bitrateKbps,probes:{nodeId,location,ok,step,httpStatus,error,checkedAt,failingSince,certificateNotAfter,…časy v ms}[]}[]
  step = první krok, který selhal: dns|connect|tls|http|audio
GET /stations/{id}/monitoring (S) → {measured, checks:{type,ok,value,unit,threshold,since}[], audio:{lufsM,lufsS,lufsI,lra,truePeakDb,rmsL,rmsR,peakL,peakR,correlation,clippedPercent,humDb}|null,
  stream:{mountName,codec,sampleRate,channels,bitrateKbps,httpStatus,connectMs,firstByteMs,firstAudioMs,reconnects,decodeErrors,since,error}|null, probes[], recorders:{point,running,lastSegmentAt}[]}
GET /stations/{id}/levels?from&to (S) → {step:'second'|'minute'|'hour', points:{time,lufs,peakDb}[]}     do 2 h po sekundách, do 48 h po minutách
GET /stations/{id}/spectrum (S) → {frequencies[48], levelsDb[48]} · GET /stations/{id}/spectrogram?from&to → image/png
GET /stations/{id}/quality?from&to (S) → {score|null, parts:{availability,audio,source,metadata,archive}:{score|null,weight,measurements{}}}
GET /stations/{id}/availability?from&to&countMaintenance=0|1 (S) → {slaTargetPercent, percent|null, outages, mttrSeconds, mtbfSeconds, days:{date,percent}[]}
GET|PUT /monitoring/rules (admin) → {rules:Rule[], slaTargetPercent, probeSeconds, heartbeatUrl, heartbeat:{sentAt,error}}
GET|PUT /stations/{id}/monitoring-rules → {rules:Rule[], slaTargetPercent|null, generalSlaTargetPercent}
  Rule = {type,enabled,threshold|null,seconds,severity,unit,min,max,inherited,default:{enabled,threshold,seconds,severity}}   při PUT stačí type,enabled,threshold,seconds,severity
  type: node-offline|offline|stream-down|silence|unreachable|service-failed|source-held|backup|channel-missing|clipping|low-level|high-level|antiphase|repeating|format|bitrate|reconnects|recording|disk|certificate|deployment|mono|hum
POST /stations/{id}/monitoring-rules/test {type:'silence'|'low-level'|'high-level',threshold,seconds,hours} → {count, hits:{from,to}[], measuredHours}
POST /stations/{id}/listen {outputId?|sourceId?} → {url, expiresAt}     adresa pro <audio>, relativní k serveru, nepočítá se do poslechu
GET /incidents?state=open|acknowledged|resolved|active&severity&stationId&from&to&lang&page (S) → stránka Incident
GET /incidents/{id}?lang → Incident + {timeline:{time,kind,detail,text,username}[], recordings:{id,sizeBytes,createdAt,url,expiresAt}[], similar:{last30Days,lastAt}}
POST /incidents/{id}/{acknowledge|resolve|note} {text?} → detail
GET|POST /notification-channels · PUT|DELETE …/{id} · POST …/{id}/test → {ok,error}
  {name,type,language,enabled,config} + {lastSentAt,lastError}. Tajné hodnoty se vracejí jako ********, stejná hodnota při PUT = beze změny.
  config: email {to[]} · webhook {url,secret} · telegram {botToken,chatId} · slack {url} · teams {url} · zabbix {host,port,hostName,itemKey}
          sms {to[],provider:'gosms'{clientId,clientSecret,channel}|'smsbrana'{login,password}|'twilio'{accountSid,authToken,from}|'http'{url,method,contentType,body,authorization}}
          push {provider:'browser'{userIds[]}|'ntfy'{server,topic,token}|'pushover'{token,user,emergency}}
GET|POST /notification-rules · PUT|DELETE …/{id}   {name,stationId|null,enabled,minSeverity,steps:{afterMinutes,channelIds[]}[],quietHours:{from,to}|null,repeatMinutes|null,notifyResolved}
GET /notifications?page → historie odeslání {id,incidentId,incidentNumber,channelId,channel,channelType,event,status,attempts,…}
GET|PUT|DELETE /system/smtp · POST /system/smtp/test {to,settings?} → {ok,error}      settings {host,port,security:'tls'|'starttls'|'none',username,password,from}
GET /push/key → veřejný klíč · GET|POST /push/subscriptions {endpoint,keys:{p256dh,auth},device} · DELETE …/{id} · POST …/test
GET|POST /maintenance-windows · PUT|DELETE …/{id}  {scope:'all'|'node'|'station',targetId,from,to,reason} + {createdBy,active}
GET|POST /encoders (S čte) · PUT|DELETE …/{id}  {stationId,sourceId,name,location,model,software,version,note} + {online,state,ip,detectedSoftware,lastSeenAt,agent}
```
SSE `/stream?ticket=…&levels=*|id,id`: událost `levels` (asi 2× za sekundu a stanici, jen pro vyžádané stanice), `incident` při každé změně.

## 15. Archiv [E2, hotovo]
```
GET|PUT /stations/{id}/recording → {enabled,points:('input'|'output')[],mode:'copy'|'encode',profileId,segmentMinutes:1|5|10|15|30|60,retentionDays,storage:'local'|'remote'|'both'} + {recorders[],usage:{bytes,localBytes,remoteBytes,oldest,newest,bytesPerDay,expectedBytes}}
  PUT ?dryRun=1 → {wouldDelete:{files,bytes}}     ukázat před zkrácením doby uchování
GET|PUT /archive/storage (admin) {type:'none'|'nas'|'s3',endpoint,region,bucket,prefix,accessKey,secretKey,lockDays} + {nodes:{nodeId,name,localTotalBytes,localFreeBytes,remoteTotalBytes,remoteFreeBytes,waitingFiles,error}[]}
POST /archive/storage/test → {results:{nodeId,name,ok,error,freeBytes}[]}
GET /stations/{id}/archive/timeline?from&to&point (S) → {segments:{from,to,ok}[],gaps[],recordedUntil,tracks[],incidents[],protected[],programmes[]}      nejvýš 8 dní
GET /stations/{id}/archive/play?from&to&point (S) → {url,expiresAt,from,to}      nejvýš 1 h
GET /stations/{id}/archive/completeness?from&to → {percent,missingSeconds,days[],gaps[],damaged[],files,verifiedFiles} · POST …/archive/verify {from,to} → {files}
GET|POST /stations/{id}/archive/exports {from,to,point,format,name} · DELETE …/{id} · GET|POST …/shares {from,to,expiresAt,password?} · DELETE …/{id} · GET|POST …/protect {from,to,reason} · DELETE …/{id} · GET …/access (záznam přístupů)
```
Zvuk a stránky ke sdílení mají podepsané relativní adresy `/api/v1/clips/…` a `/share/…`.

## 15b. Verze a aktualizace [E2, hotovo]
```
GET /system/version (kdokoli přihlášený) → {server,api,minUi,builtAt}
GET /system/update (admin) → {current,latest,available,checkedAt,notes:{cs,en},state:'idle'|'running'|'done'|'failed'|'rolled_back',startedAt,finishedAt,error,affectsBroadcast,command}
```
Aktualizace se spouští příkazem na serveru, UI ho jen ukazuje. Během ní API chvíli neodpovídá, zkoušet znovu po 5 s se stejným tokenem.

## 15c. Program, metadata, AutoDJ, podcasty [E3, hotovo]
Přesná schémata požadavků jsou i v `GET /api/v1/openapi.json`. Klíče ve `/system/features`: `autodj`, `schedule`, `djs`, `library`, `integrations`, `access`, `podcasts`, `public-pages`.

### Knihovna (čtení `media:read`, změny `media:write`)
```
GET  /stations/{id}/library?page&pageSize&search&category&folder&playlistId&missing=artist|isrc|composer|category&sort=artist|title|created|seconds → stránka [Skladba]
GET  /stations/{id}/library/folders → {folders,categories,genres: [{name,count}]}
POST /stations/{id}/library?folder=&category=   multipart file → 201 Skladba · 413 quota_exceeded
PUT|DELETE /stations/{id}/library/{fileId}
POST /stations/{id}/library/bulk {ids[≤5000],set?:Skladba částečně,delete?:bool,addToPlaylistId?}
GET  /stations/{id}/library/export.csv?lang · POST /stations/{id}/library/import {rows:[{id?|name?,…pole}]}   hromadné doplnění autorů a ISRC z tabulky
GET  /stations/{id}/library/{fileId}/waveform → {seconds,lufs,points[]}, 409 not_ready · /audio → {url,expiresAt} pro <audio>
GET|PUT /stations/{id}/storage {usedBytes,quotaBytes}
```
Skladba: `{id,name,sizeBytes,createdAt,artist,title,album,genre,year,isrc,composer,publisher,seconds,category,folder,cueIn,cueOut,gainDb,weight,lufs,hasArtwork,onDemand,custom{}}`. `lufs` je `null`, dokud server skladbu nezměří (desítky sekund).

### Playlisty a AutoDJ
```
GET|POST /stations/{id}/playlists · PUT|DELETE /stations/{id}/playlists/{playlistId}
POST /stations/{id}/playlists/import?dryRun=0|1 {name,text}   M3U nebo PLS → {found,missing[],playlist}
GET  /stations/{id}/queue → {running,now:Položka|null,next:[Položka]}
POST /stations/{id}/queue {fileId,position:0} · PUT|DELETE /stations/{id}/queue/{itemId} {position} · POST /stations/{id}/skip   (routing:switch)
GET  /stations/{id}/queue/preview?count≤200&from → {items:[Položka]}   nic nemění
POST /announcements {stationIds[],fileId,repeat 1–10} → {results:[{stationId,ok,error}]} · POST /announcements/stop {stationIds[]}
```
Playlist: `{id,name,enabled,kind:'rotation'|'songs'|'minutes'|'hourly'|'plan',order:'shuffle'|'random'|'sequential',weight,everySongs,everyMinutes,atMinute,interrupt,music,days[1–7],fromTime,toTime,fileIds[],categories[],folders[],trackCount,seconds}`. Znělky mají `music:false`: nejsou v historii ani v názvu ve streamu.
Položka: `{id,trackId,playlistId,artist,title,seconds,playAt(ms),music,by,plan}`.
Zdroj stanice `kind:'autodj'` má `autodj:{crossfadeSeconds,artistMinutes,titleMinutes}`; na stanici je nejvýš jeden. Fronta potřebuje běžící server, jinak `503 node_offline`.

### Program a moderátoři
```
GET|POST /stations/{id}/programmes · PUT|DELETE /stations/{id}/programmes/{programmeId}
PUT /stations/{id}/programmes/{programmeId}/days/{YYYY-MM-DD} {cancelled?|startTime?,durationMinutes?,title?,host?,refId?} · DELETE = zpět podle pravidelného programu
GET  /stations/{id}/schedule?from&to(≤62 dní) → {timezone,items:[{programmeId,date,from,to,title,host,description,kind,refId,podcastId}],collisions[],current}
POST /stations/{id}/schedule/propose → {programmes:[Pořad bez id],basedOn:{listenersKnown}}   nic neuloží, UI je po potvrzení založí jednotlivě
GET|POST /stations/{id}/djs · PUT|DELETE /stations/{id}/djs/{djId}   heslo jen v odpovědi na založení
GET  /stations/{id}/dj-sessions → stránka [{id,djId,name,from,to,recorded}]
GET|POST /stations/{id}/sftp-users {username,password?,publicKey?,enabled} · DELETE …/{userId}   heslo jen v odpovědi na založení; reachable=false: port je zvenku zavřený
```
Pořad: `{id,title,host,description,kind:'info'|'playlist'|'source'|'live',refId,days[],date,startTime,durationMinutes,validFrom,validTo,outputIds[],podcastId,recordInput,color}`; `days` nebo `date`, ne obojí. `refId` je playlist, zdroj nebo moderátor podle `kind`.
Moderátor: `{id,name,username,mountName,enabled,windows:[{days,from,to}],onlySchedule,record,live}`.
Přidání nebo smazání moderátora a zdroje AutoDJ krátce odpojí posluchače, vše ostatní ne.

### Metadata a napojení
```
GET|PUT /stations/{id}/metadata/settings {inputs[],rules[],normalise:{swap,brackets,caps},delaySeconds,artworkLookup,dlsTemplate,dlsIdle}
POST /stations/{id}/metadata/test {input?|sample?,rules,normalise} → {ok,error,raw,values,result}   result=null: skladba se skryje
POST /stations/{id}/metadata/push-key → {token,url}   jen jednou · POST /metadata/push?token= {artist,title,album,artworkUrl,isrc}   bez přihlášení
GET  /stations/{id}/metadata/dls → {text,tags,url,slideUrl}
GET  /integrations/types → {triggers[],defaultTemplates,placeholders[],types:[{type,fields:[{name,required,secret}],usesTemplate,…}]}   formulář skládej z toho
GET|POST /integrations?stationId · PUT|DELETE /integrations/{id} · POST /integrations/{id}/test → {ok,error,httpStatus,text}
GET  /integrations/{id}/deliveries → stránka · POST /integrations/{id}/deliveries/{deliveryId}/retry
```
Vstup: `{id,type:'icy'|'push'|'http-json'|'http-xml'|'http-text',enabled,url,headers,map:{artist,title,album,artworkUrl,isrc},intervalSeconds,staleAfterMinutes,state:{lastTitleAt,checkedAt,error,value}}`, pořadí = priorita. Pravidlo: `{field:'artist'|'title'|'both',match,regex,action:'replace'|'hide',value}`.
Napojení: `{id,stationId|null=všechny,name,type,enabled,triggers[],template,minMinutes,config,lastDelivery}`; tajná pole se vracejí jako `********` a s touto hodnotou se dají uložit beze změny.
Spouštěče: song-changed, song-changed-live, programme-start, live-connect, live-disconnect, station-online, station-offline, listener-gained, listener-lost, listener-session, incident-opened, incident-resolved, request, episode-published.
RadioHub a RegioPLAY posílají obecný JSON, dokud nebude jejich přesný popis.

### Přístup posluchačů
```
GET|PUT /stations/{id}/access {countryMode:'off'|'allow'|'deny',countries[ISO2],allowNetworks[],denyNetworks[],tokenRequired,maxPerIp}  + jen čtení countryDatabase, notCovered['hls']
POST /stations/{id}/access/links {validHours} → {token,expiresAt,query} · POST /stations/{id}/access/revoke
GET|POST /system/geo   (admin; multipart soubor .mmdb)
```
Chyba `no_database`: nejdřív nahrát databázi zemí. Odmítnutý posluchač dostane od serveru 401.

### Podcasty a veřejné stránky
```
GET|POST /stations/{id}/podcasts {slug,title,description,author,email,language,category,explicit,artworkUrl,website,autoPublish,keepEpisodes,public,rightsConfirmed} + feedUrl,pageUrl,episodes · PUT|DELETE …/{podcastId}
GET|POST …/{podcastId}/episodes   POST {title,description,from,to,point:'input'|'output'} = střih z archivu
PUT|DELETE …/episodes/{episodeId} {title,description,chapters:[{start,title}],artworkUrl,status:'draft'|'published'} · GET …/audio
GET|PUT /stations/{id}/public-page {customCss,defaultArtworkUrl,installable,showSchedule,showHistory,podcasts,chromecast,bearers[],requests:{enabled,moderated,perHour,categories[]},onDemand:{enabled,rightsConfirmed,playlistIds[],allowDownload}} + urls{},embed · POST …/logo
GET /stations/{id}/requests?status=waiting|accepted|rejected|played · POST /stations/{id}/requests/{requestId} {accept}
GET|PUT /stations/{id}/custom-script {enabled,code} · POST …/check → {valid,error}   (jen admin)
```
Epizoda: `{id,podcastId,title,status:'preparing'|'draft'|'published'|'failed',description,seconds,recordedAt,publishedAt,chapters,artworkUrl,downloads,error,clipId}`. Bez `rightsConfirmed` skončí zveřejnění chybou `409 rights_not_confirmed`.
Bez přihlášení: `/player/{slug}[/schedule|/history|/requests|/on-demand|/podcasts]`, `/podcasts/{slug}[/feed.xml]`, `/public/stations/{slug}/{schedule,on-demand,requests,dls.txt,slide,spi/SI.xml,spi/YYYYMMDD_PI.xml}`.

## 16. Publikum, hudba a reporty [E3, hotovo]
Čtení `stats:read`; všude `?from&to` (ISO). Klíče: `audience`, `music`, `reports`.
```
GET /stations/{id}/audience/summary → {listeningHours,averageListeners,peak,peakAt,sessions,uniqueListeners,averageSessionSeconds,medianSessionSeconds,bytesOut,shortSessions,excludedBots,before:{totéž}}
GET /stations/{id}/audience/devices|os|apps|countries|regions|cities → {items:[{key,value(hodiny),sessions,listeners,share}],estimated,available}   available=false: chybí databáze zemí
GET …/retention → {sessions,points:[{minutes,share}]} · …/new-vs-returning → {listeners,returning,new,repeated,historyFrom,reliable}
GET …/heatmap → {items:[{weekday 1–7,hour,value}]} · …/flow?step → {points:[{time,arrived,left}]} · …/programmes → {items[]} · …/forecast?days≤14 → {weeks,reliable,points:[{time,value,low,high}]}
GET …/export?format=pdf|xlsx|csv&lang
GET /audience → {items:[{stationId,name,…summary}]} · GET /audience/compare?stationIds=a,b&compareFrom&compareTo&step → {series:[{key,label,period:'main'|'compare',points:[{time,value,max}],summary}]}
GET /stations/{id}/music/tracks|artists → {items} · …/rotation → {plays,titles,artists,playsPerTitle,shortestRepeats[],hours[]}
GET …/music/impact → {items:[{artist,title,plays,listenerChange,expectedChange,difference,averageListeners,samples,reliable}]}
GET …/music/report/check?type=osa|intergram → {songs,plays,complete,incomplete:[{artist,title,plays,missing[]}]}
GET …/music/report?type&format=xlsx|csv|pdf&detail=songs|plays&lang   soubor
GET|POST /reports · PUT|DELETE /reports/{id} · GET /reports/{id}/preview → {from,to,tables:[{block,title,head[],rows[][],chart?}]}
POST /reports/{id}/run {send:'none'|'me'|'all',from?,to?} · GET /reports/{id}/runs · GET /reports/{id}/runs/{runId}/download
```
Report: `{id,name,stationIds[] (prázdné = všechny, které smí vidět),enabled,blocks[],format,period:'yesterday'|'last7days'|'lastWeek'|'lastMonth'|'thisMonth',schedule:'daily'|'weekly'|'monthly'|null,at,recipients[],language,compare,lastRunAt}`. Bloky: summary, trend, heatmap, devices, apps, countries, programmes, tracks, artists, rotation, impact, incidents, availability, osa, intergram. Uživatel stanice smí posílat jen na svou adresu.
Podíly `share` a změny v `impact` jsou 0–1. Závazný formulář OSA a INTERGRAM server nezná, soubor má běžné údaje.

## 17. Etapa 4: servery, obchod, reklama, automatizace, přihlášení, provoz [E4, hotovo]
Přesné tvary těl jsou v `api/src/routes/{network,business,ads,automation,security,operations}.ts`. (S) = vidí i zákazník nebo stanice, jen svoje.

### Servery a převzetí
| Cesta | Tvar |
|---|---|
| `GET\|PUT /stations/:id/network` | zápis `{edgeInstanceIds[], standbyNodeId, autoFailover, afterSeconds (20–3600)}`; čtení navíc `nodeId, edges[{instanceId,untilAt,nodeId,name}], outputs[{outputId,name,mountName,servers[{nodeId,instanceId,name,role,state,listeners,load,distanceKm,preferred}]}], listenPath, notCovered[]` |
| `POST /stations/:id/move` | `{nodeId, keepMinutes, confirm:true}`; **krátce přeruší poslech** |
| `GET\|PUT /nodes/:id/distribution` | `{countries[], latitude, longitude, maxListeners, monthlyCost, trafficCostPerTb}` |
| `POST\|DELETE /nodes/:id/drain` | `{minutes}` → stav uzlu, `drain`, `stationsWithoutOtherServer[]`; DELETE ukončí údržbu |
| `POST /nodes/:id/trace` | `{host}` → `[{hop,host,lossPercent,averageMs,worstMs}]`, trvá až 40 s |
| `GET /balancer` | `{nodes[], stations[]}` |
| `/listen/:slug[/mount]` (mimo `/api`) | přesměruje na nejlepší server, adresa pro posluchače |

`state`: ok, maintenance, full, failing, offline. Stanice po převzetí zůstává na záložním serveru, zpět se vrací ručně. `POST /stations` bez `nodeId` vybere server s nejvíc místem. `POST /nodes` vrací `enrollCommand` jako celý příkaz ke zkopírování.

### Tarify, faktury, náklady
Metriky: `stations, mounts, listenersPeak, listeningHours, trafficGb, storageGb, archiveDays, transcriptMinutes`.

| Cesta | Tvar |
|---|---|
| `GET\|POST /plans`, `PUT\|DELETE /plans/:id` | `{name, active, description, currency, basePrice, vatRate, items[{metric,price,included}], limits{metric:n}, includes[], autoIssue, selfService, slaPercent}` |
| `POST /plans/calculate` (S) | `{planId, usage{metric:n}, basePrice?, prices?, discountPercent?}` → `{lines[], net, vat, total, currency}` |
| `GET\|PUT\|DELETE /customers/:id/subscription` (S čte) | `{planId, startsOn, endsOn, basePrice, prices, limits, discountPercent}` |
| `GET /customers/:id/usage?month=` (S) | `{month, from, to, items[{metric,used,limit,unit,percent}]}` |
| `GET /customers/:id/children` (S) | podřízení zákazníci partnera; zákazník má nově `parentId` |
| `GET /customers/ares/:ico` | údaje firmy z ARES |
| `GET /invoices` (S), `POST /invoices` | filtr `customerId, status, month`; zápis `{month, customerId?}` → `{items[], skipped[]}` |
| `PUT\|DELETE /invoices/:id`, `POST …/issue {send}`, `POST …/paid {paidOn\|null}` | upravit jde jen koncept; DELETE koncept smaže, vystavenou stornuje |
| `GET /invoices/:id/pdf`, `/isdoc`, `/invoices/export.csv` | soubory |
| `GET\|PUT /billing/supplier`, `/billing/accounting`, `POST /billing/accounting/send` | dodavatel, účetní program |
| `GET /costs?month=`, `PUT /costs/settings` | náklady, výnosy, marže stanic, zákazníků a serverů, doporučení |

Stavy faktury: draft, issued, overdue, paid, cancelled.

### Značka a požadavky
`GET|PUT /customers/:id/brand {productName,color,domain,supportEmail}`, `POST …/brand/logo` (multipart), `GET /brand` (přihlášený), `GET /public/brand?host=` (přihlašovací stránka).
`GET|POST /tickets` (S) `{kind: question|fault|change|order, subject, text, priority, stationId, incidentId, order{planId}}`, `GET|PUT /tickets/:id {status,priority}`, `POST …/messages {text,internal}`, `POST …/files` (multipart), `GET …/files/:fileId`, `POST …/decide {approve,text}` (objednávka). Stav: open, waiting, solved, closed.

### Reklama
`GET|POST /spots` (multipart, `?advertiser=`), `PUT|DELETE /spots/:id {status: waiting|approved|rejected, advertiser, gainDb}`, `GET /spots/:id/audio`.
`GET|POST /campaigns`, `GET|PUT|DELETE /campaigns/:id`: `{name, advertiser, type: preroll|broadcast, stationIds[] (prázdné = všechny), from, to, weekdays[], hours{from,to}|null, spotIds[], vastUrl, targetImpressions, maxPerListenerPerDay, countries[], platforms[], priority 1–10, price{model: cpm|fixed, amount}, partners[{name,percent}], everyMinutes, clickUrl}`; `POST /campaigns/:id/start|pause`, `POST /campaigns/estimate` (stejné tělo), `GET …/report`, `GET …/proof` (stránkované), `GET …/export?format=pdf|xlsx|csv`, `POST /campaigns/vast-test {url}`, `GET /ads/revenue`.
Kampaň `broadcast` funguje na stanicích s AutoDJ. Mid-roll pro jednotlivé posluchače není.

### Automatizace, schvalování, AI
`GET /automations/options` → `{events[], conditions[{field,ops}], problems[], severities[], actions[{type,permission,affectsBroadcast,fields}]}`; UI z toho skládá formulář.
`GET|POST /automations`, `PUT|DELETE /automations/:id`: `{name, enabled, event, threshold, at, conditions[{field,op,value[]}], forSeconds, actions[{type,…}] (hodnota "{event}" = stanice/server/incident z události), limit{count,perMinutes}, mode: suggest|run}`; `POST /automations/dry-run {rule,days}`, `GET /automations/:id/runs`.
`GET /approvals?status=`, `POST /approvals/:id/approve|reject`: `{action, affectsBroadcast, reason, requestedBy, status: waiting|done|failed|rejected|expired, expiresAt, needed, approvedBy[]}`.
`POST /emergency-announcements {stationIds?, fileId (ze společných souborů), repeat, reason}`: čeká na druhého člověka.
`GET|PUT /mcp/settings {enabled, actions[{type,stationIds|null,confirm}]}`, `GET /mcp/tools`, `GET /mcp/history`. Agent se připojuje na `/mcp` s API klíčem.

### Přihlášení a bezpečnost
| Cesta | Tvar |
|---|---|
| `GET /auth/methods` (bez přihlášení) | `{password, passkey, oidc:{name}\|null}` |
| `POST /auth/passkey/options`, `POST /auth/passkey/login {challengeId,response}` (bez přihlášení) | `options` patří do `PublicKeyCredential.parseRequestOptionsFromJSON`, `response` je `credential.toJSON()`; odpověď jako běžné přihlášení |
| `GET /auth/passkeys`, `POST …/options`, `POST /auth/passkeys {challengeId,name,response}`, `DELETE …/:id` | správa vlastních klíčů, `parseCreationOptionsFromJSON` |
| `GET /auth/oidc/start?returnTo=` (navigace prohlížeče) | vrátí se na `returnTo#code=…` nebo `#error=…`; `POST /auth/oidc/exchange {code}` → běžné přihlášení. Chyby: denied, unknown_user, token, nonce, failed |
| `GET\|PUT /system/oidc` | `{enabled,name,issuer,clientId,clientSecret?,scopes,createUsers,defaultRole}`, čtení navíc `clientSecretSet, redirectUri` |
| `GET /auth/sessions[?all=1]`, `DELETE /auth/sessions/:id` | přihlášená zařízení |
| `POST /users/:id/impersonate` | nový token na hodinu; `/auth/me` má `impersonatedBy`, UI ukáže pruh s tlačítkem Ukončit (odhlášení) |
| `GET /security/check` | `{items[{id,severity: critical\|warning\|info\|ok,detail,link}]}` |
| `GET\|POST\|DELETE /security/shield` | `{minutes,maxPerIp}`, čtení `{active,until,maxPerIp,by}` |
| `POST /privacy/search {ip?,email?,username?}`, `POST /privacy/erase {who,confirm:true}`, `GET /privacy/overview` | osobní údaje |

Kódy kontroly: admin_two_factor, two_factor_required, https, single_admin, admin_addresses, unused_accounts, keys_without_end, keys_unused, icecast_password, failed_logins, backup, backup_copy, backup_tested, mail, certificates, servers_online.

### Provoz
| Cesta | Tvar |
|---|---|
| `GET\|PUT /system/status-page` | `{enabled,title,description,stationIds[],showMaintenance,days}`; veřejně `/status` a `GET /public/status` |
| `PUT /incidents/:id/public-text {text:{cs,en}\|null}` | text na stránku stavu |
| `GET\|PUT /incidents/:id/postmortem` | `{text, draft}` (Markdown) |
| `POST /incidents/:id/split {problemId}` | `problems[]` mají nově `id` |
| `GET /stations/:id/quality/history`, `GET /quality/ranking`, `GET\|PUT /quality/weights` | váhy `{availability,audio,source,metadata,archive}` |
| `GET /sla?from&to&format=json\|csv` | `{items[{stationId,name,score,targetPercent,percent,met,downSeconds,outages,mttrSeconds,mtbfSeconds}]}` |
| `GET /stations/:id/experience` | `{total,days[],byCodec[],byCountry[]}`, každý `{plays,failedStarts,startMedianMs,start95Ms,stallsPerHour,bufferingPercent}`; jen náš přehrávač |
| `GET /capacity` | `{nodes[{cpuPercent95,memoryPercent,netOutPeakBps,diskPercent,diskGrowthPercentPerDay,diskFullAt,bandwidthFullAt,roomForStations,…}], recommendedNodeId}`; předpověď je `null`, dokud se neměří dva dny |
| `GET /system/host` | `{available,stale,disks[{name,model,healthy,celsius,wearPercent}],containers[{name,state,health,restarts}]}`; teploty jsou i v `host.temperatures` uzlu |
| `GET /logs/search?search=&nodeId=&source=` | `{items[{node,source,id,time,text}], notReached[]}` |
| `GET\|PUT /backups/remote`, `POST /backups/remote/copy` | `{type: none\|s3\|folder, endpoint, region, bucket, prefix, accessKey, secretKey?, keep}`, čtení navíc `last` |
| `GET\|POST /backups/test` | zkouška obnovy `{at,ok,error,seconds,rows}` nebo `null` |
| `POST /bulk` | `{requests[{method,path,body}], stopOnError}` → `{items[{status,body}],failed,notRun}`, nejvýš 200, stejná práva jako jednotlivě |
| `POST /import/preview {url}` | `{kind: icecast\|azuracast, stations[], notCarriedOver[]}`; založení pak UI pošle přes `/stations` nebo `/bulk` |
| `GET /metrics` | Prometheus |

## 17b. Etapa 5: přepisy, zvuk na všech místech, simulace, cizí streamy, DAB+, studio [E5]
Klíče modulů: `intelligence, signal-dna, patterns, codec-test, digital-twin, observatory, dab, web-studio, studio-agents`. Nápovědy navíc: `ai-settings, transcripts → intelligence, watches, insights, knowledge, voices, warnings`. Adresy, které dřív vracely 501, už neexistují; používejte ty níže.

Společné kódy: `ai_not_configured` 409 (odkázat na Nastavení → Služby AI), `ai_limit` 429 (denní limit), `ai_failed` 502, `ai_declined` 502, `no_source` (model neuvedl zdroj, odpověď se nezobrazí), `no_transcript` 409, `node_offline` 502.

### Služby AI (admin)
| Volání | Poznámka |
|---|---|
| `GET/PUT /ai/settings` | `{speech:{enabled,url,model,language,minutesPerDay,hasKey}, text:{enabled,provider: anthropic\|openai,url,model,tokensPerDay,hasKey}, voice:{enabled,url,model,voice,charactersPerDay,hasKey}, acoustid:{enabled,hasKey}, usedToday:{speechMinutes,textTokens,voiceCharacters}}`. PUT posílá jen měněné části, místo `hasKey` pole `key` (vynechat = beze změny, `null` = smazat). |
| `POST /ai/test {service: text\|voice}` | `{ok, ms, answer}` |
| `GET /ai/usage?from&to` | po dnech `{date, service, model, input, output, calls}`; řeč v sekundách, text v tokenech, hlas ve znacích |

### Přepisy (čtení `archive:read`, změny `archive:write`)
| Volání | Poznámka |
|---|---|
| `GET/PUT /stations/{id}/intelligence` | `{transcribe:{enabled, point: output\|input, programmeIds: []\|null, summaries}, prints, dna:{enabled, everyMinutes ≥5, receivers[{id?, name, kind: fm\|dab\|web\|other, url, nodeId}]}, recording}`. PUT `stations:write`, bez `recording`. 409, když stanice nenahrává. |
| `GET /stations/{id}/transcript?from&to` | nejvýš 24 h; `{coverage[{from,to,status: waiting\|working\|done\|failed,error,language}], speech[{from,to}], parts[{id,from,to,text,speaker,editedBy}]}` |
| `GET …/transcript/export?from&to&format=txt\|srt\|vtt` | soubor |
| `POST …/transcript/request {from,to,point}` | 202 `{queued}`, přepíše starší nahrávku |
| `PUT /transcript-parts/{id} {text, speaker?}` | oprava |
| `GET /speech/search?q&stationId&from&to&exact=1&page` | položky jako `parts` + `stationId, stationName, time` (chvíle slova), `marks[[od,do]]` pro zvýraznění v `text` |
| `GET/POST /watches`, `PUT/DELETE /watches/{id}` | `{name, enabled, stationIds\|null, phrases[], channelIds[]}`, navíc `mentions` (30 dní), `lastAt` |
| `GET /mentions?watchId&stationId&from&to&page` | zmínky s časem |

### Návrhy AI
`insight = {id, stationId, incidentId, episodeId, kind: summary\|news\|episode\|diagnosis\|answer\|music, status: working\|proposed\|approved\|rejected\|failed, title, from, to, data, error, model, createdBy, createdAt, decidedBy, decidedAt}`. Vytvoření vrací 202 ve stavu `working`; dotazujte se po 2 s na `GET /insights/{id}`.

| Volání | `data` |
|---|---|
| `GET /insights?stationId&kind&status&page`, `DELETE /insights/{id}` | |
| `POST /stations/{id}/summaries {from,to,kind: summary\|news}` | `{summary, points[{text, at[]}], topics[], organisations[], places[], chapters[{at,title}], clips[{from,to,title,reason}]}`; `at` je čas v nahrávce |
| `POST /episodes/{id}/suggestions` | totéž pro podcast |
| `POST /insights/{id}/approve {title?, summary?, chapters?, clips?: [pořadí]}` | u epizody zapíše popis a kapitoly |
| `POST /insights/{id}/reject` | |
| `POST /archive/ask {question, stationId?}` | `{question, answer, sources[{ref: "T123"\|"S1", type: speech\|data, stationId, stationName, time, text}]}`; v `answer` jsou odkazy `[T123]`, udělejte z nich tlačítka na nahrávku |
| `POST /stations/{id}/music/suggestions {days 7–90}` (`media:write`) | `kind: music`; `{summary, changes[{artist,title,plays,action: more\|less\|rest,reason}]}`; 409 `too_little_data`. Schválení jen zaznamená rozhodnutí, playlisty se nemění. |
| `GET /incidents/{id}/help` | `{knowledge[], diagnosis: insight\|null}` |
| `POST /incidents/{id}/diagnosis` | `{explanation, cause, confidence: low\|medium\|high, basis[] (fakta), steps[]}` |
| `GET/POST /knowledge`, `PUT/DELETE /knowledge/{id}`, `POST /knowledge/from-incident {incidentId, ai}` | `{problem, cause, title, symptoms, solution, status: proposed\|approved}`; schválení: PUT s `approve: true` |
| `GET/POST /stations/{id}/voices {text}`, `GET …/{voiceId}/audio`, `POST …/{voiceId}/approve`, `DELETE` | umělý hlas; stav `working\|proposed\|approved\|failed` |

Všude, kde je text od AI, uveďte „Vytvořila AI“ a zdroje.

### Porovnání zvuku a známé zvuky
| Volání | Poznámka |
|---|---|
| `POST /stations/{id}/dna/run` | trvá asi 40 s; `{id, time, ok, points[{id, kind: input\|output\|public\|remote\|fm\|dab\|web\|other, name, ok, error, silent, matchPercent, delayMs, different}]}`. Zpoždění proti prvnímu výstupu, vstup mívá zápornou hodnotu. 409 `nothing_to_compare`. |
| `GET /stations/{id}/dna`, `…/dna/history?page` | poslední (nebo `null`), historie |
| `GET …/dna/level?targetId`, `POST …/dna/level {targetId?}` | `{measuredAt, targetId, targetName, outputs[{id,name,measuredDelayMs,delaySeconds,newDelaySeconds,possible}]}`; POST vrací navíc `changed`. **Krátce přeruší vysílání.** 409 `not_measured`. |
| `GET /patterns?stationId&kind`, `DELETE /patterns/{id}` | `{id, stationId, kind: jingle\|spot\|signature\|other, name, seconds, ready, error, hits, lastAt}` |
| `POST /patterns {stationId, name, kind, from, to, point}` | 4 až 180 s z nahrávky; 400 `too_steady` u ticha a tónu |
| `POST /patterns/upload?stationId&name&kind` | multipart `file` |
| `GET /stations/{id}/pattern-hits?patternId&kind&from&to&page` | `{patternId, name, kind, time, seconds, matchPercent}` |
| `GET /stations/{id}/recognised?from&to&page` | skladby poznané podle zvuku: `{time, artist, title, shown:{artist,title}\|null, state: ok\|different\|missing}` |
| `POST /stations/{id}/archive/find-sound {from,to,point,stationIds?,days}` | `{items[…, stationId, stationName]}` |
| `POST /stations/{id}/library/{fileId}/identify` | návrhy názvu podle AcoustID; uložení běžnou úpravou souboru |
| `GET/POST /codec-tests`, `GET/PUT/DELETE /codec-tests/{id}` | POST `{name, stationId, fileId, fromSeconds, seconds 5–30, variants[{codec: mp3\|aac\|he-aac\|he-aac-v2\|opus\|vorbis, bitrateKbps}]}`; stav `preparing\|ready\|failed`, `url` stránky pro posluchače, `votes`, u varianty `average` a `margin` (95 %). PUT `{open}`. |

Nový druh incidentu: `different-content`. Automatizace (17) má navíc události `mention` a `different-content`, webhooky `mention`, `transcript-done` a `summary-ready`.

### Simulace a výhled
| Volání | Poznámka |
|---|---|
| `GET /twin` | `{nodes[{id, type: node\|instance\|station\|source\|output, name, state: ok\|failed\|unknown, stationId}], links[{from, to, kind: runs\|standby\|distribution\|plays\|receives\|takes-over\|produces\|serves}]}` pro graf |
| `POST /twin/simulate {off[{type: node\|instance\|source\|output\|station, id}]}` | `{stations[{stationId,name,result: plays\|backup\|stops,reasons[],from,to,listeners,lostListeners,outputs[],recoverySeconds,advice[]}], totals}`. `reasons`: `station-off, output-off, server-off, standby-takes-over, icecast-off, no-source, source-off`. `advice`: `turn-on-automatic-takeover, add-standby-server, studio-needs-second-address, add-backup-source`. |
| `GET /twin/weak-points` | `[{type,id,name,stations[],listeners}]` |
| `GET /warnings` | `[{kind: disk-full\|bandwidth-full\|reconnects\|temperature\|noise\|distortion\|audience\|player, severity, stationId, nodeId, name, at, value, usual, estimate}]` |
| `GET /stations/{id}/audience/unusual?hours` | neobvyklé hodiny |
| `GET /stations/{id}/music/repertoire?from&to&withStationId` | `{plays, songs, genres[{key,count}], decades[], medianYear, knownYearPercent, comparison}` |

### Cizí streamy (admin, operátor čte)
| Volání | Poznámka |
|---|---|
| `GET/PUT /observatory/settings` | `{everyMinutes 5–1440, nodeIds\|null, directory, allowPrivate}` (`allowPrivate`: dovolit adresy ve vlastní síti, jinak chyba `private_address`) |
| `GET /observatory?search&group&state=new\|ok\|failed&proposed=1&page` | navíc `counts{total,ok,failed,proposed}`, `groups[]`; položka `{id,name,url,group,enabled,state,error,httpStatus,codec,bitrateKbps,server,streamName,title,firstAudioMs,finalUrl,proposedUrl,checkedAt,okAt}` |
| `POST /observatory`, `PUT/DELETE /observatory/{id}` | `{name,url,group,enabled}` |
| `POST /observatory/import {text, group?, dryRun}` | M3U, PLS, CSV; `{found, known, added, items[]}` |
| `POST /observatory/{id}/check`, `…/accept` | změřit hned; přijmout navrženou adresu |
| `GET /observatory/changes?observedId&page` | `{time, name, kind: stopped\|back\|moved\|address-changed\|codec\|bitrateKbps\|server\|name\|finalUrl, before, after}` |

### DAB+ (jen čtení)
`GET /dab` → `{enabled, connected, error, knownAt, stale, updatedAt, multiplexes[{id,name,ensembleId,channel,frequencyMhz,state,capacityCu,usedCu,services[{…,station}]}], encoders[], transmitters[], edi[]}`. Při výpadku zůstává poslední stav s `knownAt`. `GET/PUT /dab/settings {enabled,url,key?,everySeconds}` (GET vrací i `schema`, očekávaný tvar), `POST /dab/test`. **Tvar je náš předpoklad**, dokud neznáme rozhraní systému.

### Webové studio
1. `POST /stations/{id}/studio/ticket {sourceId}` (`routing:switch`) nebo pro moderátora bez účtu `POST /studio/sign-in {station (zkratka), username, password}` → `{ticket, url, expiresInSeconds: 60, stationId, stationName, sourceId, sourceName}`. `url` je WebSocket, platí jednou.
2. Po otevření pošlete `{"type":"start","mime":"audio/webm;codecs=opus"}` a pak binárně kousky z `MediaRecorder` (`start(250)`, 128 kb/s). Firefox může poslat `audio/ogg;codecs=opus`. Safari bez podpory Opus: ukázat, že prohlížeč nejde použít.
3. Kdykoli `{"type":"meta","artist":…,"title":…}` a `{"type":"stop"}`.
4. Server posílá `{type:"live"}`, každé 2 s `{type:"state", connected, received, onAir, listeners, seconds, bytes}`, `{type:"error", code, message}` a `{type:"ended", reason: stopped\|stopped_by_admin\|no_sound\|too_slow\|icecast_closed\|disconnected\|unsupported_format\|failed}`. Zavření s kódem 4401 = neplatný lístek.

„Ve vysílání“ svítí jen při `onAir`. `GET /studio/sessions`, `DELETE /studio/sessions/{id}`. Záznam: `POST /stations/{id}/studio/recordings?name&folder` multipart `file` (webm i ogg) → skladba v knihovně.

### Program do studia (čtení `monitoring:read`, změny `stations:write`)
`agent = {id, stationId, stationName, name, sourceId, sourceName, paired, codeExpiresAt, online, lastSeenAt, config, revision, appliedRevision, version, newestVersion, updateAvailable, computer, platform, sending, sendingSince, restarts, error, levelLeftDb, levelRightDb, onStandbyServer, allowRecording, canRollback}`, `config = {enabled, input:{type: device\|url\|test, format: alsa\|pulse\|dshow\|avfoundation\|null, device, url, frequency}, codec: mp3\|aac\|opus\|flac, bitrateKbps, sampleRate, channels, gainDb}`.

| Volání | Poznámka |
|---|---|
| `GET /studio-agents?stationId`, `GET/PUT/DELETE /studio-agents/{id}` | PUT `{name, sourceId, config}` vytvoří novou revizi |
| `POST /studio-agents {stationId, name, sourceId, config}` | 201 `{code, expiresAt, command, downloadUrl, agent}`; kód jen jednou |
| `POST /studio-agents/{id}/code` | nový kód, stávající počítač jede dál do nového spárování |
| `GET …/revisions`, `POST …/revisions/{n}/restore` | |
| `GET …/commands`, `POST …/commands {kind: restart\|devices\|test-recording\|update\|rollback, seconds?}` | 202, stav `queued\|sent\|done\|failed`; `devices` vrací v `result` seznam `{format, device, name}`; `recordingUrl` ke stažení s přihlášením |

`encoders[].agent` je `true`, když na zdroji běží náš program.

### Co přerušuje vysílání
`dna/level` (krátce), změna nastavení nebo aktualizace programu do studia (několik sekund, podle zálohy), konec webového studia. Ostatní volání této etapy vysílání neovlivní.

### Co zatím není
Reklama vkládaná jednotlivým posluchačům, SCTE-35, VoIP, vlastní rozlišení mluvčích (jen pokud ho umí služba), český slovník pro hledání, automatické přidávání serverů.

## 18. Doplňky podle AzuraCastu
Hotové části jsou v 15c a 16. Webové studio je v 17b, passkey a přihlášení za jiného uživatele v 17.

## 19. Co přibylo při stavbě (server ho už vrací)
- **První spuštění**: jednorázový kód vypíše instalace, `POST /setup {token, username, password}`.
- 403 s kódem `totp_setup_required`: role musí mít dvoufázové ověření, UI pošle uživatele rovnou do jeho nastavení.
- `POST /users` vrací i `temporaryPassword` (zobrazí se jen jednou).
- `POST /api-keys/{id}/rotate`: starý klíč platí ještě 24 hodin.
- `PUT /instances/{id}/config/xml` vrací `ignored[]` se seznamem voleb, které nešlo převést.
- SSE událost `server` a varování na dashboardu nesou `instanceId`.
- Typy aktivity navíc: `source-held` (zdroj odstavený po častých výpadcích), `service-failed`.
- `restartRequired` a `requiresRestart` jsou v této verzi vždy `false`.
- `GET /system/features` → `{features:{klíč:boolean}}`. V 0.5.0 jsou hotové všechny: `stations, instances, nodes, routing, encoders, processing, media, metadata, playout, inspector, statistics, players, users, customers, apikeys, domains, backups, logs, audit, docs, monitoring, incidents, archive, quality, encoders-monitoring, notifications, autodj, library, schedule, djs, integrations, access, podcasts, public-pages, audience, music, reports, automation, billing, ads, failover, economics, status-page, tickets, approvals, mcp, passkeys, sso, privacy, capacity, bulk, import, experience, web-studio, studio-agents, intelligence, signal-dna, patterns, dab, digital-twin, observatory, codec-test`.
- Názvy tlačítek, na které odkazuje dokumentace: *Znovu povolit / Allow again* (odstavený zdroj), *Automaticky / Automatic* (zrušení ručního přepnutí), *Zobrazit změny / Show changes*, *Použít / Apply*, *Obnovit / Restore*, *Vygenerovat nové heslo / Generate new password*, *Ověřit / Verify*, *Přidat uzel / Add node*, *Stáhnout CSV / Download CSV*.

## 20. Odbavovací programy [hotovo]
Klíč `playout`.

### 1. Administrace (přihlášený uživatel)

| Metoda a cesta | Oprávnění | Popis |
|---|---|---|
| `GET /stations/:id/playout` | `routing:read` | seznam napojení |
| `POST /stations/:id/playout` | `stations:write` | tělo `{kind:"radioair"\|"generic", name?, sourceId?}`, odpověď 201 = napojení + tajný údaj |
| `POST /stations/:id/playout/:linkId/code` | `stations:write` | nový kód nebo klíč, starý údaj generic přestane platit hned, RadioAir po spárování |
| `DELETE /stations/:id/playout/:linkId` | `stations:write` | 204, klíč okamžitě neplatí |
| `GET /stations/:id/as-run?from&to&kind&page&pageSize` | `stats:read` | log odvysílaného z programu |

Napojení: `{id, kind, name, sourceId, paired, codeExpiresAt, app, appVersion, lastSeenAt, online, scheduleAt, state}`. `state` je poslední hlášení programu podle bodu 2, včetně neveřejné části `health`; před prvním hlášením `null`.

Tajný údaj se vrací jen jednou:
- `radioair`: `{code:"ABCD-EFGH-JKLM", connect:"https://host/connect#ABCD-EFGH-JKLM", expiresAt}`, platí 24 hodin a jednou
- `generic`: `{token, updateUrl}`, trvalý

Chyba `409 no_push_source`: stanice nemá zdroj druhu `push`. UI má nabídnout jeho založení.

Řádek logu: `{startedAt, kind, artist, title, album, isrc, composer, lyricist, publisher, label, category, durationMs, playedMs, reason}`.

### 2. ORCA RadioAir (hlavička `Authorization: Bearer orca_p_…`)

| Metoda a cesta | Popis |
|---|---|
| `POST /playout/pair` `{code, app, version}` | bez klíče; vrací `{token, revision, station, encoder:{protocol,host,port,tls,mount,username,password}, playerUrl, publicUrl}`; chyba `400 invalid_code` |
| `GET /playout/config` | totéž bez `token` |
| `PUT /playout/state` | celý stav při změně, jinak každých 30 s; vrací `{missingImages[], intervalSeconds, configRevision, onAir, status, listeners}` |
| `PUT /playout/images/:sha256` | samotný soubor JPEG, PNG nebo WebP do 5 MB, jen když ho server chtěl v `missingImages` |
| `POST /playout/log` `{entries:[…≤1000]}` | opakované odeslání nevadí, záznam určuje `uid` |
| `PUT /playout/schedule` `{days:[{date, items:[pořad]}]}` | vrací `{missingImages[]}` |
| `PUT /playout/files/:name` | `SI.xml` nebo `YYYYMMDD_PI.xml` |

Stav: `{app, station, now, next[], show, showNext, dls:{text,tags:[{type,start,length}],toggle,running}, rds:{ps,rt,pi,pty,tp,ta,tags}, weather, slide:{image,url,kind}, health:{mode,playing,silenceSeconds,queueLength,encoders[],alerts[]}}`.
Položka: `{uid, kind, artist, title, album, year, isrc, composer, lyricist, publisher, label, category, durationMs, startedAt|startsAt, image, public, text}`. `image` je SHA-256 souboru, `public:false` znamená, že ji posluchači neuvidí.
Druhy: song, jingle, spot, sweeper, voicetrack, asset, instant, bed, news, live, other.
Když se změní `configRevision`, program si načte `/playout/config`. Odpověď 401 znamená, že je nutné nové spárování.

### 3. Ostatní programy

`GET` nebo `POST /playout/update?token=…` s parametry, formulářem nebo JSON. Pole: `artist, title, song, album, year, isrc, duration, kind, cover, next, dls, startedAt`. Odpověď je text `OK`. UTF-8 i Windows-1250.

### 4. Veřejná data

Před cestou je `/public/stations/:slug`.

| Cesta | Obsah |
|---|---|
| `/on-air` | `{now, next[], show, showNext, dls, rds, weather, slide, station}` s adresami obrázků, nebo `null` |
| `/history`, `/schedule` | historie, program |
| `/now.txt`, `/dls.txt`, `/slide`, `/spi/:name` | text, DLS s DL Plus pro ODR-PadEnc, obrázek, SPI/EPG |
| kanál událostí stanice | nová událost `on-air` se stejným obsahem |

Obrázky: `/public/images/:sha256`, lze je ukládat natrvalo.
Pravidlo: když hraje záložní zdroj nebo se program odmlčí, `on-air` je `null` a platí názvy ze zvuku.

### 5. Obrazovky pro administraci

1. **Stanice, Odbavovací program**: seznam napojení se stavem (online, verze, naposledy), tlačítka Připojit ORCA RadioAir a Jiný program. Po založení okno s adresou `connect` nebo `updateUrl`, tlačítko Kopírovat, odpočet platnosti a text, že se údaj znovu neukáže. Okno se u RadioAir samo změní na Připojeno, jakmile je `paired`.
2. **Detail napojení**: co hraje s obalem, následující, pořad a moderátoři, náhled DLS se zvýrazněným interpretem a názvem, slide, RDS, stav programu (ticho, fronta, streamy, varování). Akce Nový kód a Odpojit s potvrzením.
3. **Log odvysílaného**: tabulka s filtrem období a druhu.
4. Nápověda stránky je v `hints.json` pod klíčem `playout`, kapitola dokumentace má slug `odbavovaci-programy`. Obojí česky i anglicky.

## 21. Verze 0.6.0 [hotovo]

Nic ze starší části se nezměnilo, jen přibylo. Každá část má svůj klíč v `GET /system/features`; na serveru 0.5.0 klíč chybí, stránku pak skryj.
Společné: chyba `409 conflict` má v `path` pole, `400 validation_failed` má `fields[]`. „Přeruší“ = krátké odpojení posluchačů při uložení, zobraz stejné varování jako u zpracování zvuku.

### 21.1 Zdroje: kvalita, více linek, AES67 a Livewire
Klíče `source-quality`, `studio-network`. Pole zdroje v `POST/PUT /stations/:id/sources[/:id]` (uložení **přeruší**):

| Pole | Hodnoty |
|---|---|
| `quality` | `null` nebo `{enabled, minScore 1–100 (60), holdSeconds 5–300 (10), returnSeconds 5–3600 (60), allowMusic (false)}` |
| `links` | nejvýš 3 další linky téhož programu, každá `{url}` nebo `{sdp}`; jen `kind: pull` |
| `linkLatencyMs` | 500–8000 (2000) |
| `sdp` | text SDP pro AES67; místo `url` |
| `url` | nově i `livewire://1` až `livewire://32767` |

Ve `status` přibylo `quality {score 0–100, poor, reasons[{type, points, value}]}` (typ `drops, low-level, channel-missing, clipping, bitrate, links`; vrací se vždy, i bez zapnutého přepínání) a `links {switches, lastSwitchAt, links[{up, aligned, used, delayMs, error, restarts}]}`. Událost přepnutí má nový důvod `quality`.

`POST /nodes/:id/studio-streams {seconds 3–60 (12)}` → `{items[{name, origin, address, port, codec, sampleRate, channels, sdp}]}`. Čeká po celou dobu hledání. Tlačítko **Vyhledat ve studiové síti**, výběr vyplní `sdp`. Prázdný výsledek: „Server musí být ve stejné síti jako studio.“

### 21.2 Zvuk: Master_Me, řeč a hudba, srovnání
Klíče `master-me`, `content-processing`, `processing-compare`. V `PUT /stations/:id/processing` (uložení **přeruší**) přibylo:
- `masterMe: null | {enabled, preset: streaming|podcast|ebu-r128|speech|music, targetLufs −50..−2 | null, values {ovladač: číslo|bool}}`. Ovladače s rozsahem, jednotkou a hodnotami předvoleb vrací `GET /processing/master-me`. Vykresli je z odpovědi, nic nepiš napevno.
- `byContent: null | {enabled, holdSeconds 2–60 (4), speech {jen změněná pole: inputGainDb, outputGainDb, normalize, compressor, highpassHz, lowpassHz, equalizer, stereoWidth, agc, multiband, masterMe}}`. Co v `speech` chybí, platí jako u hudby.

`GET /stations/:id/processing/state` → `{onAir, content: music|speech, speech}`.

Srovnání před a po: `POST /stations/:id/processing/compare {seconds 5–60}` → 202; `409` už běží, `502 node_offline`. `GET …/processing/comparisons` a `/:checkId` (stav `running|ready|failed`, čísla `before`/`after`: `lufs, lra, truePeak, crestDb, spectrum, correlation`), zvuk `/:checkId/before.mp3` a `after.mp3`, `DELETE /:checkId`. Drží se 30 dní. Nepřerušuje.

### 21.3 Hlasové vstupy a automatický týden
Klíče `voice-tracks`, `auto-schedule`. Nic nepřerušuje. Vstupy potřebují zdroj AutoDJ (`no_autodj`).
- `POST /stations/:id/voice-recordings` (soubor v `file`, i WebM z prohlížeče) → `{fileId, seconds, lufs, gainDb, cueIn, cueOut, points}`.
- `GET/POST /stations/:id/voice-tracks`, `PUT/DELETE …/:voiceId`, zvuk `…/:voiceId/audio`. Pole: `name, fileId, beforeFileId|null, afterFileId|null, playAt|null, cueIn, cueOut, gainDb|null, overlapStart 0–60 (3), overlapEnd 0–60 (5), duckDb −40..0 (−14), fadeSeconds 0.05–5 (0.6)`. Stav `ready|played|missed`; uložením odehraného se naplánuje znovu.
- `POST …/voice-tracks/preview` se stejným tělem → `{seconds, voiceAt, afterAt, audioUrl}`.
- Chyby polí: `fileId not_found|no_autodj`, `beforeFileId/afterFileId not_found|not_measured`, `playAt past`, `cueIn range`. Položka fronty má navíc `voiceId`.
- `GET/PUT /stations/:id/schedule/auto {enabled, day 1–7 (7), time (20:00), presenters (false)}`, navíc `lastRunAt, lastResult {added, removed, error}`; `POST …/schedule/auto/run` hned. Pořad má `auto: bool`; ruční úprava ho převede na ruční a server ho už nepřepíše.

### 21.4 Reklama pro každého posluchače a značky bloků
Klíč `ad-insertion`. Platí jen pro **HLS**; posluchač Icecastu slyší dál jen spot před poslechem. První zapnutí krátce obnoví nastavení serveru, vysílání nepřeruší.
- Kampaň má nový `type: insert`.
- `GET/PUT /stations/:id/ad-insertion`: `enabled, rightsConfirmed, maxBreakSeconds 10–900 (240), fromPlayout (true), fromCampaigns (true), titlePatterns[] , titleSeconds 10–900 (120), scteIn, scteDelaySeconds 0–60 (3), scteOut`. Navíc: `configured, missing[hls_output|rights], confirmedBy, confirmedAt, running, url, markedUrl, listeners, activeBreak, spots[{id, name, ready, error}]`. Chyby: `rightsConfirmed required`, `enabled no_hls`.
- `GET /stations/:id/ad-breaks` (stránkované: `from, to, seconds, open, source: button|api|playout|campaign|title|scte35, note, createdBy, inserted`), `POST {seconds 5–900|null, inSeconds 0–3600, note}` → 201, `POST /stations/:id/ad-breaks/end` (404, když nic neběží). Obojí chce `routing:switch`.
- Veřejný stream má u HLS `url` s vkládáním a nové `fallbackUrl` na přímé vysílání. Vlastní přehrávač při fatální chybě přejde na `fallbackUrl`.
- Tlačítka: **Spustit reklamní blok**, **Ukončit blok**, zaškrtnutí **Potvrzuji, že smíme reklamu ve vysílání nahrazovat**.

### 21.5 Vyúčtování partnerům
Klíč `settlements`, práva `ads:read`/`ads:write`.
- `GET /ads/settlements?month=RRRR-MM` → `{month, over, items[{id|null, partner, status: open|closed|paid, number, amount, currency, lines[{campaign, impressions, revenue, percent, amount}], closedAt, closedBy, paidOn, reference, sentAt}]}`. Otevřené se počítají průběžně a nemají `id`.
- `POST /ads/settlements/close {month, partners[]|null}` (409, dokud měsíc neskončil), `POST /:id/paid {paidOn|null, reference}`, `POST /:id/send` (409 bez e-mailu), `DELETE /:id` znovu otevře (409 u vyplaceného).
- Výpis `GET /:id/export?format=pdf|xlsx|csv&lang`, u otevřeného `GET /ads/settlements/preview?month&partner`.
- `GET/PUT /ads/settlements/settings {autoClose, closeDay 1–28 (3), partners[{name, email|null, account, note, sendStatement}]}`. Jméno musí být stejné jako u kampaně.

### 21.6 Zapečetěný archiv
Klíč `sealed-archive`. Nepřerušuje.
- `GET/PUT /stations/:id/archive/sealing {enabled, keepDays 1–3650}`; navíc `lists, stamped, copied, lastAt, keepUntil, timestamping, storage, lockDays, advice[no_s3|no_lock|lock_shorter|no_timestamps|only_local]`. Chyby `not_recording`, `keepDays range` (delší než uchovávání). Dokud je zapnuto, `PUT …/recording` vrací `sealed` při vypnutí nahrávání nebo kratším uchovávání.
- `GET …/archive/seals` (stránkované), `POST …/archive/seals` zapečetí hned (`409 nothing_new`), `POST …/archive/seals/verify` → `{ok, lists, files, problems[{number, day, type: changed|missing_list|broken_chain|missing_file|changed_file, path}]}`.
- Soubory `…/archive/seals/:sealId/manifest.json` a `timestamp.tsr`.
- `GET/PUT /archive/timestamping {url|null, username, password}`, `POST …/test` → `{ok, time, error}`. Zkouška úložiště vrací u serveru navíc `lock: true|false|null`.

### 21.7 Automatické přidávání serverů
Klíč `autoscaling`, `system:read`/`system:write`.
- `GET/PUT /autoscaling`: `enabled, mode: propose|automatic, provider: hetzner|webhook, serverType, location, image, sshKeyIds[], webhookUrl, costPerServer, secret, maxServers 1–20 (2), maxMonthlyCost (20), addAtPercent 30–95 (75), addAfterMinutes 1–60 (5), removeAtPercent 5–70 (35), removeAfterMinutes 10–1440 (60), keepHours 1–168 (2), listenersPerServer|null, stationIds[] (prázdné = všechny), nameSuffix|null, repository`. Navíc `configured, missing[token|webhook|price|public_url], currency, now {servers, monthlyCost, limit: servers|cost|null, load {percent, nodes[{name, listeners, limit, percent, because}]}}`.
- `POST /autoscaling/test` se stejným tělem → `{ok, monthlyCost, serversWithinLimit, script, error}`. Nic neobjedná.
- `GET /autoscaling/servers` (stránkované; stav `proposed, creating, installing, ready, draining, deleting, deleted, failed, rejected, expired`), `POST {confirm: true}`, `/:id/approve`, `/:id/reject`, `/:id/remove {confirm: true, minutes 0–720 (15)}`. `409 limit` přes strop, `502 provider_error`.
- Nový druh incidentu `capacity`. **Schválit** a **Přidat server** stojí peníze: v potvrzení ukaž `monthlyCost`.

### 21.8 Poslech po telefonu
Klíč `telephony`, `system:read`/`system:write`. Vysílání nepřerušuje.
- `GET/PUT /telephony {enabled, trunk: null|{host, port (5060), transport: udp|tcp, register (true), username, password, addresses[]}, lines[{number: číslice nebo "*", stationId|null, greetingFileId|null, menu[{digit 0–9, stationId}]}], maxCalls 1–100 (10), maxMinutes 1–720 (120), listenPort (5060)}`. Navíc `configured, missing[trunk|lines|service], command, status {running, registered|null, error, active[{stationId, seconds}]}`. Když chybí `service`, ukaž příkaz z `command`.
- `GET /telephony/calls` (stránkované: `number, station, caller` bez posledních tří číslic, `startedAt, seconds`), `GET /telephony/summary?days=30`.

### 21.9 Zkušební prostředí
Klíč `environments`.
- `GET /environment` pro každého přihlášeného: `{name: production|test, production: null|{url, apiKey}, configured, blocked[{at, host, what}], allowed[], command}`. Při `test` ukaž nahoře trvalý pruh **Zkušební prostředí**.
- Jen v testu (jinde `409 not_test`): `PUT /environment/production {url, apiKey} | null`, `POST /environment/pull {slugs|null, dryRun (true)}`, `POST /environment/promote {slugs[], dryRun (true), confirm}`. Obojí vrací `{create[], update[], errors[]}`. Nejdřív náhled, pak potvrzení. `502 production_unreachable|production_refused`.
- Jedno UI může mít obě prostředí: přepínač jen mění adresu API, přihlášení je pro každé zvlášť. Klíč v ostrém potřebuje práva `stations:read` a `stations:write`.

## 22. Verze 0.7.0 [hotovo]

Nic ze starší části se nezměnilo, jen přibylo. Verze API je `2.6`. Každá část má svůj klíč v `GET /system/features`; na starším serveru klíč chybí, novou část pak skryj. Nová pole jsou v `PUT` nepovinná: co nepošleš, zůstane, jak je. `null` hodnotu smaže.

### 22.1 Nahrávky moderátorů
Klíč `dj-recordings`. Moderátor má navíc `keepDays: 1–3650 | null` (výchozí 90, `null` = napořád) a `library: bool` (smí hrát skladby ve webovém studiu; u nově založených `true`, u starších `false`). Nahrávání zapíná dosavadní `record`. Změna nepřerušuje.
- `GET /stations/:id/dj-sessions` má u položky nově `recordings[]`.
- `GET /stations/:id/dj-recordings?djId=` (stránkované, `archive:read`) → `{id, djId, name, from, to, seconds, sizeBytes, format, expiresAt|null, url}`. `url` platí hodinu, slouží k poslechu i stažení.
- `DELETE /stations/:id/dj-recordings/:recordingId` (`stations:write`) → 204. Smazání nejde vrátit.
- Nahrává se celá doba připojení, i mimo vysílání. Každé připojení je jeden soubor, nejvýš 12 hodin; kratší než 3 s se neuloží. Nahrávka se objeví až po odpojení.

### 22.2 Skupiny playlistů
Klíč `playlist-groups`. Playlist má navíc `members: [{playlistId, songs: 1–100 (1)}]`, nejvýš 50, v pořadí, v jakém hrají. Neprázdné `members` = skupina: `fileIds`, `folders` a `categories` server vyprázdní. Stejný playlist smí být ve skupině vícekrát. `trackCount` a `seconds` počítají skladby všech členů.
- Chyby: `members circular` (skupina by obsahovala sama sebe), `members too_deep` (víc než 5 úrovní), `members not_found`, `addToPlaylistId group` (do skupiny nejde přidat skladba).
- `DELETE` playlistu, který je ve skupině: `409 conflict`, zpráva jmenuje skupinu.
- Vypnutý člen a člen mimo své dny a hodiny se přeskočí. Playlist určený jen do skupiny má mít `kind: plan`.

### 22.3 Přechody
Klíč `song-transitions`.
- Skladba (`PUT /stations/:id/library/:fileId`) má navíc `fadeIn`, `fadeOut`, `overlap`: 0–15 s, `null` = podle zdroje. `loudEnd` (jen ke čtení) je sekunda, od které je konec skladby tichý.
- Zdroj AutoDJ: `autodj.transition: normal | smart`. `smart` začne další skladbu, když předchozí utichne; vlastní `overlap` má přednost. Změna této volby AutoDJ krátce **přeruší**.
- Při `crossfadeSeconds: 0` a `normal` se `overlap` nepoužije, `fadeIn` a `fadeOut` ano.

### 22.4 Kontrola knihovny
Klíč `library-check`. Čtení `media:read`, změny `media:write`.
- `GET /stations/:id/library/check` → `{counts {duplicates, unassigned, unreadable}, duplicates[{reason: file|title, songs[]}], unassigned[], unreadable[{…skladba, error}]}`. Seznamy mají nejvýš 200 položek; celé vrací `GET /stations/:id/library?check=duplicates|unassigned|unreadable` se stránkami. `file` = stejný soubor, `title` = stejný interpret a název (může jít o jinou verzi).
- `POST /stations/:id/library/merge {keepId, removeIds[1–100]}` → `{removed}`. Zbylá skladba převezme místa v playlistech, hlasových vstupech, přáních i historii, ostatní soubory se **smažou**. Nejde vrátit.
- `POST /stations/:id/library/:fileId/check` zkusí nečitelný soubor znovu; `409 unreadable`, když to nejde.

### 22.5 Obal skladby
Klíč `song-artwork`. Skladba má navíc `artworkUrl|null` a `ownArtwork: bool`.
- `POST /stations/:id/library/:fileId/artwork` (multipart `file`, JPEG, PNG nebo WebP do 10 MB) → `{artworkUrl, hasArtwork, ownArtwork}`. Chyby `file unsupported_type|too_large`.
- `DELETE` na stejné adrese vrátí obal ze souboru. Zvukový soubor se nikdy nemění.

### 22.6 Vlastní epizody podcastu
Klíč `podcast-upload`. Epizoda má navíc `publishAt|null, season|null, episode|null, episodeType: full|trailer|bonus, uploaded: bool` a stav `scheduled`.
- `POST /stations/:id/podcasts/:podcastId/episodes/upload?title=` (multipart `file`, do 2 GB) → 201 epizoda. MP3 a M4A zůstanou beze změny, jiné formáty se převádějí: stav `preparing`, potom `draft`, nebo `failed`. Průběh nahrávání měř v prohlížeči (`XMLHttpRequest.upload`). `409 quota_exceeded`.
- `PUT …/episodes/:episodeId` bere navíc `season 1–9999`, `episode 1–99999`, `episodeType`, `status: scheduled` s `publishAt` (ISO s časovým pásmem, v budoucnu; jinak `publishAt range`). Zveřejnění i plánování potřebuje potvrzená práva (`409 rights_not_confirmed`). Zveřejní se do minuty od zvoleného času.

### 22.7 Skladby ve webovém studiu
Klíč `studio-library`. `POST …/studio/ticket` a `POST /studio/sign-in` vrací navíc `libraryToken` (12 hodin), nebo `null`, když skladby nejsou povolené (účet bez `media:read`, moderátor bez `library`). Posílej ho jako `Authorization: Bearer <libraryToken>`; přihlášení administrace se k těmto dvěma adresám neposílá. `401 invalid_ticket` = otevřít studio znovu.
- `GET /studio/library?search&playlistId&folder&category&ids&page&pageSize` → stránkované `{id, artist, title, seconds, category, cueIn, cueOut, gainDb, fadeIn, fadeOut, overlap, artworkUrl, audioUrl}`. `audioUrl` platí 12 hodin a smí se přehrávat z jiné adresy (`crossOrigin="anonymous"`). Nejvýš 120 dotazů za minutu, hledání tedy odesílej až po krátké pauze v psaní.
- `GET /studio/library/lists` → `{playlists[{id, name, music, trackCount}], folders[], categories[]}`.
- WebSocket: `{"type":"meta","artist":…,"title":…,"fileId":…}`. S `fileId` má skladba v historii album, ISRC, délku i obal.
- Zvuk míchá prohlížeč. Hotový modul bez závislostí je `docs/api/studio-mixer.ts` (třída `StudioMixer`): dva přehrávače, pořadí, přechody, mikrofon, ztlumení pod hlasem, měřiče. `mixer.output` jde do `MediaRecorder` místo mikrofonu.

### 22.8 Zapomenuté heslo správce
Jen příkaz na serveru, `sudo ./reset-password.sh [JMÉNO] [--keep-2fa]`. Rozhraní nic nestaví, jen ho uvede v nápovědě na přihlašovací stránce.
