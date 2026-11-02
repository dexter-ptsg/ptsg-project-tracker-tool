import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { Absence, AppData, Holiday, Member, PlanDay, Project, Role, Settings, Snapshot, Status, Task, TimeData, TimeEntry, UI } from './types';
import { Calendar, computeForecast, Forecast, makeCalendar } from './forecast';
import { toISO, todayISO } from './dates';
import { api, ApiError, uuid } from './api';
import { TASK_DEFAULTS } from './seed';

const CACHE_KEY = 'ptsg-tracker:cache:v2';
export const LEGACY_KEY = 'ptsg-tracker:data:v1';
const POLL_MS = 30000;

export interface Toast {
  id: number;
  text: string;
  tone: 'good' | 'bad' | 'info';
}

/** Status changes carry side effects: started/done dates, 100% on done, blocked-since. */
function patchTask(t: Task, patch: Partial<Task>, today: string): Task {
  const n = { ...t, ...patch };
  if (patch.status && patch.status !== t.status) {
    if (patch.status !== 'todo' && !n.startedAt) n.startedAt = today;
    if (patch.status === 'done') {
      n.progress = 100;
      n.doneAt = today;
    } else if (t.status === 'done') {
      n.doneAt = undefined;
      if (n.progress >= 100) n.progress = 90;
    }
    if (patch.status === 'blocked') n.blockedSince = today;
    else if (t.status === 'blocked') n.blockedSince = undefined;
  }
  return n;
}

const PROJECT_KEYS = ['key', 'name', 'color', 'description', 'startDate', 'targetDate', 'status', 'baseline'] as const;

const withTimeDefaults = (t?: Partial<TimeData>): TimeData => ({ entries: [], totals: {}, running: [], worked: {}, others: [], ...t });

/** Fill fields that older caches or servers don't send yet. */
export function resolveData(d: AppData): AppData {
  // Offline caches from before time tracking existed have no `time` (or no `worked`).
  return { ...d, planDays: d.planDays ?? [], pins: d.pins ?? [], managers: d.managers ?? [], reports: d.reports ?? [], time: withTimeDefaults(d.time) };
}

function readCache(): AppData | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as AppData;
    return resolveData(d);
  } catch {
    return null;
  }
}
function writeCache(d: AppData | null) {
  try {
    if (d) localStorage.setItem(CACHE_KEY, JSON.stringify(d));
    else localStorage.removeItem(CACHE_KEY);
  } catch {
    /* storage full / blocked: offline copy just won't be available */
  }
}

// ── session (auth + connectivity) ─────────────────────────────────────
interface Session {
  phase: 'loading' | 'signedOut' | 'ready' | 'unreachable';
  signupOpen: boolean;
  login(username: string, password: string): Promise<void>;
  register(username: string, password: string, displayName: string): Promise<void>;
  retry(): void;
}

