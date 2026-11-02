import { randomUUID } from 'node:crypto';
import express, { NextFunction, Request, Response } from 'express';
import type pg from 'pg';
import { q, tx } from './db.js';
import {
  AuthedRequest, changePassword, dropOtherSessions, endSession, rateLimit, register, requireAjax, requireUser, startSession, USERNAME_RE, verifyLogin,
} from './auth.js';
import { DEFAULT_SETTINGS } from '../src/holidays.js';

type Role = 'owner' | 'editor' | 'viewer';

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
const bad = (msg: string) => new HttpError(400, msg);

// ── validation helpers ───────────────────────────────────────────────
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const uuid = (v: unknown, name = 'id') => {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw bad(`Invalid ${name}`);
  return v;
};
const str = (v: unknown, max: number, name: string) => {
  if (typeof v !== 'string') throw bad(`${name} must be text`);
  if (v.length > max) throw bad(`${name} is too long`);
  return v;
};
const num = (v: unknown, name: string, min = -1e12, max = 1e12) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw bad(`Invalid ${name}`);
  return n;
};
const date = (v: unknown, name: string) => {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || !DATE_RE.test(v)) throw bad(`Invalid ${name}`);
  return v;
};
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], name: string): T => {
  if (!allowed.includes(v as T)) throw bad(`Invalid ${name}`);
  return v as T;
};

/** Usernames are case-insensitive; a pasted leading "@" (from "@handle" habits) is ignored. */
const normUser = (v: unknown) => String(v ?? '').trim().replace(/^@+/, '').toLowerCase();

const STATUSES = ['todo', 'doing', 'blocked', 'review', 'done'] as const;
const TYPES = ['Task', 'Feature', 'Bug', 'Change request', 'Support'] as const;
const PRIORITIES = ['Low', 'Medium', 'High', 'Critical'] as const;
const PROJECT_STATUSES = ['active', 'onhold', 'done'] as const;
const ABSENCE_TYPES = ['Annual leave', 'Sick', 'Training', 'Appointment', 'Other'] as const;

// ── row mappers ──────────────────────────────────────────────────────
const taskOut = (r: any) => ({
  id: r.id,
  projectId: r.project_id,
  num: r.num,
  title: r.title,
  description: r.description,
  type: r.type,
  status: r.status,
  priority: r.priority,
  estDays: r.est_days,
  estHours: r.est_hours,
  progress: r.progress,
  scope: r.scope,
  blocker: r.blocker,
  blockedSince: r.blocked_since ?? undefined,
  dependsOn: r.depends_on ?? [],
  rank: r.rank,
  assigneeId: r.assignee_id,
  createdAt: r.created_on,
  startedAt: r.started_on ?? undefined,
  doneAt: r.done_on ?? undefined,
  dueDate: r.due_on ?? undefined,
  updatedAt: r.updated_at,
});

const projectOut = (r: any) => ({
  id: r.id,
  ownerId: r.owner_id,
  key: r.key,
  name: r.name,
  color: r.color,
  description: r.description,
  startDate: r.start_date ?? '',
  targetDate: r.target_date ?? '',
  status: r.status,
  baseline: r.baseline,
  nextNum: r.next_num,
});

// Task fields a client may write → column + validator.
const TASK_FIELDS: Record<string, [string, (v: unknown) => unknown]> = {
  title: ['title', (v) => str(v, 300, 'Title').trim() || (() => { throw bad('Title is required'); })()],
  description: ['description', (v) => str(v, 20000, 'Description')],
  type: ['type', (v) => oneOf(v, TYPES, 'type')],
  status: ['status', (v) => oneOf(v, STATUSES, 'status')],
  priority: ['priority', (v) => oneOf(v, PRIORITIES, 'priority')],
  estDays: ['est_days', (v) => num(v, 'days', 0, 10000)],
  estHours: ['est_hours', (v) => num(v, 'hours', 0, 100000)],
  progress: ['progress', (v) => Math.round(num(v, 'progress', 0, 100))],
  scope: ['scope', (v) => oneOf(v, ['original', 'added'] as const, 'scope')],
  blocker: ['blocker', (v) => str(v, 2000, 'Blocker')],
  blockedSince: ['blocked_since', (v) => date(v, 'blocked date')],
  dependsOn: ['depends_on', (v) => {
    if (!Array.isArray(v) || v.length > 200) throw bad('Invalid dependencies');
    return v.map((x) => uuid(x, 'dependency'));
  }],
  rank: ['rank', (v) => num(v, 'rank')],
  assigneeId: ['assignee_id', (v) => (v == null || v === '' ? null : uuid(v, 'assignee'))],
  startedAt: ['started_on', (v) => date(v, 'start date')],
  doneAt: ['done_on', (v) => date(v, 'done date')],
  createdAt: ['created_on', (v) => date(v, 'created date')],
  dueDate: ['due_on', (v) => date(v, 'due date')],
};

