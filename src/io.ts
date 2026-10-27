import type { AppData, Priority, Status, TaskType } from './types';
import { PRIORITIES, STATUS_LABEL, TASK_TYPES } from './types';
import type { Forecast } from './forecast';
import { PROJECT_COLORS, TASK_DEFAULTS } from './seed';
import { personName, taskKey } from './store';
import { uuid } from './api';

export function download(filename: string, text: string, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

const csvCell = (v: unknown) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function exportCSV(data: AppData, forecast: Forecast): string {
  const header = ['Key', 'Project', 'Title', 'Type', 'Status', 'Priority', 'Scope', 'Assignee', 'Est days', 'Est hours', 'Total hours',
    'Progress %', 'Remaining hours', 'Forecast start', 'Forecast end', 'Blocker', 'Due', 'Created', 'Started', 'Done', 'Description'];
  const rows = [...data.tasks]
    .sort((a, b) => a.rank - b.rank)
    .map((t) => {
      const p = data.projects.find((x) => x.id === t.projectId);
      const f = forecast.tasks[t.id];
      return [taskKey(t, data), p?.name, t.title, t.type, STATUS_LABEL[t.status], t.priority, t.scope, personName(data, f?.who), t.estDays, t.estHours,
        f?.hours.toFixed(2), t.progress, f?.remaining.toFixed(2), f?.start, f?.end, t.blocker, t.dueDate, t.createdAt, t.startedAt, t.doneAt, t.description];
    });
  return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
}

/** Everything you own or can see, in a form `backupToBulk` can re-import. */
export function exportBackup(data: AppData) {
  return {
    format: 'ptsg-tracker-backup',
    version: 2,
    exportedAt: new Date().toISOString(),
    settings: data.settings,
    holidays: data.holidays,
    absences: data.absences,
    projects: data.projects.map(({ members: _m, snapshots: _s, myRole: _r, ...p }) => p),
    tasks: data.tasks,
  };
}

/**
 * Turn a backup (this app's export, or the old browser-only format) into a bulk-import payload.
 * IDs are regenerated so restoring never collides with what's already on the server.
 */
export function backupToBulk(raw: any, startRank: number) {
  if (!raw || !Array.isArray(raw.projects) || !Array.isArray(raw.tasks)) throw new Error('That file is not a tracker backup.');
  const pid = new Map<string, string>(raw.projects.map((p: any) => [p.id, uuid()]));
  const tid = new Map<string, string>(raw.tasks.map((t: any) => [t.id, uuid()]));
  const projects = raw.projects.map((p: any) => ({
    id: pid.get(p.id), key: p.key, name: p.name, color: p.color, description: p.description ?? '', startDate: p.startDate || null,
    targetDate: p.targetDate || null, status: p.status ?? 'active', baseline: p.baseline ?? null, allocation: p.allocation,
  }));
  const tasks = [...raw.tasks]
    .filter((t: any) => pid.has(t.projectId))
    .sort((a: any, b: any) => a.rank - b.rank)
    .map((t: any, i: number) => ({
      ...TASK_DEFAULTS,
      ...t,
      id: tid.get(t.id),
      projectId: pid.get(t.projectId),
      assigneeId: null,
      rank: startRank + i + 1,
      dependsOn: (t.dependsOn ?? []).map((d: string) => tid.get(d)).filter(Boolean),
      blockedSince: t.blockedSince ?? null,
      doneAt: t.doneAt ?? null,
      startedAt: t.startedAt ?? null,
    }));
  return { projects, tasks, holidays: raw.holidays ?? [], absences: raw.absences ?? [] };
}

function parseCSV(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (c !== '\r') cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows.filter((r) => r.some((c) => c.trim()));
}

const ALIASES: Record<string, string[]> = {
  project: ['project', 'project name'],
  title: ['title', 'task', 'item', 'work item', 'summary', 'name'],
  type: ['type', 'item type', 'work item type'],
  status: ['status', 'state'],
  priority: ['priority'],
  days: ['est days', 'estimate days', 'estimated days', 'days', 'effort days', 'effort (days)'],
  hours: ['est hours', 'estimate hours', 'estimated hours', 'hours', 'effort hours', 'effort (hours)'],
  progress: ['progress', 'progress %', '% complete', 'percent complete', 'complete %', '% done'],
  scope: ['scope'],
  blocker: ['blocker', 'blockers', 'blocked by', 'issue', 'issues'],
  description: ['description', 'notes', 'comments'],
};

function mapStatus(s: string): Status {
  const v = s.trim().toLowerCase();
  if (/done|complete|closed|finished/.test(v)) return 'done';
  if (/block|hold/.test(v)) return 'blocked';
  if (/review|test|qa|uat/.test(v)) return 'review';
  if (/progress|doing|wip|started|active/.test(v)) return 'doing';
  return 'todo';
}

const num = (s: string | undefined) => {
  const n = parseFloat((s ?? '').replace('%', ''));
  return Number.isFinite(n) ? n : 0;
};

/**
 * Rows from a CSV saved out of Excel → bulk-import payload. Header names are matched loosely
 * (see ALIASES); project names you can edit are reused, unknown ones become new projects.
 */
export function importCSV(text: string, data: AppData, today: string, fallbackProjectId: string | null, canEdit: (id: string) => boolean) {
  const rows = parseCSV(text.replace(/^﻿/, ''));
  if (rows.length < 2) throw new Error('The CSV needs a header row and at least one data row.');
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col: Record<string, number> = {};
  for (const [field, names] of Object.entries(ALIASES)) {
    const i = header.findIndex((h) => names.includes(h));
    if (i >= 0) col[field] = i;
  }
  if (col.title === undefined) throw new Error(`Couldn't find a title column. Expected one of: ${ALIASES.title.join(', ')}.`);

  const editable = data.projects.filter((p) => canEdit(p.id));
  const created: { id: string; name: string; key: string; color: string; startDate: string }[] = [];
  const projectFor = (name: string): string => {
    const n = name.trim().toLowerCase();
    const existing = n
      ? editable.find((x) => x.name.toLowerCase() === n || x.key.toLowerCase() === n)
      : editable.find((x) => x.id === fallbackProjectId);
    if (existing) return existing.id;
    const label = name.trim() || 'Imported';
    let p = created.find((x) => x.name.toLowerCase() === label.toLowerCase());
    if (!p) {
      p = {
        id: uuid(), name: label, key: label.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'IMP',
        color: PROJECT_COLORS[(data.projects.length + created.length) % PROJECT_COLORS.length], startDate: today,
      };
      created.push(p);
    }
    return p.id;
  };

  let rank = data.tasks.reduce((m, t) => Math.max(m, t.rank), 0);
  const get = (r: string[], f: string) => (col[f] !== undefined ? (r[col[f]] ?? '').trim() : '');
  const tasks = [];
  for (const r of rows.slice(1)) {
    const title = get(r, 'title');
    if (!title) continue;
    const status = mapStatus(get(r, 'status'));
    let progress = num(get(r, 'progress'));
    if (progress > 0 && progress <= 1 && !get(r, 'progress').includes('%')) progress *= 100;
    const type = TASK_TYPES.find((x) => x.toLowerCase() === get(r, 'type').toLowerCase()) as TaskType | undefined;
    const priority = PRIORITIES.find((x) => x.toLowerCase() === get(r, 'priority').toLowerCase()) as Priority | undefined;
    tasks.push({
      ...TASK_DEFAULTS,
      id: uuid(),
      projectId: projectFor(get(r, 'project')),
      rank: ++rank,
      createdAt: today,
      title: title.slice(0, 300),
      description: get(r, 'description'),
      type: type ?? 'Task',
      priority: priority ?? 'Medium',
      status,
      estDays: num(get(r, 'days')),
      estHours: num(get(r, 'hours')),
      progress: status === 'done' ? 100 : Math.min(100, Math.max(0, Math.round(progress))),
      scope: /add|new|out|change|extra/i.test(get(r, 'scope')) ? 'added' : 'original',
      blocker: get(r, 'blocker'),
      blockedSince: status === 'blocked' ? today : null,
      startedAt: status !== 'todo' ? today : null,
      doneAt: status === 'done' ? today : null,
    });
  }
  return {
    payload: { projects: created, tasks },
    summary: `Imported ${tasks.length} item(s)${created.length ? `, created ${created.length} project(s)` : ''}.`,
  };
}
