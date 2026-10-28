import pg from 'pg';

// Return DATE columns as 'YYYY-MM-DD' strings (no timezone shifting) and NUMERIC as numbers.
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(1700, (v) => parseFloat(v));
pg.types.setTypeParser(20, (v) => parseInt(v, 10));

function ssl(): pg.PoolConfig['ssl'] {
  // Most hosted Postgres needs TLS. Either put sslmode=require in DATABASE_URL or set DATABASE_SSL.
  switch ((process.env.DATABASE_SSL ?? '').toLowerCase()) {
    case 'require':
    case 'true':
      return { rejectUnauthorized: true };
    case 'no-verify':
      return { rejectUnauthorized: false };
    default:
      return undefined;
  }
}

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env and add your Postgres connection string.');
  process.exit(1);
}

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: ssl(), max: 10 });

export const q = <R extends pg.QueryResultRow = any>(text: string, params: unknown[] = []) => pool.query<R>(text, params);

/** Run fn inside a transaction on a dedicated client. */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  username text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  display_name text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
CREATE TABLE IF NOT EXISTS projects (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key text NOT NULL,
  name text NOT NULL,
  color text NOT NULL DEFAULT '#2563eb',
  description text NOT NULL DEFAULT '',
  start_date date,
  target_date date,
  status text NOT NULL DEFAULT 'active',
  baseline jsonb,
  next_num integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS project_members (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  allocation integer NOT NULL DEFAULT 100,
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS members_user_idx ON project_members(user_id);
CREATE TABLE IF NOT EXISTS tasks (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  num integer NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  type text NOT NULL DEFAULT 'Task',
  status text NOT NULL DEFAULT 'todo',
  priority text NOT NULL DEFAULT 'Medium',
  est_days numeric NOT NULL DEFAULT 0,
  est_hours numeric NOT NULL DEFAULT 0,
  progress integer NOT NULL DEFAULT 0,
  scope text NOT NULL DEFAULT 'original',
  blocker text NOT NULL DEFAULT '',
  blocked_since date,
  depends_on uuid[] NOT NULL DEFAULT '{}',
  rank double precision NOT NULL DEFAULT 0,
  assignee_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_on date NOT NULL DEFAULT CURRENT_DATE,
  started_on date,
  done_on date,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tasks_project_idx ON tasks(project_id);
CREATE INDEX IF NOT EXISTS tasks_assignee_idx ON tasks(assignee_id);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS due_on date;
CREATE TABLE IF NOT EXISTS holidays (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date date NOT NULL,
  name text NOT NULL,
  UNIQUE (user_id, date)
);
CREATE TABLE IF NOT EXISTS absences (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  start_date date NOT NULL,
  end_date date NOT NULL,
  hours_off numeric,
  type text NOT NULL,
  note text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS absences_user_idx ON absences(user_id);
CREATE TABLE IF NOT EXISTS time_entries (
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE INDEX IF NOT EXISTS time_user_idx ON time_entries(user_id, started_at);
CREATE INDEX IF NOT EXISTS time_task_idx ON time_entries(task_id);
-- At most one running clock per person.
CREATE UNIQUE INDEX IF NOT EXISTS time_one_running_idx ON time_entries(user_id) WHERE ended_at IS NULL;
-- Per-day tweaks to the Today plan: items skipped for the day, and "do it later" moves.
CREATE TABLE IF NOT EXISTS plan_days (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day date NOT NULL,
  skipped uuid[] NOT NULL DEFAULT '{}',
  moves jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY (user_id, day)
);
-- People who can see everything you're working on (read-only). You add them; either side can remove the link.
CREATE TABLE IF NOT EXISTS user_managers (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  manager_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, manager_id),
  CHECK (user_id <> manager_id)
);
CREATE INDEX IF NOT EXISTS user_managers_manager_idx ON user_managers(manager_id);
-- Items you've pinned to the top of your Today plan.
CREATE TABLE IF NOT EXISTS task_pins (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  pinned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, task_id)
);
CREATE TABLE IF NOT EXISTS snapshots (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  date date NOT NULL,
  forecast_end date,
  remaining_hours numeric NOT NULL,
  total_hours numeric NOT NULL,
  done_hours numeric NOT NULL,
  PRIMARY KEY (project_id, date)
);
`;

/** Idempotent schema setup. The advisory lock stops parallel instances (e.g. Cloud Run scale-out) racing. */
export async function migrate() {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(727274001)');
    await c.query(SCHEMA);
  } finally {
    await c.query('SELECT pg_advisory_unlock(727274001)').catch(() => {});
    c.release();
  }
}
