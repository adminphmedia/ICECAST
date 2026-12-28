import pg from 'pg'
import { env } from './env.ts'

pg.types.setTypeParser(20, Number)
pg.types.setTypeParser(1700, Number)
export const pool = new pg.Pool({ connectionString: env.databaseUrl, max: 15 })

export type Row = Record<string, any>
type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> }

export const q = async <T = Row>(text: string, params: unknown[] = [], c: Queryable = pool): Promise<T[]> => (await c.query(text, params)).rows
export const one = async <T = Row>(text: string, params: unknown[] = [], c: Queryable = pool): Promise<T | null> => (await c.query(text, params)).rows[0] ?? null

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect()
  try {
    await c.query('begin')
    const r = await fn(c)
    await c.query('commit')
    return r
  } catch (e) {
    await c.query('rollback')
    throw e
  } finally {
    c.release()
  }
}

/** Append only: never edit a migration that has been released. */
const migrations: string[] = [
  `
create table customers (id uuid primary key default gen_random_uuid(), name text not null, data jsonb not null default '{}', active boolean not null default true, created_at timestamptz not null default now());
create table users (id uuid primary key default gen_random_uuid(), username text not null, email text, password_hash text not null,
  role text not null check (role in ('admin','operator','customer','station')), customer_id uuid references customers on delete restrict,
  extra_permissions text[] not null default '{}', active boolean not null default true, must_change_password boolean not null default false,
  language text not null default 'cs', theme text not null default 'system', totp_secret text, totp_enabled boolean not null default false, totp_last_step bigint not null default 0,
  recovery_hashes text[] not null default '{}', last_login_at timestamptz, created_at timestamptz not null default now());
create unique index users_username on users (lower(username));
create unique index users_email on users (lower(email)) where email is not null;
create table sessions (token_hash text primary key, user_id uuid not null references users on delete cascade, created_at timestamptz not null default now(), expires_at timestamptz not null, ip text);
create table password_resets (token_hash text primary key, user_id uuid not null references users on delete cascade, expires_at timestamptz not null);
create table api_keys (id uuid primary key default gen_random_uuid(), name text not null, prefix text not null, token_hash text not null unique, old_token_hash text, old_expires_at timestamptz,
  permissions text[] not null, station_ids uuid[] not null default '{}', expires_at timestamptz, last_used_at timestamptz, created_by uuid references users on delete set null, created_at timestamptz not null default now());
create table audit_log (id bigserial primary key, time timestamptz not null default now(), username text, action text not null, target text, detail jsonb not null default '{}', ip text);
create index on audit_log (time desc);
create table settings (key text primary key, value jsonb not null);

create table nodes (id uuid primary key default gen_random_uuid(), name text not null, location text not null default '', public_host text, token_hash text unique, enroll_hash text, enroll_expires_at timestamptz,
  max_bandwidth_bps bigint, maintenance boolean not null default false, desired_revision integer not null default 1, applied_revision integer not null default 0, apply_error text,
  last_event_seq bigint not null default 0, last_seen_at timestamptz, agent_version text, created_at timestamptz not null default now());
create table instances (id uuid primary key default gen_random_uuid(), node_id uuid not null references nodes on delete restrict, name text not null, engine text not null check (engine in ('icecast','icecast-kh')),
  role text not null default 'origin' check (role in ('origin','edge')), draft jsonb not null, active jsonb not null, draft_revision integer not null default 1, active_revision integer not null default 1, created_at timestamptz not null default now());
create table instance_revisions (instance_id uuid not null references instances on delete cascade, revision integer not null, config jsonb not null, note text, created_by text, created_at timestamptz not null default now(), primary key (instance_id, revision));
create table certificates (id uuid primary key default gen_random_uuid(), name text not null, cert_pem text not null, key_enc text not null, info jsonb not null, created_at timestamptz not null default now());
create table user_lists (id uuid primary key default gen_random_uuid(), name text not null unique, created_at timestamptz not null default now());
create table user_list_users (list_id uuid not null references user_lists on delete cascade, username text not null, password_enc text not null, primary key (list_id, username));

create table stations (id uuid primary key default gen_random_uuid(), name text not null, slug text not null unique, customer_id uuid references customers on delete restrict, node_id uuid not null references nodes on delete restrict,
  active boolean not null default true, expires_at timestamptz, data jsonb not null default '{}', routing jsonb not null default '{}', processing jsonb not null default '{}', created_at timestamptz not null default now());
create table user_stations (user_id uuid not null references users on delete cascade, station_id uuid not null references stations on delete cascade, primary key (user_id, station_id));
create table sources (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, priority integer not null, enabled boolean not null default true, data jsonb not null, password_enc text);
create table encoder_profiles (id uuid primary key default gen_random_uuid(), name text not null unique, data jsonb not null, built_in boolean not null default false);
create table outputs (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, instance_id uuid references instances on delete restrict, mount_name text,
  profile_id uuid references encoder_profiles on delete restrict, position integer not null default 0, enabled boolean not null default true, data jsonb not null, password_enc text);
create unique index outputs_mount on outputs (instance_id, mount_name);
create table domains (id uuid primary key default gen_random_uuid(), host text not null unique, station_id uuid references stations on delete cascade, dns_ok boolean not null default false, status text not null default 'pending', not_after timestamptz);
create table media_files (id uuid primary key default gen_random_uuid(), station_id uuid references stations on delete cascade, kind text not null, name text not null, size_bytes bigint not null, content_type text not null, sha256 text not null, created_at timestamptz not null default now());

create table commands (id uuid primary key default gen_random_uuid(), node_id uuid references nodes on delete cascade, kind text not null, args jsonb not null, status text not null default 'queued', result jsonb, error text, created_at timestamptz not null default now(), finished_at timestamptz);
create index on commands (node_id, status);
create table events (id bigserial primary key, time timestamptz not null default now(), type text not null, station_id uuid references stations on delete cascade, instance_id uuid references instances on delete cascade, node_id uuid references nodes on delete cascade, mount_name text, detail jsonb not null default '{}');
create index on events (time desc);
create index on events (station_id, time desc);
create table samples (bucket timestamptz not null, instance_id uuid not null references instances on delete cascade, mount_name text not null, station_id uuid references stations on delete cascade,
  samples integer not null, listeners_sum bigint not null, listeners_max integer not null, bytes_out bigint not null, online_samples integer not null, primary key (bucket, instance_id, mount_name));
create index on samples (station_id, bucket);
create table node_samples (bucket timestamptz not null, node_id uuid not null references nodes on delete cascade, data jsonb not null, primary key (bucket, node_id));
create table listener_sessions (id bigserial primary key, instance_id uuid not null references instances on delete cascade, station_id uuid references stations on delete cascade, mount_name text not null,
  started_at timestamptz not null, ended_at timestamptz not null, duration integer not null, ip text, listener_hash text, country text, player text, user_agent text, referer text, username text, bytes_out bigint not null, codec text, bitrate integer,
  dedupe text not null unique);
create index on listener_sessions (station_id, started_at);
create table source_connections (id bigserial primary key, source_id uuid not null references sources on delete cascade, connected_at timestamptz not null, disconnected_at timestamptz, ip text, user_agent text, reason text);
create table tracks (id bigserial primary key, station_id uuid not null references stations on delete cascade, time timestamptz not null, artist text, title text not null, artwork_url text, listeners integer);
create index on tracks (station_id, time desc);
create table backups (id uuid primary key default gen_random_uuid(), created_at timestamptz not null default now(), kind text not null, size_bytes bigint not null, file text not null);
`,
  // Monitoring, incidents, notifications and archive.
  `
alter table stations add column monitoring jsonb not null default '{}', add column recording jsonb not null default '{}';
create table incidents (id uuid primary key default gen_random_uuid(), number bigint generated always as identity, station_id uuid references stations on delete cascade, node_id uuid references nodes on delete cascade,
  severity text not null, type text not null, cause text, state text not null default 'open', started_at timestamptz not null, noticed_at timestamptz not null default now(), stable_since timestamptz, ended_at timestamptz,
  acknowledged_by text, muted boolean not null default false, affected_listeners integer not null default 0, params jsonb not null default '{}');
create index on incidents (state);
create index on incidents (station_id, started_at desc);
create index on incidents (started_at desc);
create table problems (id uuid primary key, incident_id uuid references incidents on delete cascade, station_id uuid references stations on delete cascade, node_id uuid references nodes on delete cascade, type text not null, origin text not null,
  severity text not null, value double precision, detail jsonb not null default '{}', started_at timestamptz not null, ended_at timestamptz);
create index on problems (station_id, started_at);
create index on problems (node_id, started_at);
create index on problems (incident_id);
create index problems_open on problems (origin) where ended_at is null;
create table incident_timeline (id bigserial primary key, incident_id uuid not null references incidents on delete cascade, time timestamptz not null default now(), kind text not null, detail jsonb not null default '{}', text text, username text);
create index on incident_timeline (incident_id, time);
create table notification_channels (id uuid primary key default gen_random_uuid(), name text not null, type text not null, config_enc text not null, language text not null default 'cs', enabled boolean not null default true, created_at timestamptz not null default now());
create table notification_rules (id uuid primary key default gen_random_uuid(), name text not null, station_id uuid references stations on delete cascade, enabled boolean not null default true, data jsonb not null, created_at timestamptz not null default now());
create table notifications (id bigserial primary key, incident_id uuid references incidents on delete cascade, channel_id uuid not null references notification_channels on delete cascade, event text not null, severity text, status text not null default 'queued',
  attempts integer not null default 0, next_at timestamptz not null default now(), error text, created_at timestamptz not null default now(), sent_at timestamptz, unique (incident_id, channel_id, event));
create index on notifications (status, next_at);
create table push_subscriptions (id uuid primary key default gen_random_uuid(), user_id uuid not null references users on delete cascade, endpoint text not null unique, keys jsonb not null, device text, created_at timestamptz not null default now(), last_ok_at timestamptz);
create table maintenance_windows (id uuid primary key default gen_random_uuid(), scope text not null check (scope in ('all','node','station')), target_id uuid, starts_at timestamptz not null, ends_at timestamptz not null, reason text not null, created_by text, created_at timestamptz not null default now());
create table encoders (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, source_id uuid references sources on delete set null, data jsonb not null, created_at timestamptz not null default now());
create table levels (station_id uuid not null references stations on delete cascade, bucket timestamptz not null, lufs real[], peak real[], lufs_avg real, peak_max real, silent_seconds integer not null, bad_seconds integer not null, seconds integer not null, bitrate integer, primary key (station_id, bucket));
create index on levels (bucket);
-- No reference to the station: the files must be deleted first, see the job for the archive.
create table archive_segments (id uuid primary key, station_id uuid not null, node_id uuid not null references nodes on delete cascade, point text not null, started_at timestamptz not null, ended_at timestamptz not null, path text not null, size_bytes bigint not null, sha256 text not null,
  codec text, local boolean not null, remote boolean not null, damaged boolean not null default false, checked_at timestamptz, orphaned_at timestamptz);
create index on archive_segments (station_id, point, started_at);
create index on archive_segments (ended_at);
create table protected_ranges (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, from_at timestamptz not null, to_at timestamptz not null, reason text not null, until_at timestamptz, created_by text, created_at timestamptz not null default now());
create table clips (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, incident_id uuid references incidents on delete set null, kind text not null, name text, point text, format text, from_at timestamptz, to_at timestamptz,
  status text not null default 'preparing', error text, ext text, size_bytes bigint, expires_at timestamptz, password_hash text, downloadable boolean not null default true, opens integer not null default 0, created_by text, created_at timestamptz not null default now());
create index on clips (station_id, kind, created_at desc);
create index on clips (incident_id);
`,
  // Playout programs: what is on air, pictures, the as-played log.
  `
create table playout_links (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, source_id uuid references sources on delete set null, kind text not null check (kind in ('radioair','generic')), name text not null,
  token_hash text unique, code_hash text unique, code_expires_at timestamptz, app text, app_version text, state jsonb, schedule jsonb, schedule_at timestamptz, last_seen_at timestamptz, created_at timestamptz not null default now());
create index on playout_links (station_id);
create table playout_images (sha256 text primary key, content_type text not null, size_bytes bigint not null, created_at timestamptz not null default now(), last_used_at timestamptz not null default now());
create table playout_files (station_id uuid not null references stations on delete cascade, name text not null, body text not null, updated_at timestamptz not null default now(), primary key (station_id, name));
create table as_run (id bigserial primary key, station_id uuid not null references stations on delete cascade, uid text not null, kind text not null, artist text, title text, album text, isrc text, composer text, lyricist text, publisher text, label text, category text,
  started_at timestamptz not null, duration_ms integer, played_ms integer, reason text, unique (station_id, uid));
create index on as_run (station_id, started_at desc);
`,
  // Programme, music, metadata, audience, reports and public pages.
  `
alter table media_files add column meta jsonb not null default '{}';
alter table stations add column metadata jsonb not null default '{}', add column access jsonb not null default '{}', add column public jsonb not null default '{}';
alter table listener_sessions add column device text, add column os text, add column region text, add column city text, add column bot boolean not null default false;
alter table tracks add column file_id uuid, add column programme text;
create index on tracks (station_id, artist, title);
create table playlists (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, name text not null, enabled boolean not null default true, position integer not null default 0, data jsonb not null, created_at timestamptz not null default now());
create index on playlists (station_id);
create table programmes (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, data jsonb not null, created_at timestamptz not null default now());
create index on programmes (station_id);
create table song_requests (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, file_id uuid not null references media_files on delete cascade, name text, message text, status text not null default 'waiting', sender text, created_at timestamptz not null default now(), decided_by text);
create index on song_requests (station_id, created_at desc);
create table sftp_users (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, username text not null unique, password_hash text, public_key text, enabled boolean not null default true, last_login_at timestamptz, created_at timestamptz not null default now());
create table podcasts (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, slug text not null unique, data jsonb not null, created_at timestamptz not null default now());
create table episodes (id uuid primary key default gen_random_uuid(), podcast_id uuid not null references podcasts on delete cascade, clip_id uuid references clips on delete set null, occurrence text, status text not null default 'draft', title text not null, data jsonb not null default '{}', published_at timestamptz, downloads integer not null default 0, created_at timestamptz not null default now(), unique (podcast_id, occurrence));
create table integrations (id uuid primary key default gen_random_uuid(), station_id uuid references stations on delete cascade, name text not null, type text not null, enabled boolean not null default true, triggers text[] not null, template text, config_enc text not null, config_public jsonb not null default '{}', created_at timestamptz not null default now());
create table integration_deliveries (id bigserial primary key, integration_id uuid not null references integrations on delete cascade, event text not null, payload jsonb not null, status text not null default 'queued', attempts integer not null default 0, next_at timestamptz not null default now(), http_status integer, error text, created_at timestamptz not null default now(), sent_at timestamptz);
create index on integration_deliveries (status, next_at);
create index on integration_deliveries (integration_id, id desc);
create table artworks (key text primary key, url text, checked_at timestamptz not null default now());
create table reports (id uuid primary key default gen_random_uuid(), name text not null, owner_id uuid references users on delete cascade, station_ids uuid[] not null default '{}', enabled boolean not null default true, data jsonb not null, last_run_at timestamptz, created_at timestamptz not null default now());
create table report_runs (id uuid primary key default gen_random_uuid(), report_id uuid not null references reports on delete cascade, from_at timestamptz not null, to_at timestamptz not null, status text not null default 'running', format text not null, size_bytes bigint, error text, sent_to text[] not null default '{}', created_at timestamptz not null default now());
`,
  // More servers, customers, advertising, approvals and sign-in without a password.
  `
alter table stations add column network jsonb not null default '{}';
alter table nodes add column data jsonb not null default '{}';
alter table customers add column parent_id uuid references customers on delete set null;
alter table sessions add column impersonated_by text;
alter table incidents add column public_text jsonb, add column postmortem text;
create table plans (id uuid primary key default gen_random_uuid(), name text not null, active boolean not null default true, version integer not null default 1, data jsonb not null, created_at timestamptz not null default now());
create table subscriptions (id uuid primary key default gen_random_uuid(), customer_id uuid not null unique references customers on delete cascade, plan_id uuid not null references plans on delete restrict, starts_on date not null default current_date, ends_on date, data jsonb not null default '{}');
create table invoices (id uuid primary key default gen_random_uuid(), number text unique, customer_id uuid not null references customers on delete restrict, status text not null default 'draft', month date, issued_on date, due_on date, paid_on date, currency text not null default 'CZK', total numeric(14,2) not null default 0, data jsonb not null, created_at timestamptz not null default now());
create unique index on invoices (customer_id, month) where month is not null and status<>'cancelled';
create table transcribed (day date not null, station_id uuid not null references stations on delete cascade, seconds double precision not null, primary key (day, station_id));
create table storage_daily (day date not null, station_id uuid not null references stations on delete cascade, archive_bytes bigint not null, media_bytes bigint not null, primary key (day, station_id));
create table campaigns (id uuid primary key default gen_random_uuid(), name text not null, advertiser text not null default '', status text not null default 'draft', data jsonb not null, created_at timestamptz not null default now());
create table impressions (id bigserial primary key, campaign_id uuid not null references campaigns on delete cascade, station_id uuid references stations on delete set null, spot_id uuid, kind text not null, time timestamptz not null default now(), listeners integer not null default 1, completed_at timestamptz, visitor text, country text, platform text);
create index on impressions (campaign_id, time);
create index on impressions (station_id, time);
create table tickets (id uuid primary key default gen_random_uuid(), number bigint generated always as identity, customer_id uuid references customers on delete cascade, station_id uuid references stations on delete set null, incident_id uuid references incidents on delete set null, kind text not null default 'question', subject text not null, status text not null default 'open', priority text not null default 'normal', created_by text not null, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), closed_at timestamptz, data jsonb not null default '{}');
create table ticket_messages (id bigserial primary key, ticket_id uuid not null references tickets on delete cascade, username text not null, staff boolean not null, internal boolean not null default false, text text not null, files jsonb not null default '[]', created_at timestamptz not null default now());
create table automations (id uuid primary key default gen_random_uuid(), name text not null, enabled boolean not null default true, data jsonb not null, created_at timestamptz not null default now(), last_run_at timestamptz);
create table automation_runs (id bigserial primary key, automation_id uuid not null references automations on delete cascade, time timestamptz not null default now(), event text not null, station_id uuid references stations on delete set null, status text not null, detail jsonb not null default '{}');
create index on automation_runs (automation_id, id desc);
create table approvals (id uuid primary key default gen_random_uuid(), action jsonb not null, station_id uuid references stations on delete cascade, reason text not null default '', requested_by text not null, status text not null default 'waiting', created_at timestamptz not null default now(), expires_at timestamptz not null, decided_by text, decided_at timestamptz, result text, needed integer not null default 1, approved_by text[] not null default '{}');
create table passkeys (id text primary key, user_id uuid not null references users on delete cascade, public_key bytea not null, counter bigint not null default 0, transports text[] not null default '{}', name text not null, created_at timestamptz not null default now(), last_used_at timestamptz);
create table experience (id bigserial primary key, station_id uuid not null references stations on delete cascade, time timestamptz not null default now(), start_ms integer, stalls integer not null, stalled_ms integer not null, seconds integer not null, failed boolean not null, codec text, country text);
create index on experience (station_id, time);
create table quality_daily (station_id uuid not null references stations on delete cascade, day date not null, score integer, parts jsonb not null, primary key (station_id, day));
create table identities (provider text not null, subject text not null, user_id uuid not null references users on delete cascade, created_at timestamptz not null default now(), primary key (provider, subject));
`,
  // Speech, fingerprints, streams of others, studio agents.
  `
alter table stations add column intelligence jsonb not null default '{}';
create table transcripts (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, segment_id uuid not null unique, point text not null, from_at timestamptz not null, to_at timestamptz not null, status text not null default 'waiting', attempts integer not null default 0, next_at timestamptz not null default now(), language text, error text, model text, speech_seconds double precision, created_at timestamptz not null default now(), finished_at timestamptz);
create index on transcripts (station_id, from_at);
create index on transcripts (next_at) where status='waiting';
create table transcript_parts (id bigserial primary key, transcript_id uuid not null references transcripts on delete cascade, station_id uuid not null references stations on delete cascade, start_at timestamptz not null, end_at timestamptz not null, text text not null, plain text not null, words jsonb, speaker text, edited_by text);
create index on transcript_parts (station_id, start_at);
create index on transcript_parts using gin (to_tsvector('simple', plain));
create table watches (id uuid primary key default gen_random_uuid(), name text not null, enabled boolean not null default true, station_ids uuid[], phrases text[] not null, channel_ids uuid[] not null default '{}', created_at timestamptz not null default now());
create table mentions (id bigserial primary key, watch_id uuid not null references watches on delete cascade, station_id uuid not null references stations on delete cascade, part_id bigint references transcript_parts on delete set null, time timestamptz not null, phrase text not null, text text not null, unique (watch_id, part_id, phrase));
create index on mentions (watch_id, time);
create table insights (id uuid primary key default gen_random_uuid(), station_id uuid references stations on delete cascade, incident_id uuid references incidents on delete cascade, episode_id uuid references episodes on delete cascade, kind text not null, from_at timestamptz, to_at timestamptz, status text not null default 'working', title text not null default '', data jsonb not null default '{}', error text, model text, created_by text not null, created_at timestamptz not null default now(), decided_by text, decided_at timestamptz);
create index on insights (station_id, kind, created_at desc);
create table knowledge (id uuid primary key default gen_random_uuid(), problem text not null, cause text, title text not null, symptoms text not null default '', solution text not null, status text not null default 'proposed', incident_ids uuid[] not null default '{}', created_by text not null, approved_by text, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create table ai_usage (day date not null, kind text not null, model text not null, input double precision not null default 0, output double precision not null default 0, calls integer not null default 0, primary key (day, kind, model));
create table prints (segment_id uuid primary key, station_id uuid not null references stations on delete cascade, from_at timestamptz not null, seconds double precision not null, fp bytea not null, floor_db real, crest_db real);
create index on prints (station_id, from_at);
create table patterns (id uuid primary key default gen_random_uuid(), station_id uuid references stations on delete cascade, kind text not null, name text not null, file_id uuid unique references media_files on delete cascade, seconds double precision, fp bytea, error text, created_at timestamptz not null default now());
create table pattern_hits (id bigserial primary key, pattern_id uuid not null references patterns on delete cascade, station_id uuid not null references stations on delete cascade, time timestamptz not null, seconds double precision not null, match real not null, unique (pattern_id, station_id, time));
create index on pattern_hits (station_id, time);
create table dna_runs (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, time timestamptz not null default now(), ok boolean not null, results jsonb not null);
create index on dna_runs (station_id, time desc);
create table observed (id uuid primary key default gen_random_uuid(), name text not null, url text not null unique, group_name text not null default '', enabled boolean not null default true, state text not null default 'new', failures integer not null default 0, data jsonb not null default '{}', proposed_url text, checked_at timestamptz, ok_at timestamptz, next_at timestamptz not null default now(), created_at timestamptz not null default now());
create index on observed (next_at) where enabled;
create table observed_changes (id bigserial primary key, observed_id uuid not null references observed on delete cascade, time timestamptz not null default now(), kind text not null, before text, after text);
create index on observed_changes (observed_id, id desc);
create table codec_tests (id uuid primary key default gen_random_uuid(), name text not null, status text not null default 'preparing', token text not null unique, open boolean not null default true, data jsonb not null, error text, created_at timestamptz not null default now());
create table codec_votes (id bigserial primary key, test_id uuid not null references codec_tests on delete cascade, visitor text not null, scores jsonb not null, device text, time timestamptz not null default now(), unique (test_id, visitor));
create table studio_agents (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, source_id uuid references sources on delete set null, name text not null, token_hash text unique, code_hash text unique, code_until timestamptz, config jsonb not null default '{}', revision integer not null default 1, applied_revision integer not null default 0, version text, report jsonb not null default '{}', last_seen_at timestamptz, created_at timestamptz not null default now());
create table studio_revisions (agent_id uuid not null references studio_agents on delete cascade, revision integer not null, config jsonb not null, username text not null, created_at timestamptz not null default now(), primary key (agent_id, revision));
create table studio_commands (id uuid primary key default gen_random_uuid(), agent_id uuid not null references studio_agents on delete cascade, kind text not null, args jsonb not null default '{}', status text not null default 'queued', result jsonb, created_by text not null, created_at timestamptz not null default now(), finished_at timestamptz);
create table voices (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, text text not null, status text not null default 'working', error text, file_id uuid references media_files on delete set null, created_by text not null, decided_by text, created_at timestamptz not null default now(), decided_at timestamptz);
`,
  // Comparison of processing, voice tracks, advertising for each listener, settlements, sealed archive, automatic servers, telephone.
  `
create table sound_checks (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, status text not null default 'working', error text, data jsonb not null default '{}', created_by text not null, created_at timestamptz not null default now());
create index on sound_checks (station_id, created_at desc);
alter table stations add column insertion jsonb not null default '{}';
create table ad_breaks (id uuid primary key default gen_random_uuid(), number integer generated always as identity, station_id uuid not null references stations on delete cascade, from_at timestamptz not null, to_at timestamptz not null, open boolean not null default false, source text not null, note text not null default '', created_by text, inserted integer not null default 0);
create index on ad_breaks (station_id, from_at desc);
create table ad_cuts (node_id uuid not null references nodes on delete cascade, key text not null, seconds double precision not null, counts jsonb not null, error text, created_at timestamptz not null default now(), used_at timestamptz, primary key (node_id, key));
create table uploads (id uuid primary key default gen_random_uuid(), station_id uuid references stations on delete cascade, kind text not null, created_at timestamptz not null default now());
create table voice_tracks (id uuid primary key default gen_random_uuid(), station_id uuid not null references stations on delete cascade, name text not null, file_id uuid not null references media_files on delete cascade, before_file_id uuid references media_files on delete set null, after_file_id uuid references media_files on delete set null, play_at timestamptz, status text not null default 'ready', data jsonb not null, created_by text not null, created_at timestamptz not null default now(), played_at timestamptz);
create index on voice_tracks (station_id, status, play_at);
create table archive_seals (id uuid primary key default gen_random_uuid(), station_id uuid not null, node_id uuid, number int not null, day date not null, files int not null, bytes bigint not null, sha256 text not null, previous text, manifest text not null, created_at timestamptz not null default now(), keep_until timestamptz not null, token bytea, stamped_at timestamptz, stamp_error text, copied boolean not null default false, unique (station_id, number));
alter table archive_segments add column seal_id uuid references archive_seals on delete set null, add column keep_until timestamptz;
create index on archive_segments (station_id, ended_at) where seal_id is null;
create table scale_servers (id uuid primary key default gen_random_uuid(), node_id uuid references nodes on delete set null, provider text not null, external_id text, name text not null, status text not null, monthly_cost numeric(12,2) not null, ip text, reason jsonb not null default '{}', error text, created_at timestamptz not null default now(), created_by text, approved_by text, started_at timestamptz, ready_at timestamptz, drain_until timestamptz, removed_at timestamptz);
create table phone_calls (id text primary key, number text, station_id uuid references stations on delete set null, caller text not null default '', started_at timestamptz not null, seconds int not null);
create index on phone_calls (started_at);
create table settlements (id uuid primary key default gen_random_uuid(), partner text not null, month date not null, number text not null unique, amount numeric(14,2) not null, lines jsonb not null, closed_at timestamptz not null default now(), closed_by text not null, paid_on date, reference text not null default '', sent_at timestamptz, unique (partner, month));
`,
  // Recordings of presenters, uploaded and planned episodes, checks of the library.
  `
create index on clips (station_id, point, from_at) where kind='session';
create index on episodes ((data->>'publishAt')) where status='scheduled';
create index on media_files (station_id, sha256);
`,
]

export async function migrate(): Promise<void> {
  await tx(async c => {
    await c.query('select pg_advisory_xact_lock(727001)')
    await c.query('create table if not exists schema_version (version integer not null)')
    const cur = (await c.query('select coalesce(max(version),0) v from schema_version')).rows[0].v as number
    for (let i = cur; i < migrations.length; i++) {
      await c.query(migrations[i]!)
      await c.query('insert into schema_version values ($1)', [i + 1])
    }
  })
}