function useActionsFor(
  setData: (fn: (d: AppData) => AppData) => void,
  dataRef: { current: AppData | null },
  today: string,
  send: (method: string, path: string, body?: unknown) => Promise<any>,
  reload: () => Promise<void>,
  forecastRef: { current: Forecast | null },
) {
  return useMemo(() => {
    const cur = () => dataRef.current!;
    const myCal = (fn: (d: AppData) => Partial<AppData>) => setData((d) => ({ ...d, ...fn(d) }));

    return {
      reload,
      updateSettings(patch: Partial<Settings>) {
        const settings = { ...cur().settings, ...patch };
        myCal(() => ({ settings }));
        send('PATCH', '/me', { settings });
      },
      async updateProfile(displayName: string) {
        await send('PATCH', '/me', { displayName });
        setData((d) => ({ ...d, me: { ...d.me, displayName } }));
      },
      changePassword: (current: string, next: string) => send('POST', '/me/password', { current, next }),

      addProject(p: Partial<Project>): string {
        const id = uuid();
        const d = cur();
        const me: Member = { userId: d.me.id, username: d.me.username, displayName: d.me.displayName, role: 'owner', allocation: 100 };
        const project: Project = {
          key: 'PRJ', name: 'New project', color: '#2563eb', description: '', startDate: today, targetDate: '', status: 'active',
          baseline: null, ...p, id, ownerId: d.me.id, nextNum: 1, myRole: 'owner', members: [me], snapshots: [],
        };
        setData((x) => ({ ...x, projects: [...x.projects, project] }));
        send('POST', '/projects', { id, ...pickProject(project) });
        return id;
      },
      updateProject(id: string, patch: Partial<Project>) {
        setData((d) => ({ ...d, projects: d.projects.map((p) => (p.id === id ? { ...p, ...patch } : p)) }));
        const body = pickProject(patch);
        if (Object.keys(body).length) send('PATCH', `/projects/${id}`, body);
      },
      deleteProject(id: string) {
        setData((d) => ({ ...d, projects: d.projects.filter((p) => p.id !== id), tasks: d.tasks.filter((t) => t.projectId !== id) }));
        send('DELETE', `/projects/${id}`);
      },
      /** Snapshot the current forecast so later drift (and scope added afterwards) can be measured. */
      setBaseline(id: string) {
        const pf = forecastRef.current?.projects[id];
        this.updateProject(id, { baseline: { capturedAt: today, endDate: pf?.end ?? null, totalHours: pf?.totalHours ?? 0 } });
      },
      clearBaseline(id: string) {
        this.updateProject(id, { baseline: null });
      },

      async addMember(projectId: string, username: string, role: Role) {
        await send('POST', `/projects/${projectId}/members`, { username, role });
        await reload();
      },
      updateMember(projectId: string, userId: string, patch: Partial<Pick<Member, 'role' | 'allocation'>>) {
        setData((d) => ({
          ...d,
          projects: d.projects.map((p) => (p.id === projectId ? { ...p, members: p.members.map((m) => (m.userId === userId ? { ...m, ...patch } : m)) } : p)),
        }));
        send('PATCH', `/projects/${projectId}/members/${userId}`, patch);
      },
      removeMember(projectId: string, userId: string) {
        setData((d) =>
          userId === d.me.id
            ? { ...d, projects: d.projects.filter((p) => p.id !== projectId), tasks: d.tasks.filter((t) => t.projectId !== projectId) }
            : {
                ...d,
                projects: d.projects.map((p) => (p.id === projectId ? { ...p, members: p.members.filter((m) => m.userId !== userId) } : p)),
                tasks: d.tasks.map((t) => (t.projectId === projectId && t.assigneeId === userId ? { ...t, assigneeId: null } : t)),
              },
        );
        send('DELETE', `/projects/${projectId}/members/${userId}`).then(() => reload());
      },

      addTask(t: Partial<Task> & { projectId: string }): string {
        const id = uuid();
        const d = cur();
        const p = d.projects.find((x) => x.id === t.projectId);
        const rank = d.tasks.reduce((m, x) => Math.max(m, x.rank), 0) + 1;
        const base: Task = { ...TASK_DEFAULTS, scope: p?.baseline ? 'added' : 'original', id, num: p?.nextNum ?? 1, rank, createdAt: today, projectId: t.projectId };
        const task = patchTask(base, { ...t, id, num: base.num }, today);
        setData((x) => ({
          ...x,
          tasks: [...x.tasks, task],
          projects: x.projects.map((pr) => (pr.id === t.projectId ? { ...pr, nextNum: pr.nextNum + 1 } : pr)),
        }));
        const { num: _n, updatedAt: _u, ...body } = task;
        send('POST', '/tasks', body).then((saved: Task) => setData((x) => ({ ...x, tasks: x.tasks.map((y) => (y.id === id ? saved : y)) })));
        return id;
      },
      updateTask(id: string, patch: Partial<Task>) {
        const old = cur().tasks.find((t) => t.id === id);
        if (!old) return;
        const next = patchTask(old, patch, today);
        setData((d) => ({ ...d, tasks: d.tasks.map((t) => (t.id === id ? next : t)) }));
        const body: Record<string, unknown> = { ...patch };
        if (patch.status && patch.status !== old.status) {
          Object.assign(body, { progress: next.progress, doneAt: next.doneAt ?? null, blockedSince: next.blockedSince ?? null, startedAt: next.startedAt ?? null });
        }
        delete body.id;
        delete body.num;
        delete body.updatedAt;
        send('PATCH', `/tasks/${id}`, body).then((saved: Task) => {
          if (patch.projectId) setData((d) => ({ ...d, tasks: d.tasks.map((t) => (t.id === id ? saved : t)) }));
        });
      },
      deleteTask(id: string) {
        setData((d) => ({
          ...d,
          tasks: d.tasks.filter((t) => t.id !== id).map((t) => ({ ...t, dependsOn: t.dependsOn.filter((x) => x !== id) })),
        }));
        send('DELETE', `/tasks/${id}`);
      },
      swapRank(a: string, b: string) {
        const ta = cur().tasks.find((t) => t.id === a);
        const tb = cur().tasks.find((t) => t.id === b);
        if (!ta || !tb) return;
        this.updateTask(a, { rank: tb.rank });
        this.updateTask(b, { rank: ta.rank });
      },

      // ── time tracking ──
      /**
       * Start the clock on an item (pausing whatever was running). To do / review items move to In progress,
       * and an unassigned item that would otherwise fall to someone else becomes yours.
       */
      startTimer(taskId: string) {
        const now = new Date().toISOString();
        const id = uuid();
        const d = cur();
        const task = d.tasks.find((t) => t.id === taskId);
        setData((x) => ({ ...x, time: closeRunning(x.time, x.me.id, now, { id, taskId, start: now, end: null }) }));
        send('POST', '/timer/start', { id, taskId, startedAt: now });
        if (!task) return;
        const patch: Partial<Task> = {};
        if (task.status === 'todo' || task.status === 'review') patch.status = 'doing';
        const members = d.projects.find((p) => p.id === task.projectId)?.members ?? [];
        const assigned = !!task.assigneeId && members.some((m) => m.userId === task.assigneeId);
        if (!assigned && forecastRef.current?.tasks[taskId]?.who !== d.me.id) patch.assigneeId = d.me.id;
        if (Object.keys(patch).length) this.updateTask(taskId, patch);
      },
      pauseTimer() {
        const now = new Date().toISOString();
        setData((x) => ({ ...x, time: closeRunning(x.time, x.me.id, now) }));
        send('POST', '/timer/stop', { endedAt: now });
      },
      /** Stop the clock (if it's on this item) and record the outcome. */
      finishItem(taskId: string, outcome: { status: Status; progress: number }) {
        const running = cur().time.entries.find((e) => !e.end);
        if (running?.taskId === taskId) this.pauseTimer();
        this.updateTask(taskId, outcome.status === 'done' ? { status: 'done' } : { status: outcome.status, progress: outcome.progress });
      },
      // ── Managers ──
      async addManager(username: string) {
        await send('POST', '/managers', { username });
        await reload();
      },
      removeManager(id: string) {
        setData((x) => ({ ...x, managers: x.managers.filter((m) => m.id !== id) }));
        send('DELETE', `/managers/${id}`);
      },
      stopManaging(id: string) {
        setData((x) => ({ ...x, reports: x.reports.filter((m) => m.id !== id) }));
        send('DELETE', `/reports/${id}`);
      },
      /** Pin an item to the top of your Today plan, or unpin it. */
      togglePin(taskId: string) {
        const pinned = cur().pins.includes(taskId);
        setData((x) => ({ ...x, pins: pinned ? x.pins.filter((id) => id !== taskId) : [...x.pins, taskId] }));
        send(pinned ? 'DELETE' : 'PUT', `/pins/${taskId}`);
      },
      // ── Today plan tweaks (per day, synced) ──
      /** Change today's plan tweaks and save the whole day. */
      editToday(fn: (d: PlanDay) => PlanDay) {
        const prev = cur().planDays.find((d) => d.date === today) ?? { date: today, skipped: [], moves: [] };
        const next = fn(prev);
        setData((x) => ({ ...x, planDays: [...x.planDays.filter((d) => d.date !== today), next] }));
        send('PUT', `/plan-days/${today}`, { skipped: next.skipped, moves: next.moves });
      },
      /** "Do it later": place this item right after `afterId` in today's plan. */
      deferToday(taskId: string, afterId: string) {
        this.editToday((d) => ({ ...d, moves: [...d.moves.filter((m) => m.id !== taskId), { id: taskId, after: afterId }] }));
      },
      /** Take an item off today's list; the forecast hands its time to the next best item. */
      skipToday(taskId: string) {
        this.editToday((d) => ({ ...d, skipped: [...new Set([...d.skipped, taskId])], moves: d.moves.filter((m) => m.id !== taskId) }));
      },
      restoreToday(taskId: string) {
        this.editToday((d) => ({ ...d, skipped: d.skipped.filter((id) => id !== taskId) }));
      },
      /** Correct a session's start / end (an end on a running session stops it). Totals come back with the reload. */
      async updateTimeEntry(id: string, start: string, end: string | null) {
        setData((x) => ({ ...x, time: { ...x.time, entries: x.time.entries.map((e) => (e.id === id ? { ...e, start, end } : e)) } }));
        try {
          await send('PATCH', `/time-entries/${id}`, { start, end });
        } finally {
          await reload();
        }
      },
      deleteTimeEntry(id: string) {
        setData((x) => {
          const e = x.time.entries.find((y) => y.id === id);
          const secs = e?.end ? (Date.parse(e.end) - Date.parse(e.start)) / 1000 : 0;
          const totals = { ...x.time.totals };
          if (e && totals[e.taskId]) totals[e.taskId] = { mine: totals[e.taskId].mine - secs, all: totals[e.taskId].all - secs };
          const worked = e ? { ...x.time.worked, [e.taskId]: addWorked(x.time.worked[e.taskId], e.start, -secs) } : x.time.worked;
          return { ...x, time: { ...x.time, entries: x.time.entries.filter((y) => y.id !== id), totals, worked } };
        });
        send('DELETE', `/time-entries/${id}`);
      },

      addHolidays(list: Omit<Holiday, 'id'>[]) {
        const have = new Set(cur().holidays.map((h) => h.date));
        const add = list.filter((h) => !have.has(h.date)).map((h) => ({ ...h, id: uuid() }));
        if (!add.length) return;
        myCal((d) => ({ holidays: [...d.holidays, ...add].sort((a, b) => a.date.localeCompare(b.date)) }));
        send('POST', '/holidays', add);
      },
      removeHoliday(id: string) {
        myCal((d) => ({ holidays: d.holidays.filter((h) => h.id !== id) }));
        send('DELETE', `/holidays/${id}`);
      },
      addAbsence(a: Omit<Absence, 'id'>) {
        const abs = { ...a, id: uuid() };
        myCal((d) => ({ absences: [...d.absences, abs].sort((x, y) => x.start.localeCompare(y.start)) }));
        send('POST', '/absences', abs);
      },
      removeAbsence(id: string) {
        myCal((d) => ({ absences: d.absences.filter((a) => a.id !== id) }));
        send('DELETE', `/absences/${id}`);
      },

      async bulkImport(payload: { projects?: unknown[]; tasks?: unknown[]; holidays?: unknown[]; absences?: unknown[] }) {
        const r = await send('POST', '/bulk', payload);
        await reload();
        return r as { projects: number; tasks: number };
      },
      async logout() {
        await api('POST', '/auth/logout').catch(() => {});
        writeCache(null);
        window.location.reload();
      },
    };
  }, [setData, dataRef, today, send, reload, forecastRef]);
}