const PROJECT_FIELDS: Record<string, [string, (v: unknown) => unknown]> = {
  key: ['key', (v) => str(v, 8, 'Key').trim().toUpperCase() || 'PRJ'],
  name: ['name', (v) => str(v, 200, 'Name').trim() || (() => { throw bad('Name is required'); })()],
  color: ['color', (v) => (/^#[0-9a-f]{6}$/i.test(String(v)) ? v : '#2563eb')],
  description: ['description', (v) => str(v, 20000, 'Description')],
  startDate: ['start_date', (v) => date(v, 'start date')],
  targetDate: ['target_date', (v) => date(v, 'target date')],
  status: ['status', (v) => oneOf(v, PROJECT_STATUSES, 'status')],
  baseline: ['baseline', (v) => {
    if (v == null) return null;
    const b = v as any;
    return JSON.stringify({ capturedAt: date(b.capturedAt, 'baseline date'), endDate: date(b.endDate, 'baseline end'), totalHours: num(b.totalHours, 'baseline hours', 0) });
  }],
};

function pick(body: any, fields: Record<string, [string, (v: unknown) => unknown]>) {
  const cols: string[] = [];
  const vals: unknown[] = [];
  for (const [k, [col, check]] of Object.entries(fields)) {
    if (body && k in body) {
      cols.push(col);
      vals.push(check(body[k]));
    }
  }
  return { cols, vals };
}

function settingsIn(v: any) {
  const s = { ...DEFAULT_SETTINGS, ...(v ?? {}) };
  return {
    hoursPerDay: num(s.hoursPerDay, 'hours per day', 0.25, 24),
    workDays: Array.isArray(s.workDays) ? [...new Set(s.workDays.map((d: unknown) => num(d, 'work day', 0, 6)))] : DEFAULT_SETTINGS.workDays,
    scheduleMode: oneOf(s.scheduleMode, ['queue', 'allocation'] as const, 'schedule mode'),
    contingency: num(s.contingency, 'contingency', 0, 200),
  };
}

// ── permissions ──────────────────────────────────────────────────────
async function roleOf(db: pg.Pool | pg.PoolClient | null, userId: string, projectId: string): Promise<Role | null> {
  const run = db ? db.query.bind(db) : q;
  const { rows } = await run('SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2', [projectId, userId]);
  return rows[0]?.role ?? null;
}
async function need(userId: string, projectId: string, min: 'viewer' | 'editor' | 'owner', db: pg.PoolClient | null = null) {
  const role = await roleOf(db, userId, projectId);
  const rankOf = { viewer: 1, editor: 2, owner: 3 } as const;
  if (!role) throw new HttpError(404, 'Project not found');
  if (rankOf[role] < rankOf[min]) throw new HttpError(403, min === 'owner' ? 'Only the project owner can do that' : 'You have view-only access to this project');
  return role;
}
async function taskProject(taskId: string): Promise<string> {
  const { rows } = await q('SELECT project_id FROM tasks WHERE id = $1', [taskId]);
  if (!rows[0]) throw new HttpError(404, 'Item not found');
  return rows[0].project_id;
}
/** Assignees must be members of the project. */
async function checkAssignee(projectId: string, assigneeId: unknown, db: pg.PoolClient | null = null) {
  if (assigneeId == null || assigneeId === '') return;
  if (!(await roleOf(db, String(assigneeId), projectId))) throw bad('The assignee is not a member of this project');
}

type H = (req: AuthedRequest, res: Response) => Promise<unknown>;
const h = (fn: H) => (req: Request, res: Response, next: NextFunction) => fn(req as AuthedRequest, res).catch(next);

// ── workspace (everything the client needs in one round trip) ────────
/** The viewer's IANA time zone (for grouping time by local day); anything unknown falls back to UK time. */
function timeZone(v: unknown): string {
  const tz = typeof v === 'string' ? v : '';
  try {
    if (tz && tz.length <= 64) {
      new Intl.DateTimeFormat('en-GB', { timeZone: tz }); // throws on an unknown zone
      return tz;
    }
  } catch { /* invalid zone */ }
  return 'Europe/London';
}

async function workspace(userId: string, tz = 'Europe/London') {
  const me = (await q('SELECT id, username, display_name, settings FROM users WHERE id = $1', [userId])).rows[0];
  const projects = (await q(`SELECT p.*, m.role AS my_role FROM projects p JOIN project_members m ON m.project_id = p.id AND m.user_id = $1 ORDER BY p.created_at`, [userId])).rows;
  const ids = projects.map((p) => p.id);
  const members = (await q(
    `SELECT pm.project_id, pm.user_id, pm.role, pm.allocation, u.username, u.display_name
       FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ANY($1::uuid[])
      ORDER BY (pm.role = 'owner') DESC, u.display_name`,
    [ids],
  )).rows;
  const tasks = (await q('SELECT * FROM tasks WHERE project_id = ANY($1::uuid[])', [ids])).rows;
  const snaps = (await q(
    `SELECT * FROM snapshots WHERE project_id = ANY($1::uuid[]) AND date > CURRENT_DATE - 180 ORDER BY date`,
    [ids],
  )).rows;

  const peopleIds = [...new Set([userId, ...members.map((m) => m.user_id)])];
  const people = (await q('SELECT id, username, display_name, settings FROM users WHERE id = ANY($1::uuid[])', [peopleIds])).rows;
  const holidays = (await q('SELECT * FROM holidays WHERE user_id = ANY($1::uuid[]) ORDER BY date', [peopleIds])).rows;
  const absences = (await q('SELECT * FROM absences WHERE user_id = ANY($1::uuid[]) ORDER BY start_date', [peopleIds])).rows;

  // Collaborators' open work in projects this user can't see: anonymous load only (no titles).
  const extTasks = (await q(
    `SELECT t.id, t.project_id, COALESCE(t.assignee_id, p.owner_id) AS assignee, t.rank, t.est_days, t.est_hours, t.progress
       FROM tasks t JOIN projects p ON p.id = t.project_id
      WHERE t.status <> 'done' AND p.status = 'active' AND NOT (t.project_id = ANY($1::uuid[]))
        AND COALESCE(t.assignee_id, p.owner_id) = ANY($2::uuid[])`,
    [ids, peopleIds],
  )).rows;
  const extIds = [...new Set(extTasks.map((t) => t.project_id))];
  const extProjects = (await q(
    `SELECT p.id, p.start_date, pm.user_id, pm.allocation FROM projects p
       JOIN project_members pm ON pm.project_id = p.id WHERE p.id = ANY($1::uuid[])`,
    [extIds],
  )).rows;

  // Time tracking: my recent entries, collaborators' recent sessions, totals per item (mine vs everyone), and who's clocked in right now.
  const taskIds = tasks.map((t) => t.id);
  const entries = (await q(
    `SELECT id, task_id, started_at, ended_at FROM time_entries
      WHERE user_id = $1 AND task_id = ANY($2::uuid[]) AND (started_at > now() - interval '60 days' OR ended_at IS NULL)
      ORDER BY started_at`,
    [userId, taskIds],
  )).rows;
  const others = (await q(
    `SELECT task_id, user_id, started_at, ended_at FROM time_entries
      WHERE user_id <> $1 AND task_id = ANY($2::uuid[]) AND (started_at > now() - interval '60 days' OR ended_at IS NULL)
      ORDER BY started_at`,
    [userId, taskIds],
  )).rows;
  const totals = (await q(
    `SELECT task_id, (user_id = $1) AS mine, SUM(EXTRACT(EPOCH FROM (ended_at - started_at)))::float AS secs
       FROM time_entries WHERE task_id = ANY($2::uuid[]) AND ended_at IS NOT NULL GROUP BY task_id, (user_id = $1)`,
    [userId, taskIds],
  )).rows;
  const running = (await q('SELECT task_id, user_id, started_at FROM time_entries WHERE ended_at IS NULL AND task_id = ANY($1::uuid[])', [taskIds])).rows;
  // Everyone's completed time per item per local day, for the timeline's worked-days track.
  const workedRows = (await q(
    `SELECT task_id, to_char((started_at AT TIME ZONE $2)::date, 'YYYY-MM-DD') AS day,
            SUM(EXTRACT(EPOCH FROM (ended_at - started_at)))::float AS secs
       FROM time_entries WHERE task_id = ANY($1::uuid[]) AND ended_at IS NOT NULL GROUP BY 1, 2`,
    [taskIds, tz],
  )).rows;
  const worked: Record<string, Record<string, number>> = {};
  for (const w of workedRows) (worked[w.task_id] ??= {})[w.day] = w.secs;
  // Recent days only: the client picks the one that is "today" in its own time zone.
  const planDays = (await q(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, skipped, moves FROM plan_days WHERE user_id = $1 AND day >= CURRENT_DATE - 2`,
    [userId],
  )).rows;
  // Pinned items, oldest pin first (only ones you can still see).
  const pins = (await q(
    `SELECT tp.task_id FROM task_pins tp JOIN tasks t ON t.id = tp.task_id JOIN project_members pm ON pm.project_id = t.project_id AND pm.user_id = tp.user_id
     WHERE tp.user_id = $1 ORDER BY tp.pinned_at, tp.task_id`,
    [userId],
  )).rows.map((r) => r.task_id as string);
  // Your managers (they see your work) and the people who made you their manager.
  const managers = (await q(
    `SELECT u.id, u.username, u.display_name FROM user_managers um JOIN users u ON u.id = um.manager_id WHERE um.user_id = $1 ORDER BY um.created_at`,
    [userId],
  )).rows;
  const reports = (await q(
    `SELECT u.id, u.username, u.display_name FROM user_managers um JOIN users u ON u.id = um.user_id WHERE um.manager_id = $1 ORDER BY u.display_name`,
    [userId],
  )).rows;
  const personOut = (u: { id: string; username: string; display_name: string }) => ({ id: u.id, username: u.username, displayName: u.display_name });
  const totalsOut: Record<string, { mine: number; all: number }> = {};
  for (const t of totals) {
    const x = (totalsOut[t.task_id] ??= { mine: 0, all: 0 });
    x.all += t.secs;
    if (t.mine) x.mine += t.secs;
  }

  const calendarOf = (uid: string) => ({
    holidays: holidays.filter((x) => x.user_id === uid).map((x) => ({ id: x.id, date: x.date, name: x.name })),
    absences: absences.filter((x) => x.user_id === uid).map((x) => ({
      id: x.id, start: x.start_date, end: x.end_date, hoursOff: x.hours_off, type: x.type, note: x.note,
    })),
  });
  const mine = calendarOf(userId);
  return {
    me: { id: me.id, username: me.username, displayName: me.display_name },
    settings: { ...DEFAULT_SETTINGS, ...me.settings },
    holidays: mine.holidays,
    absences: mine.absences,
    people: people.map((p) => ({
      id: p.id, username: p.username, displayName: p.display_name, settings: { ...DEFAULT_SETTINGS, ...p.settings }, ...calendarOf(p.id),
    })),
    projects: projects.map((p) => ({
      ...projectOut(p),
      myRole: p.my_role,
      members: members.filter((m) => m.project_id === p.id).map((m) => ({
        userId: m.user_id, username: m.username, displayName: m.display_name, role: m.role, allocation: m.allocation,
      })),
      snapshots: snaps.filter((s) => s.project_id === p.id).map((s) => ({
        date: s.date, forecastEnd: s.forecast_end, remainingHours: s.remaining_hours, totalHours: s.total_hours, doneHours: s.done_hours,
      })),
    })),
    tasks: tasks.map(taskOut),
    planDays: planDays.map((d) => ({ date: d.day, skipped: d.skipped, moves: d.moves })),
    pins,
    managers: managers.map(personOut),
    reports: reports.map(personOut),
    time: {
      entries: entries.map((e) => ({ id: e.id, taskId: e.task_id, start: e.started_at, end: e.ended_at })),
      totals: totalsOut,
      worked,
      others: others.map((e) => ({ taskId: e.task_id, userId: e.user_id, start: e.started_at, end: e.ended_at })),
      running: running.map((r) => ({ taskId: r.task_id, userId: r.user_id, start: r.started_at })),
    },
    external: {
      projects: extIds.map((id) => {
        const rows = extProjects.filter((r) => r.id === id);
        return { id, startDate: rows[0]?.start_date ?? '', allocations: Object.fromEntries(rows.map((r) => [r.user_id, r.allocation])) };
      }),
      tasks: extTasks.map((t) => ({
        id: t.id, projectId: t.project_id, assigneeId: t.assignee, rank: t.rank, estDays: t.est_days, estHours: t.est_hours, progress: t.progress,
      })),
    },
  };
}

// ── insert helpers (shared by single create and bulk import) ─────────
async function insertProject(c: pg.PoolClient, ownerId: string, body: any) {
  const id = body.id ? uuid(body.id) : randomUUID();
  const { cols, vals } = pick({ status: 'active', ...body }, PROJECT_FIELDS);
  if (!cols.includes('name')) throw bad('Name is required');
  if (!cols.includes('key')) {
    cols.push('key');
    vals.push('PRJ');
  }
  const ph = vals.map((_, i) => `$${i + 3}`).join(', ');
  await c.query(`INSERT INTO projects (id, owner_id, ${cols.join(', ')}) VALUES ($1, $2, ${ph})`, [id, ownerId, ...vals]);
  const allocation = body.allocation != null ? Math.round(num(body.allocation, 'allocation', 0, 100)) : 100;
  await c.query(`INSERT INTO project_members (project_id, user_id, role, allocation) VALUES ($1, $2, 'owner', $3)`, [id, ownerId, allocation]);
  return id;
}

async function insertTask(c: pg.PoolClient, userId: string, body: any) {
  const projectId = uuid(body.projectId, 'project');
  await need(userId, projectId, 'editor', c);
  await checkAssignee(projectId, body.assigneeId, c);
  const id = body.id ? uuid(body.id) : randomUUID();
  const { cols, vals } = pick(body, TASK_FIELDS);
  if (!cols.includes('title')) throw bad('Title is required');
  const numRow = (await c.query('UPDATE projects SET next_num = next_num + 1, updated_at = now() WHERE id = $1 RETURNING next_num - 1 AS num', [projectId])).rows[0];
  const ph = vals.map((_, i) => `$${i + 5}`).join(', ');
  const { rows } = await c.query(
    `INSERT INTO tasks (id, project_id, num, created_by${cols.length ? ', ' + cols.join(', ') : ''}) VALUES ($1, $2, $3, $4${cols.length ? ', ' + ph : ''}) RETURNING *`,
    [id, projectId, numRow.num, userId, ...vals],
  );
  return rows[0];
}

// ── router ───────────────────────────────────────────────────────────
export function api() {
  const r = express.Router();
  r.use(express.json({ limit: '5mb' }));
  r.use(requireAjax);

  // auth
  const signupOpen = (process.env.ALLOW_SIGNUP ?? 'true').toLowerCase() !== 'false';
  r.get('/auth/config', (_req, res) => res.json({ signupOpen }));
  r.post('/auth/register', rateLimit, h(async (req, res) => {
    if (!signupOpen) throw new HttpError(403, 'Sign-up is disabled on this server');
    const username = normUser(req.body?.username);
    const password = String(req.body?.password ?? '');
    const displayName = str(req.body?.displayName ?? '', 80, 'Name').trim() || username;
    if (!USERNAME_RE.test(username)) throw bad('Username: 3–64 characters — letters, numbers and . _ - @ + (an email address works)');
    if (password.length < 8) throw bad('Password must be at least 8 characters');
    if ((await q('SELECT 1 FROM users WHERE username = $1', [username])).rows[0]) throw new HttpError(409, 'That username is taken');
    const id = await register(username, password, displayName);
    await startSession(req, res, id);
    res.json({ ok: true });
  }));
  r.post('/auth/login', rateLimit, h(async (req, res) => {
    const id = await verifyLogin(normUser(req.body?.username), String(req.body?.password ?? ''));
    if (!id) throw new HttpError(401, 'Wrong username or password');
    await startSession(req, res, id);
    res.json({ ok: true });
  }));
  r.post('/auth/logout', h(async (req, res) => {
    await endSession(req, res);
    res.json({ ok: true });
  }));

  r.use(requireUser);

  r.get('/auth/me', h(async (req, res) => res.json(req.user)));
  r.get('/workspace', h(async (req, res) => res.json(await workspace(req.user.id, timeZone(req.query.tz)))));

  // Managers: you add someone who can then see everything you're working on (read-only).
  r.post('/managers', h(async (req, res) => {
    const username = normUser(req.body?.username);
    const u = (await q('SELECT id FROM users WHERE username = $1', [username])).rows[0];
    if (!u) throw new HttpError(404, `No user called "${username}". They need to create an account first.`);
    if (u.id === req.user.id) throw bad("You can't be your own manager");
    await q('INSERT INTO user_managers (user_id, manager_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.user.id, u.id]);
    res.json({ ok: true });
  }));
  r.delete('/managers/:id', h(async (req, res) => {
    await q('DELETE FROM user_managers WHERE user_id = $1 AND manager_id = $2', [req.user.id, uuid(req.params.id)]);
    res.json({ ok: true });
  }));
  // A manager can stop seeing someone too.
  r.delete('/reports/:id', h(async (req, res) => {
    await q('DELETE FROM user_managers WHERE user_id = $2 AND manager_id = $1', [req.user.id, uuid(req.params.id)]);
    res.json({ ok: true });
  }));
  // Everything a person you manage is working on: their own workspace, read-only.
  r.get('/reports/:id/workspace', h(async (req, res) => {
    const id = uuid(req.params.id);
    const ok = (await q('SELECT 1 FROM user_managers WHERE user_id = $1 AND manager_id = $2', [id, req.user.id])).rowCount;
    if (!ok) throw new HttpError(404, 'Not found');
    res.json(await workspace(id, timeZone(req.query.tz)));
  }));

  // account
  r.patch('/me', h(async (req, res) => {
    if (req.body?.displayName != null) await q('UPDATE users SET display_name = $2 WHERE id = $1', [req.user.id, str(req.body.displayName, 80, 'Name').trim() || req.user.username]);
    if (req.body?.settings != null) await q('UPDATE users SET settings = $2 WHERE id = $1', [req.user.id, JSON.stringify(settingsIn(req.body.settings))]);
    res.json({ ok: true });
  }));
  r.post('/me/password', h(async (req, res) => {
    const next = String(req.body?.next ?? '');
    if (next.length < 8) throw bad('New password must be at least 8 characters');
    if (!(await changePassword(req.user.id, String(req.body?.current ?? ''), next))) throw new HttpError(400, 'Current password is wrong');
    await dropOtherSessions(req, req.user.id);
    res.json({ ok: true });
  }));
  r.get('/users/lookup', h(async (req, res) => {
    const username = normUser(req.query.username);
    const u = (await q('SELECT id, username, display_name FROM users WHERE username = $1', [username])).rows[0];
    if (!u) throw new HttpError(404, `No user called "${username}"`);
    res.json({ id: u.id, username: u.username, displayName: u.display_name });
  }));

  // projects
  r.post('/projects', h(async (req, res) => {
    const id = await tx((c) => insertProject(c, req.user.id, req.body));
    res.json({ id });
  }));
  r.patch('/projects/:id', h(async (req, res) => {
    const id = uuid(req.params.id);
    await need(req.user.id, id, 'editor');
    const { cols, vals } = pick(req.body, PROJECT_FIELDS);
    if (cols.length) {
      const set = cols.map((c, i) => `${c} = $${i + 2}`).join(', ');
      await q(`UPDATE projects SET ${set}, updated_at = now() WHERE id = $1`, [id, ...vals]);
    }
    res.json({ ok: true });
  }));
  r.delete('/projects/:id', h(async (req, res) => {
    const id = uuid(req.params.id);
    await need(req.user.id, id, 'owner');
    await q('DELETE FROM projects WHERE id = $1', [id]);
    res.json({ ok: true });
  }));
  r.post('/projects/:id/snapshots', h(async (req, res) => {
    const id = uuid(req.params.id);
    await need(req.user.id, id, 'viewer');
    const b = req.body ?? {};
    await q(
      `INSERT INTO snapshots (project_id, date, forecast_end, remaining_hours, total_hours, done_hours) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (project_id, date) DO UPDATE SET forecast_end = EXCLUDED.forecast_end, remaining_hours = EXCLUDED.remaining_hours,
         total_hours = EXCLUDED.total_hours, done_hours = EXCLUDED.done_hours`,
      [id, date(b.date, 'date'), date(b.forecastEnd, 'forecast'), num(b.remainingHours, 'remaining', 0), num(b.totalHours, 'total', 0), num(b.doneHours, 'done', 0)],
    );
    res.json({ ok: true });
  }));

  // sharing
  r.post('/projects/:id/members', h(async (req, res) => {
    const id = uuid(req.params.id);
    await need(req.user.id, id, 'owner');
    const role = oneOf(req.body?.role ?? 'editor', ['editor', 'viewer'] as const, 'role');
    const username = normUser(req.body?.username);
    const u = (await q('SELECT id FROM users WHERE username = $1', [username])).rows[0];
    if (!u) throw new HttpError(404, `No user called "${username}". They need to create an account first.`);
    await q(
      `INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (project_id, user_id) DO UPDATE SET role = CASE WHEN project_members.role = 'owner' THEN 'owner' ELSE EXCLUDED.role END`,
      [id, u.id, role],
    );
    res.json({ ok: true });
  }));
  r.patch('/projects/:id/members/:userId', h(async (req, res) => {
    const id = uuid(req.params.id);
    const target = uuid(req.params.userId, 'user');
    const myRole = await need(req.user.id, id, 'viewer');
    const targetRole = await roleOf(null, target, id);
    if (!targetRole) throw new HttpError(404, 'Not a member');
    if (req.body?.allocation != null) {
      if (myRole !== 'owner' && target !== req.user.id) throw new HttpError(403, 'Only the owner can change other people’s allocation');
      await q('UPDATE project_members SET allocation = $3 WHERE project_id = $1 AND user_id = $2', [id, target, Math.round(num(req.body.allocation, 'allocation', 0, 100))]);
    }
    if (req.body?.role != null) {
      if (myRole !== 'owner') throw new HttpError(403, 'Only the owner can change roles');
      if (targetRole === 'owner') throw bad('The owner’s role can’t be changed');
      await q('UPDATE project_members SET role = $3 WHERE project_id = $1 AND user_id = $2', [id, target, oneOf(req.body.role, ['editor', 'viewer'] as const, 'role')]);
    }
    res.json({ ok: true });
  }));
  r.delete('/projects/:id/members/:userId', h(async (req, res) => {
    const id = uuid(req.params.id);
    const target = uuid(req.params.userId, 'user');
    const myRole = await need(req.user.id, id, 'viewer');
    if (myRole !== 'owner' && target !== req.user.id) throw new HttpError(403, 'Only the owner can remove people');
    if ((await roleOf(null, target, id)) === 'owner') throw bad('The owner can’t be removed — delete the project instead');
    await tx(async (c) => {
      await c.query('UPDATE tasks SET assignee_id = NULL WHERE project_id = $1 AND assignee_id = $2', [id, target]);
      await c.query('DELETE FROM project_members WHERE project_id = $1 AND user_id = $2', [id, target]);
    });
    res.json({ ok: true });
  }));

  // tasks
  r.post('/tasks', h(async (req, res) => {
    const row = await tx((c) => insertTask(c, req.user.id, req.body));
    res.json(taskOut(row));
  }));
  r.patch('/tasks/:id', h(async (req, res) => {
    const id = uuid(req.params.id);
    const projectId = await taskProject(id);
    await need(req.user.id, projectId, 'editor');
    const row = await tx(async (c) => {
      const { cols, vals } = pick(req.body, TASK_FIELDS);
      let target = projectId;
      if (req.body?.projectId && req.body.projectId !== projectId) {
        target = uuid(req.body.projectId, 'project');
        await need(req.user.id, target, 'editor', c);
        const n = (await c.query('UPDATE projects SET next_num = next_num + 1 WHERE id = $1 RETURNING next_num - 1 AS num', [target])).rows[0];
        cols.push('project_id', 'num');
        vals.push(target, n.num);
      }
      if ('assigneeId' in (req.body ?? {})) await checkAssignee(target, req.body.assigneeId, c);
      const set = cols.map((col, i) => `${col} = $${i + 2}`).join(', ');
      const { rows } = await c.query(`UPDATE tasks SET ${set ? set + ', ' : ''}updated_at = now() WHERE id = $1 RETURNING *`, [id, ...vals]);
      return rows[0];
    });
    res.json(taskOut(row));
  }));
  r.delete('/tasks/:id', h(async (req, res) => {
    const id = uuid(req.params.id);
    await need(req.user.id, await taskProject(id), 'editor');
    await tx(async (c) => {
      await c.query('DELETE FROM tasks WHERE id = $1', [id]);
      await c.query('UPDATE tasks SET depends_on = array_remove(depends_on, $1::uuid) WHERE $1::uuid = ANY(depends_on)', [id]);
    });
    res.json({ ok: true });
  }));

  // time tracking — one running clock per person (enforced by a partial unique index)
  // Client timestamps keep the on-screen clock consistent; anything >10 min off server time is replaced.
  const clientTime = (v: unknown) => {
    const t = Date.parse(String(v ?? ''));
    return Number.isFinite(t) && Math.abs(t - Date.now()) < 10 * 60000 ? new Date(t) : new Date();
  };
  r.post('/timer/start', h(async (req, res) => {
    const taskId = uuid(req.body?.taskId, 'item');
    const id = req.body?.id ? uuid(req.body.id) : randomUUID();
    await need(req.user.id, await taskProject(taskId), 'editor');
    const at = clientTime(req.body?.startedAt);
    await tx(async (c) => {
      await c.query('UPDATE time_entries SET ended_at = GREATEST(started_at, $2) WHERE user_id = $1 AND ended_at IS NULL', [req.user.id, at]);
      await c.query('INSERT INTO time_entries (id, task_id, user_id, started_at) VALUES ($1, $2, $3, $4)', [id, taskId, req.user.id, at]);
    });
    res.json({ id, startedAt: at });
  }));
  r.post('/timer/stop', h(async (req, res) => {
    const { rows } = await q(
      'UPDATE time_entries SET ended_at = GREATEST(started_at, $2) WHERE user_id = $1 AND ended_at IS NULL RETURNING id, task_id, started_at, ended_at',
      [req.user.id, clientTime(req.body?.endedAt)],
    );
    res.json({ stopped: rows[0] ? { id: rows[0].id, taskId: rows[0].task_id, start: rows[0].started_at, end: rows[0].ended_at } : null });
  }));
  // Pin / unpin an item to the top of your Today plan (anyone who can see it).
  r.put('/pins/:taskId', h(async (req, res) => {
    const taskId = uuid(req.params.taskId, 'item');
    await need(req.user.id, await taskProject(taskId), 'viewer');
    await q('INSERT INTO task_pins (user_id, task_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.user.id, taskId]);
    res.json({ ok: true });
  }));
  r.delete('/pins/:taskId', h(async (req, res) => {
    await q('DELETE FROM task_pins WHERE user_id = $1 AND task_id = $2', [req.user.id, uuid(req.params.taskId, 'item')]);
    res.json({ ok: true });
  }));
  // Today plan tweaks for one day (the whole day's state; last write wins).
  r.put('/plan-days/:day', h(async (req, res) => {
    const day = date(req.params.day, 'day') ?? (() => { throw bad('Day is required'); })();
    const list = (v: unknown) => (Array.isArray(v) && v.length <= 500 ? v : (() => { throw bad('Invalid plan'); })());
    const skipped = list(req.body?.skipped).map((x) => uuid(x, 'item'));
    const moves = list(req.body?.moves).map((m: any) => ({ id: uuid(m?.id, 'item'), after: uuid(m?.after, 'item') }));
    await q(
      `INSERT INTO plan_days (user_id, day, skipped, moves) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, day) DO UPDATE SET skipped = EXCLUDED.skipped, moves = EXCLUDED.moves`,
      [req.user.id, day, skipped, JSON.stringify(moves)],
    );
    res.json({ ok: true });
  }));
  // Correct a session's times, e.g. one left running by mistake. `end: null` keeps a running session running.
  r.patch('/time-entries/:id', h(async (req, res) => {
    const id = uuid(req.params.id);
    const when = (v: unknown, label: string) => {
      const t = Date.parse(String(v ?? ''));
      if (!Number.isFinite(t)) throw bad(`${label} time is invalid`);
      if (t > Date.now() + 60000) throw bad(`${label} time can't be in the future`);
      return new Date(t);
    };
    const start = when(req.body?.start, 'Start');
    const end = req.body?.end == null ? null : when(req.body.end, 'End');
    if (end && end <= start) throw bad('The end has to be after the start');
    await tx(async (c) => {
      const { rows } = await c.query('SELECT ended_at FROM time_entries WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, req.user.id]);
      if (!rows[0]) throw new HttpError(404, 'Session not found');
      if (!end && rows[0].ended_at) throw bad('A finished session needs an end time');
      const clash = await c.query(
        `SELECT 1 FROM time_entries WHERE user_id = $1 AND id <> $2
           AND started_at < COALESCE($4::timestamptz, 'infinity') AND COALESCE(ended_at, now()) > $3 LIMIT 1`,
        [req.user.id, id, start, end],
      );
      if (clash.rows.length) throw bad('That overlaps another of your sessions');
      await c.query('UPDATE time_entries SET started_at = $3, ended_at = $4 WHERE id = $1 AND user_id = $2', [id, req.user.id, start, end]);
    });
    res.json({ ok: true });
  }));
  r.delete('/time-entries/:id', h(async (req, res) => {
    await q('DELETE FROM time_entries WHERE id = $1 AND user_id = $2', [uuid(req.params.id), req.user.id]);
    res.json({ ok: true });
  }));

  // personal calendar
  r.post('/holidays', h(async (req, res) => {
    const list = Array.isArray(req.body) ? req.body : [req.body];
    for (const x of list.slice(0, 500)) {
      await q('INSERT INTO holidays (id, user_id, date, name) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id, date) DO NOTHING', [
        x.id ? uuid(x.id) : randomUUID(), req.user.id, date(x.date, 'date') ?? (() => { throw bad('Date is required'); })(), str(x.name ?? 'Holiday', 120, 'Name'),
      ]);
    }
    res.json({ ok: true });
  }));
  r.delete('/holidays/:id', h(async (req, res) => {
    await q('DELETE FROM holidays WHERE id = $1 AND user_id = $2', [uuid(req.params.id), req.user.id]);
    res.json({ ok: true });
  }));
  r.post('/absences', h(async (req, res) => {
    const b = req.body ?? {};
    const start = date(b.start, 'start') ?? (() => { throw bad('Start date is required'); })();
    const end = date(b.end, 'end') ?? start;
    if (end < start) throw bad('End is before start');
    await q('INSERT INTO absences (id, user_id, start_date, end_date, hours_off, type, note) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
      b.id ? uuid(b.id) : randomUUID(), req.user.id, start, end, b.hoursOff == null ? null : num(b.hoursOff, 'hours off', 0, 24),
      oneOf(b.type, ABSENCE_TYPES, 'type'), str(b.note ?? '', 500, 'Note'),
    ]);
    res.json({ ok: true });
  }));
  r.delete('/absences/:id', h(async (req, res) => {
    await q('DELETE FROM absences WHERE id = $1 AND user_id = $2', [uuid(req.params.id), req.user.id]);
    res.json({ ok: true });
  }));

  // bulk import (CSV / backup / sample data): new projects owned by me + tasks + my calendar entries
  r.post('/bulk', h(async (req, res) => {
    const b = req.body ?? {};
    const projects: any[] = Array.isArray(b.projects) ? b.projects.slice(0, 200) : [];
    const tasks: any[] = Array.isArray(b.tasks) ? b.tasks.slice(0, 5000) : [];
    await tx(async (c) => {
      for (const p of projects) await insertProject(c, req.user.id, p);
      for (const t of [...tasks].sort((a, z) => (a.num ?? 0) - (z.num ?? 0))) {
        // Dependencies may point at tasks later in the list, so insert without them first.
        await insertTask(c, req.user.id, { ...t, dependsOn: [] });
      }
      for (const t of tasks) {
        if (Array.isArray(t.dependsOn) && t.dependsOn.length) {
          await c.query('UPDATE tasks SET depends_on = $2 WHERE id = $1', [uuid(t.id), t.dependsOn.map((x: unknown) => uuid(x, 'dependency'))]);
        }
      }
      for (const x of Array.isArray(b.holidays) ? b.holidays.slice(0, 500) : []) {
        await c.query('INSERT INTO holidays (id, user_id, date, name) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id, date) DO NOTHING', [
          randomUUID(), req.user.id, date(x.date, 'date'), str(x.name ?? 'Holiday', 120, 'Name'),
        ]);
      }
      for (const a of Array.isArray(b.absences) ? b.absences.slice(0, 500) : []) {
        await c.query('INSERT INTO absences (id, user_id, start_date, end_date, hours_off, type, note) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
          randomUUID(), req.user.id, date(a.start, 'start'), date(a.end, 'end') ?? date(a.start, 'start'),
          a.hoursOff == null ? null : num(a.hoursOff, 'hours off', 0, 24), oneOf(a.type, ABSENCE_TYPES, 'type'), str(a.note ?? '', 500, 'Note'),
        ]);
      }
    });
    res.json({ ok: true, projects: projects.length, tasks: tasks.length });
  }));

  r.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  return r;
}
