// A new password for an administrator who cannot sign in. Run on the server by ./reset-password.sh
import { hashPassword, randomPassword } from './crypto.ts'
import { one, pool, q, tx } from './db.ts'

const args = process.argv.slice(2), keep = args.includes('--keep-2fa'), name = args.find(a => !a.startsWith('--')), unknown = args.find(a => a.startsWith('--') && a !== '--keep-2fa')
async function main(): Promise<number> {
  if (unknown) { console.error(`Unknown option ${unknown}`); return 1 }
  if (!name) {
    const l = await q("select username, active, last_login_at, totp_enabled or exists (select 1 from passkeys p where p.user_id=users.id) factor from users where role='admin' order by username")
    if (!l.length) { console.log('There is no administrator yet. Open the administration and use the one-time code from ./install.sh'); return 0 }
    console.log('Administrators:')
    for (const u of l) console.log(`  ${u.username}${u.active ? '' : ' (switched off)'}, last sign-in ${u.last_login_at ? u.last_login_at.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'never'}${u.factor ? ', second factor' : ''}`)
    console.log('\nSet a new password:  ./reset-password.sh NAME')
    return 0
  }
  const u = await one('select * from users where lower(username)=lower($1) or lower(email)=lower($1)', [name])
  if (!u) { console.error(`There is no user ${name}. Without a name the command lists the administrators.`); return 1 }
  const password = randomPassword(14), hash = await hashPassword(password)
  await tx(async c => {
    await c.query('update users set password_hash=$2, must_change_password=true, active=true where id=$1', [u.id, hash])
    // Whoever lost the password has usually lost the phone too. Passkeys stay: they are of no use without the device.
    if (!keep) await c.query("update users set totp_enabled=false, totp_secret=null, recovery_hashes='{}' where id=$1", [u.id])
    await c.query('delete from sessions where user_id=$1', [u.id]); await c.query('delete from password_resets where user_id=$1', [u.id])
    await c.query("insert into audit_log(username,action,target,detail,ip) values (null,'user-password-reset',$1,$2,null)", [u.username, JSON.stringify({ from: 'server', secondFactorKept: keep })])
  })
  console.log(`User:                ${u.username}${u.active ? '' : ' (switched on again)'}\nTemporary password:  ${password}\n\nThe administration asks for a new password after the first sign-in.${keep || !u.totp_enabled ? '' : ' Two-factor authentication is off now, switch it on again in your profile.'}`)
  if (u.role !== 'admin') console.log(`Note: this user is not an administrator (${u.role}).`)
  return 0
}
main().then(c => { process.exitCode = c }, e => { console.error((e as Error).message); process.exitCode = 1 }).finally(() => pool.end())