/** End my running entry at `at` (adding its duration to totals), optionally starting `next`. */
function closeRunning(time: TimeData, me: string, at: string, next?: TimeEntry): TimeData {
  const totals = { ...time.totals };
  const worked = { ...time.worked };
  const entries = time.entries.map((e) => {
    if (e.end) return e;
    const secs = Math.max(0, (Date.parse(at) - Date.parse(e.start)) / 1000);
    const t = totals[e.taskId] ?? { mine: 0, all: 0 };
    totals[e.taskId] = { mine: t.mine + secs, all: t.all + secs };
    worked[e.taskId] = addWorked(worked[e.taskId], e.start, secs);
    return { ...e, end: at };
  });
  const running = time.running.filter((r) => r.userId !== me);
  if (next) {
    entries.push(next);
    running.push({ taskId: next.taskId, userId: me, start: next.start });
  }
  return { ...time, entries, totals, worked, running };
}

function addWorked(days: Record<string, number> | undefined, start: string, secs: number): Record<string, number> {
  const day = toISO(new Date(start));
  return { ...days, [day]: Math.max(0, (days?.[day] ?? 0) + secs) };
}

/** Seconds tracked on an item: completed totals + any running session (mine, or everyone's). */
export function trackedSeconds(time: TimeData, taskId: string, scope: 'mine' | 'all', meId: string, now = Date.now()): number {
  const base = time.totals[taskId]?.[scope] ?? 0;
  const live = time.running
    .filter((r) => r.taskId === taskId && (scope === 'all' || r.userId === meId))
    .reduce((s, r) => s + Math.max(0, (now - Date.parse(r.start)) / 1000), 0);
  return base + live;
}

