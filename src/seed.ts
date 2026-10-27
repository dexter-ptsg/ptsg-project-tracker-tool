import type { Task } from './types';
import { addDays } from './dates';
import { uuid } from './api';

export const TASK_DEFAULTS: Omit<Task, 'id' | 'projectId' | 'num' | 'rank' | 'createdAt'> = {
  title: '',
  description: '',
  type: 'Task',
  status: 'todo',
  priority: 'Medium',
  estDays: 0,
  estHours: 0,
  progress: 0,
  scope: 'original',
  blocker: '',
  dependsOn: [],
  assigneeId: null,
};

export const PROJECT_COLORS = ['#2563eb', '#0d9488', '#7c3aed', '#db2777', '#ea580c', '#65a30d', '#0891b2', '#64748b'];

/** Two sample projects (relative to today) for the bulk-import endpoint. */
export function sampleBulk(today: string, startRank: number) {
  const portal = uuid();
  const migration = uuid();
  const projects = [
    {
      id: portal, key: 'CPR', name: 'Client portal revamp', color: '#2563eb', description: 'Rebuild of the customer self-service portal.',
      startDate: addDays(today, -21), targetDate: addDays(today, 42), allocation: 60,
      baseline: { capturedAt: addDays(today, -14), endDate: addDays(today, 38), totalHours: 202.5 },
    },
    {
      id: migration, key: 'DMG', name: 'Data migration', color: '#0d9488', description: 'Move legacy CRM data to the new platform.',
      startDate: addDays(today, -7), targetDate: addDays(today, 49), allocation: 40,
    },
  ];
  const ids: Record<string, string> = {};
  const mk = (projectId: string, ref: string, title: string, o: Partial<Task>) => {
    ids[ref] = uuid();
    return { ...TASK_DEFAULTS, id: ids[ref], projectId, title, createdAt: addDays(today, -20), ...o };
  };
  // Listed in queue order.
  const tasks = [
    mk(portal, 'c1', 'Discovery & requirements sign-off', { status: 'done', estDays: 3, progress: 100, startedAt: addDays(today, -20), doneAt: addDays(today, -15) }),
    mk(portal, 'c2', 'Design system & UI kit', { type: 'Feature', status: 'done', estDays: 4, progress: 100, startedAt: addDays(today, -14), doneAt: addDays(today, -8) }),
    mk(migration, 'd1', 'Source data profiling', { status: 'done', estDays: 2, progress: 100, startedAt: addDays(today, -6), doneAt: addDays(today, -3) }),
    mk(portal, 'c3', 'Authentication & SSO', { type: 'Feature', status: 'doing', priority: 'High', estDays: 5, progress: 60, startedAt: addDays(today, -7) }),
    mk(migration, 'd2', 'Field mapping specification', { status: 'review', estDays: 2, progress: 90, startedAt: addDays(today, -4) }),
    mk(migration, 'd3', 'ETL scripts', { type: 'Feature', status: 'doing', estDays: 6, progress: 25, startedAt: addDays(today, -2) }),
    mk(portal, 'c5', 'Invoice history & downloads', {
      type: 'Feature', status: 'blocked', priority: 'High', estDays: 3, blocker: 'Waiting on finance API credentials from vendor',
      blockedSince: addDays(today, -4), startedAt: addDays(today, -5),
    }),
    mk(portal, 'c4', 'Account dashboard', { type: 'Feature', estDays: 4, estHours: 4 }),
    mk(migration, 'd4', 'Trial migration & reconciliation', { estDays: 3 }),
    mk(portal, 'c7', 'Accessibility fixes from audit', { type: 'Change request', scope: 'added', estDays: 2, createdAt: addDays(today, -3) }),
    mk(portal, 'c6', 'Support ticket integration', { type: 'Feature', estDays: 5 }),
    mk(migration, 'd5', 'Cutover plan & rollback', { estDays: 1, estHours: 4, priority: 'High' }),
    mk(portal, 'c8', 'UAT & go-live', { estDays: 3, priority: 'Critical' }),
  ].map((t, i) => ({ ...t, rank: startRank + i + 1 }));
  tasks.find((t) => t.id === ids.d4)!.dependsOn = [ids.d3];
  tasks.find((t) => t.id === ids.c8)!.dependsOn = [ids.c6, ids.c5];
  return { projects, tasks };
}
