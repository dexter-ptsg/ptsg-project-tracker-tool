import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { q } from './db.js';
import { DEFAULT_SETTINGS, UK_BANK_HOLIDAYS } from '../src/holidays.js';

export const COOKIE = 'tracker_session';
const SESSION_DAYS = Number(process.env.SESSION_DAYS) || 30;
const DAY_MS = 86400000;

export interface AuthedRequest extends Request {
  user: { id: string; username: string; displayName: string };
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function setCookie(req: Request, res: Response, token: string, maxAgeSec: number) {
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`);
}

export async function startSession(req: Request, res: Response, userId: string) {
  const token = randomBytes(32).toString('base64url');
  await q('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [sha256(token), userId, new Date(Date.now() + SESSION_DAYS * DAY_MS)]);
  setCookie(req, res, token, SESSION_DAYS * 86400);
}

export async function endSession(req: Request, res: Response) {
  const token = readCookie(req, COOKIE);
  if (token) await q('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
  setCookie(req, res, '', 0);
}

/** Attach req.user from the session cookie, or 401. Sessions slide forward when half-used. */
export async function requireUser(req: Request, res: Response, next: NextFunction) {
  try {
    const token = readCookie(req, COOKIE);
    if (!token) return res.status(401).json({ error: 'Not signed in' });
    const hash = sha256(token);
    const { rows } = await q(
      `SELECT u.id, u.username, u.display_name, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [hash],
    );
    if (!rows[0]) return res.status(401).json({ error: 'Session expired' });
    const r = rows[0];
    if (new Date(r.expires_at).getTime() - Date.now() < (SESSION_DAYS / 2) * DAY_MS) {
      await q('UPDATE sessions SET expires_at = $2 WHERE token_hash = $1', [hash, new Date(Date.now() + SESSION_DAYS * DAY_MS)]);
      setCookie(req, res, token, SESSION_DAYS * 86400);
    }
    (req as AuthedRequest).user = { id: r.id, username: r.username, displayName: r.display_name };
    next();
  } catch (e) {
    next(e);
  }
}

/**
 * CSRF guard: state-changing requests must carry a custom header, which a cross-site
 * form/image can't set. Combined with SameSite=Lax cookies this blocks CSRF.
 */
export function requireAjax(req: Request, res: Response, next: NextFunction) {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  if (req.get('x-requested-with') !== 'tracker') return res.status(403).json({ error: 'Missing request header' });
  next();
}

// Tiny in-memory limiter for login/register: 10 attempts per 10 minutes per IP.
const attempts = new Map<string, { n: number; reset: number }>();
export function rateLimit(req: Request, res: Response, next: NextFunction) {
  const key = req.ip ?? 'unknown';
  const now = Date.now();
  const a = attempts.get(key);
  if (!a || a.reset < now) attempts.set(key, { n: 1, reset: now + 10 * 60000 });
  else if (++a.n > 10) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  next();
}

let DUMMY_HASH: string | undefined;

// Plain handles or email addresses (stored lowercase).
export const USERNAME_RE = /^[a-z0-9][a-z0-9._@+-]{2,63}$/;

export async function register(username: string, password: string, displayName: string) {
  const id = randomUUID();
  const hash = await bcrypt.hash(password, 12);
  await q('INSERT INTO users (id, username, password_hash, display_name, settings) VALUES ($1, $2, $3, $4, $5)', [
    id,
    username,
    hash,
    displayName,
    JSON.stringify(DEFAULT_SETTINGS),
  ]);
  for (const h of UK_BANK_HOLIDAYS) {
    await q('INSERT INTO holidays (id, user_id, date, name) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [randomUUID(), id, h.date, h.name]);
  }
  return id;
}

export async function verifyLogin(username: string, password: string): Promise<string | null> {
  const { rows } = await q('SELECT id, password_hash FROM users WHERE username = $1', [username]);
  // Compare against a dummy hash when the user doesn't exist so timing doesn't reveal usernames.
  const hash = rows[0]?.password_hash ?? (DUMMY_HASH ??= await bcrypt.hash('not-a-real-password', 12));
  const ok = await bcrypt.compare(password, hash);
  return ok && rows[0] ? rows[0].id : null;
}

export async function changePassword(userId: string, current: string, next: string): Promise<boolean> {
  const { rows } = await q('SELECT password_hash FROM users WHERE id = $1', [userId]);
  if (!rows[0] || !(await bcrypt.compare(current, rows[0].password_hash))) return false;
  await q('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, await bcrypt.hash(next, 12)]);
  return true;
}

/** Sign out every other device after a password change. */
export async function dropOtherSessions(req: Request, userId: string) {
  const token = readCookie(req, COOKIE);
  await q('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [userId, token ? sha256(token) : '']);
}