function pickProject(p: Partial<Project>) {
  const out: Record<string, unknown> = {};
  for (const k of PROJECT_KEYS) if (k in p) out[k] = p[k];
  return out;
}

export type Actions = ReturnType<typeof useActionsFor>;

interface StoreValue {
  data: AppData;
  today: string;
  cal: Calendar;
  forecast: Forecast;
  /** Same plan with contingency % added to remaining effort. */
  buffered: Forecast;
  actions: Actions;
  offline: boolean;
  syncing: boolean;
  canEdit(projectId: string): boolean;
  toast(text: string, tone?: Toast['tone']): void;
  toasts: Toast[];
  /** Pause background refresh (e.g. mid-drag) so the UI doesn't jump. */
  setBusy(busy: boolean): void;
}

const StoreContext = createContext<StoreValue | null>(null);

/** Today's date, rechecked every minute and on return to the tab, so an app left open overnight rolls over. */
export function useToday() {
  const [today, setToday] = useState(todayISO);
  useEffect(() => {
    const check = () => setToday(todayISO());
    const iv = setInterval(check, 60_000);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(iv);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, []);
  return today;
}

export function StoreProvider({ children, signedOut }: { children: ReactNode; signedOut: (s: Session) => ReactNode }) {
  const today = useToday();
  const [phase, setPhase] = useState<Session['phase']>('loading');
  const [signupOpen, setSignupOpen] = useState(true);
  const [data, setDataRaw] = useState<AppData | null>(null);
  const [offline, setOffline] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const dataRef = useRef<AppData | null>(null);
  const pending = useRef(0);
  const busy = useRef(false);
  const forecastRef = useRef<Forecast | null>(null);
  dataRef.current = data;

  const toast = useCallback((text: string, tone: Toast['tone'] = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4500);
  }, []);

  const setData = useCallback((fn: (d: AppData) => AppData) => setDataRaw((d) => (d ? fn(d) : d)), []);

  const load = useCallback(async (quiet = false) => {
    try {
      const ws = await api<AppData>('GET', `/workspace?tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`);
      if (pending.current > 0 && quiet) return; // a local edit is in flight; take the next poll instead
      setDataRaw(ws);
      writeCache(ws);
      setOffline(false);
      setPhase('ready');
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 401) {
        setDataRaw(null);
        writeCache(null);
        setPhase('signedOut');
      } else if (err.status === 0) {
        const cached = dataRef.current ?? readCache();
        if (cached) {
          setDataRaw(cached);
          setOffline(true);
          setPhase('ready');
        } else setPhase('unreachable');
      } else if (!quiet) toast(err.message, 'bad');
    }
  }, [toast]);

  const reload = useCallback(() => load(true), [load]);

  const send = useCallback(async (method: string, path: string, body?: unknown) => {
    if (offline) {
      toast("You're offline — that change wasn't saved.", 'bad');
      await load(true);
      throw new ApiError(0, 'offline');
    }
    pending.current++;
    setSyncing(true);
    try {
      return await api(method, path, body);
    } catch (e) {
      const err = e as ApiError;
      toast(err.message, 'bad');
      if (err.status === 401) setPhase('signedOut');
      else {
        pending.current--;
        await load(true); // roll the optimistic change back to the server's truth
        pending.current++;
      }
      throw e;
    } finally {
      pending.current--;
      if (pending.current === 0) setSyncing(false);
    }
  }, [offline, load, toast]);

  // Swallow rejections from fire-and-forget mutations (the toast already reported them).
  const sendSafe = useCallback((method: string, path: string, body?: unknown) => {
    const p = send(method, path, body);
    p.catch(() => {});
    return p;
  }, [send]);

  useEffect(() => {
    api<{ signupOpen: boolean }>('GET', '/auth/config').then((c) => setSignupOpen(c.signupOpen)).catch(() => {});
    load();
  }, [load]);

  // Pick up collaborators' changes: poll while visible, and refresh on focus.
  useEffect(() => {
    if (phase !== 'ready') return;
    const tick = () => document.visibilityState === 'visible' && pending.current === 0 && !busy.current && load(true);
    const iv = setInterval(tick, POLL_MS);
    window.addEventListener('focus', tick);
    window.addEventListener('online', tick);
    return () => {
      clearInterval(iv);
      window.removeEventListener('focus', tick);
      window.removeEventListener('online', tick);
    };
  }, [phase, load]);

  // My own calendar is edited via data.settings/holidays/absences; keep people[me] in step for the engine.
  const resolved = useMemo(() => {
    if (!data) return null;
    const meAsPerson = { ...data.me, settings: data.settings, holidays: data.holidays, absences: data.absences };
    const others = data.people.filter((p) => p.id !== data.me.id);
    return { ...resolveData(data), people: [meAsPerson, ...others] };
  }, [data]);

  const cal = useMemo(() => (resolved ? makeCalendar(resolved) : null), [resolved]);
  const forecast = useMemo(() => (resolved ? computeForecast(resolved, today) : null), [resolved, today]);
  const buffered = useMemo(
    () => (resolved ? computeForecast(resolved, today, 1 + (resolved.settings.contingency ?? 0) / 100) : null),
    [resolved, today],
  );
  forecastRef.current = forecast;

  const actions = useActionsFor(setData, dataRef, today, sendSafe, reload, forecastRef);

  // Daily snapshot per project (upserted, so the last state of the day wins) → burn-down & drift history.
  useEffect(() => {
    if (!data || !forecast || offline) return;
    const timer = setTimeout(() => {
      for (const p of data.projects) {
        const pf = forecast.projects[p.id];
        if (!pf) continue;
        const snap: Snapshot = {
          date: today,
          forecastEnd: pf.end,
          remainingHours: Math.round(pf.remainingHours * 100) / 100,
          totalHours: Math.round(pf.totalHours * 100) / 100,
          doneHours: Math.round(pf.doneHours * 100) / 100,
        };
        const prev = p.snapshots.find((s) => s.date === today);
        if (prev && prev.forecastEnd === snap.forecastEnd && Math.abs(prev.remainingHours - snap.remainingHours) < 0.01 && Math.abs(prev.totalHours - snap.totalHours) < 0.01) continue;
        setData((d) => ({
          ...d,
          projects: d.projects.map((x) => (x.id === p.id ? { ...x, snapshots: [...x.snapshots.filter((s) => s.date !== today), snap] } : x)),
        }));
        api('POST', `/projects/${p.id}/snapshots`, snap).catch(() => {});
      }
    }, 4000);
    return () => clearTimeout(timer);
  }, [data, forecast, offline, today, setData]);

  const session: Session = {
    phase,
    signupOpen,
    async login(username, password) {
      await api('POST', '/auth/login', { username, password });
      await load();
    },
    async register(username, password, displayName) {
      await api('POST', '/auth/register', { username, password, displayName });
      await load();
    },
    retry: () => {
      setPhase('loading');
      load();
    },
  };

  if (phase !== 'ready' || !resolved || !cal || !forecast || !buffered) return <>{signedOut(session)}</>;

  const value: StoreValue = {
    data: resolved,
    today,
    cal,
    forecast,
    buffered,
    actions,
    offline,
    syncing,
    toasts,
    toast,
    setBusy: (b) => {
      busy.current = b;
    },
    canEdit: (projectId) => {
      const role = resolved.projects.find((p) => p.id === projectId)?.myRole;
      return !offline && (role === 'owner' || role === 'editor');
    },
  };
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export type { Session };

export function useStore(): StoreValue {
  const v = useContext(StoreContext);
  if (!v) throw new Error('useStore outside StoreProvider');
  return v;
}

export function taskKey(t: Task, data: AppData): string {
  const p = data.projects.find((x) => x.id === t.projectId);
  return `${p?.key ?? '?'}-${t.num}`;
}

export function personName(data: AppData, id: string | null | undefined): string {
  if (!id) return 'Unassigned';
  if (id === data.me.id) return 'You';
  return [...data.people, ...(data.managers ?? []), ...(data.reports ?? [])].find((p) => p.id === id)?.displayName ?? 'Former member';
}

/** Tasks matching the project filter + search box, in queue order. */
export function filterTasks(data: AppData, ui: Pick<UI, 'projectId' | 'search'>): Task[] {
  const q = ui.search.trim().toLowerCase();
  return data.tasks
    .filter((t) => !ui.projectId || t.projectId === ui.projectId)
    .filter((t) => !q || `${taskKey(t, data)} ${t.title} ${t.description} ${t.blocker}`.toLowerCase().includes(q))
    .sort((a, b) => a.rank - b.rank);
}
