function required(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`Missing environment variable ${name}`)
  return v
}

export const env = {
  databaseUrl: required('DATABASE_URL'),
  /** 32+ random characters. Encrypts stored passwords; losing it means losing them. */
  masterKey: required('ORCA_MASTER_KEY'),
  /** Token of the node running on the same machine. Optional: further nodes enrol with a code. */
  localNodeToken: process.env.ORCA_LOCAL_NODE_TOKEN ?? '',
  /** One-time token for the first-run setup page. */
  setupToken: process.env.ORCA_SETUP_TOKEN ?? '',
  corsOrigins: (process.env.CORS_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean),
  publicUrl: (process.env.PUBLIC_URL ?? 'http://localhost:8080').replace(/\/$/, ''),
  port: Number(process.env.PORT ?? 8080),
  host: process.env.HOST ?? '0.0.0.0',
  dataDir: process.env.ORCA_DATA_DIR ?? '/data',
  /** Written by update.sh. */
  stateDir: process.env.ORCA_STATE_DIR ?? '/state',
  /** Folder for further copies of backups, usually on another machine. */
  backupCopyDir: process.env.ORCA_BACKUP_COPIES ?? '/backup-copy',
  /** Only for tests: advertising files may come from addresses inside the network. */
  allowPrivateAds: process.env.ORCA_ALLOW_PRIVATE_ADS === '1',
  /** test = a second installation for trying things. Nothing is sent out of it. */
  environment: (process.env.ORCA_ENVIRONMENT === 'test' ? 'test' : 'production') as 'test' | 'production',
  testAllow: (process.env.ORCA_TEST_ALLOW ?? '').split(',').map(s => s.trim()).filter(Boolean),
  trustProxy: process.env.TRUST_PROXY === '1',
  /** How the API reaches Icecast on the same machine, for listening in the administration. */
  localNodeHost: process.env.ORCA_NODE_HOST ?? '127.0.0.1',
  /** 0 = the file access over SFTP is off. */
  sftpPort: Number(process.env.ORCA_SFTP_LISTEN ?? 0), sftpPublicPort: Number(process.env.ORCA_SFTP_PORT ?? 2022), sftpOpen: (process.env.ORCA_SFTP_BIND ?? '127.0.0.1') !== '127.0.0.1',
  smtpUrl: process.env.SMTP_URL ?? '',
  mailFrom: process.env.MAIL_FROM ?? '',
  /** Public name of this server, for example stream.example.org. */
  publicHost: process.env.ORCA_DOMAIN ?? '',
}
if (env.masterKey.length < 32) throw new Error('ORCA_MASTER_KEY must have at least 32 characters')
