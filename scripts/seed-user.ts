// Create an account, or reset its password if it already exists. Uses DATABASE_URL from .env.
//
//   SEED_PASSWORD='…' npx tsx scripts/seed-user.ts <username> ["Display Name"]
//
// The password is taken from the environment so it never lands in a file or shell script.
import bcrypt from 'bcryptjs';

try {
  process.loadEnvFile?.();
} catch {
  /* rely on real environment */
}
const { migrate, pool, q } = await import('../server/db.js');
const { register, USERNAME_RE } = await import('../server/auth.js');

const username = (process.argv[2] ?? '').trim().replace(/^@+/, '').toLowerCase();
const displayName = (process.argv[3] ?? '').trim();
const password = process.env.SEED_PASSWORD ?? '';
if (!USERNAME_RE.test(username)) throw new Error('Invalid username (3–64 chars: letters, numbers, . _ - @ +)');
if (password.length < 8) throw new Error('Set SEED_PASSWORD (at least 8 characters)');

await migrate();
const existing = (await q('SELECT id FROM users WHERE username = $1', [username])).rows[0];
if (existing) {
  await q('UPDATE users SET password_hash = $2 WHERE id = $1', [existing.id, await bcrypt.hash(password, 12)]);
  if (displayName) await q('UPDATE users SET display_name = $2 WHERE id = $1', [existing.id, displayName]);
  await q('DELETE FROM sessions WHERE user_id = $1', [existing.id]);
  console.log(`Updated password for ${username} (other sessions signed out).`);
} else {
  await register(username, password, displayName || username);
  console.log(`Created ${username}.`);
}
await pool.end();
