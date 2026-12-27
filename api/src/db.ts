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
