import type { Absence, AppData, Holiday, Project, Settings, Task } from './types';
import { addDays, dow } from './dates';

const EPS = 1e-6;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export const taskHours = (t: Pick<Task, 'estDays' | 'estHours'>, hpd: number) => Math.max(0, (t.estDays || 0) * hpd + (t.estHours || 0));

export const taskDoneHours = (t: Task, hpd: number) =>
  t.status === 'done' ? taskHours(t, hpd) : (taskHours(t, hpd) * clamp(t.progress || 0, 0, 100)) / 100;

export type Calendar = ReturnType<typeof makeCalendar>;

/** Working pattern + holidays + absences → available hours on any given day. */
export function makeCalendar(src: { settings: Settings; holidays: Holiday[]; absences: Absence[] }) {
  const holidays = new Map(src.holidays.map((h) => [h.date, h.name]));
  const workDays = new Set(src.settings.workDays);
  const hpd = src.settings.hoursPerDay;

  const isWorkingDay = (d: string) => workDays.has(dow(d)) && !holidays.has(d);
  const absencesOn = (d: string) => src.absences.filter((a) => a.start <= d && d <= a.end);

  function capacity(d: string): number {
    if (!isWorkingDay(d)) return 0;
    let off = 0;
    for (const a of absencesOn(d)) {
      if (a.hoursOff == null) return 0;
      off += a.hoursOff;
    }
    return Math.max(0, hpd - off);
  }

  return { hpd, isWorkingDay, capacity, absencesOn, holiday: (d: string) => holidays.get(d) };
}

/** Signed number of working days from `from` to `to` (positive when `to` is later). */
export function workingDaysDiff(cal: Calendar, from: string, to: string): number {
  if (from === to) return 0;
  const sign = to > from ? 1 : -1;
  const [a, b] = sign > 0 ? [from, to] : [to, from];
  let n = 0;
  let d = a;
  for (let guard = 0; d < b && guard < 5000; guard++) {
    d = addDays(d, 1);
    if (cal.isWorkingDay(d)) n++;
  }
  return sign * n;
}

/** Working days in [from, to], both inclusive. */
export function workingDaysInclusive(cal: Calendar, from: string, to: string): number {
  if (to < from) return 0;
  return workingDaysDiff(cal, from, to) + (cal.isWorkingDay(from) ? 1 : 0);
}

/** Who actually does a task: the assignee if still a member, otherwise the project owner. */
export function effectiveAssignee(t: Task, p: Project | undefined, fallback: string): string {
  if (t.assigneeId && p?.members.some((m) => m.userId === t.assigneeId)) return t.assigneeId;
  return p?.ownerId ?? fallback;
}

export interface TaskForecast {
  start: string | null;
  end: string | null;
  hours: number;
  remaining: number;
  unscheduled: boolean;
  /** Its person has 0% on the project, so the forecast gives it none of their time. */
  paused: boolean;
  who: string;
  /** Hours the plan puts on this item today, and the order it gets them (0 = first). */
  todayHours: number;
  todayOrder: number | null;
}

export interface BurnPoint {
  date: string;
  remaining: number;
}

export interface ProjectForecast {
  start: string | null;
  end: string | null;
  totalHours: number;
  doneHours: number;
  remainingHours: number;
  progress: number;
  originalHours: number;
  addedHours: number;
  openCount: number;
  doneCount: number;
  blockedCount: number;
  unscheduled: number;
  /** Open items whose person has 0% on the project. */
  paused: number;
  /** Working days late (+) / early (−) against the target date. */
  varianceTarget: number | null;
  varianceBaseline: number | null;
  /** Share of the start→forecast-end window that has already elapsed. */
  elapsed: number | null;
  /** Hours per working day needed to hit the target vs what the plan actually delivers. */
  neededPerDay: number | null;
  plannedPerDay: number | null;
  /** The item that finishes last — it sets the end date. */
  driverId: string | null;
  /** Projected remaining effort per day, starting today. */
  burn: BurnPoint[];
}

export interface PersonForecast {
  end: string | null;
  visibleRemaining: number;
  externalRemaining: number;
}

export interface Forecast {
  tasks: Record<string, TaskForecast>;
  projects: Record<string, ProjectForecast>;
  people: Record<string, PersonForecast>;
  end: string | null;
  horizonHit: boolean;
}

interface Sim {
  id: string;
  projectId: string;
  who: string;
  rank: number;
  start: string;
  weight: number;
  deps: string[];
  visible: boolean;
}

const MAX_DAYS = 365 * 5;

/**
 * Day-by-day simulation from today. Each person's available hours are burned down against the
 * remaining effort of the open items they do — strictly in rank order (queue) or split across
 * projects by their allocation % (with unused share flowing to their other projects).
 * `inflate` multiplies remaining effort (contingency scenario).
 */
export function computeForecast(data: AppData, today: string, inflate = 1): Forecast {
  const personById = new Map(data.people.map((p) => [p.id, p]));
  const myCal = makeCalendar(data);
  const cals = new Map(data.people.map((p) => [p.id, makeCalendar(p)]));
  const calOf = (uid: string) => cals.get(uid) ?? myCal;
  const hpdOf = (uid: string) => personById.get(uid)?.settings.hoursPerDay || data.settings.hoursPerDay || 8;
  const projById = new Map(data.projects.map((p) => [p.id, p]));
  // Items you've taken off today's plan get none of your time today.
  const skippedToday = new Set(data.planDays?.find((d) => d.date === today)?.skipped ?? []);

  const rem = new Map<string, number>();
  const tasks: Record<string, TaskForecast> = {};
  const sims: Sim[] = [];

  for (const t of data.tasks) {
    const p = projById.get(t.projectId);
    const who = effectiveAssignee(t, p, data.me.id);
    const hpd = hpdOf(who);
    const hours = taskHours(t, hpd);
    const r = t.status === 'done' ? 0 : hours - taskDoneHours(t, hpd);
    const remaining = r > EPS ? r : 0;
    const alloc = p?.members.find((m) => m.userId === who)?.allocation ?? 100;
    tasks[t.id] = { start: null, end: null, hours, remaining, unscheduled: false, paused: remaining > 0 && alloc <= 0, who, todayHours: 0, todayOrder: null };
    if (remaining > 0 && p?.status === 'active' && alloc > 0) {
      rem.set(t.id, remaining * inflate);
      sims.push({
        id: t.id,
        projectId: t.projectId,
        who,
        rank: t.rank,
        start: p.startDate || today,
        weight: alloc,
        deps: t.dependsOn,
        visible: true,
      });
    }
  }
  const extProj = new Map(data.external.projects.map((p) => [p.id, p]));
  for (const t of data.external.tasks) {
    const r = taskHours(t, hpdOf(t.assigneeId)) * (1 - clamp(t.progress || 0, 0, 100) / 100);
    if (r <= EPS) continue;
    const ep = extProj.get(t.projectId);
    if ((ep?.allocations[t.assigneeId] ?? 100) <= 0) continue;
    rem.set(t.id, r * inflate);
    sims.push({
      id: t.id,
      projectId: t.projectId,
      who: t.assigneeId,
      rank: t.rank,
      start: ep?.startDate || today,
      weight: ep?.allocations[t.assigneeId] ?? 100,
      deps: [],
      visible: false,
    });
  }

  // Your pinned items come first in your own queue (oldest pin first), then rank order.
  const pinOrder = new Map((data.pins ?? []).map((id, i) => [id, i]));
  const pinKey = (s: Sim) => (s.who === data.me.id ? pinOrder.get(s.id) ?? Infinity : Infinity);
  sims.sort((a, b) => pinKey(a) - pinKey(b) || a.rank - b.rank);
  const simIds = new Set(sims.map((s) => s.id));
  const byPerson = new Map<string, Sim[]>();
  for (const s of sims) byPerson.set(s.who, [...(byPerson.get(s.who) ?? []), s]);

  // Dependencies on tasks that are done or not being scheduled (e.g. on-hold project) don't block.
  const depsOk = (s: Sim) => s.deps.every((d) => !simIds.has(d) || rem.get(d)! <= 0);
  const eligible = (s: Sim, day: string) =>
    rem.get(s.id)! > 0 && s.start <= day && depsOk(s) && !(day === today && s.who === data.me.id && skippedToday.has(s.id));

  // Projected remaining per visible project, for burn-down.
  const projRem = new Map<string, number>();
  for (const s of sims) if (s.visible) projRem.set(s.projectId, (projRem.get(s.projectId) ?? 0) + rem.get(s.id)!);
  const burn = new Map<string, BurnPoint[]>([...projRem].map(([pid, r]) => [pid, [{ date: today, remaining: r }]]));
  const personEnd = new Map<string, string>();

  let left = sims.length;
  let todaySeq = 0;
  function consume(s: Sim, amount: number, day: string): number {
    const r = rem.get(s.id)!;
    const used = Math.min(amount, r);
    if (used <= EPS) return 0;
    const f = tasks[s.id];
    if (f && !f.start) f.start = day;
    if (f && day === today) {
      f.todayHours += used / inflate;
      if (f.todayOrder == null) f.todayOrder = todaySeq++;
    }
    if (s.visible) projRem.set(s.projectId, Math.max(0, projRem.get(s.projectId)! - used));
    if (r - used <= EPS) {
      rem.set(s.id, 0);
      if (f) f.end = day;
      personEnd.set(s.who, day);
      left--;
    } else rem.set(s.id, r - used);
    return used;
  }

  function work(person: string, list: Sim[], day: string): number {
    let cap = calOf(person).capacity(day);
    let usedTotal = 0;
    if (cap <= EPS) return 0;
    if ((personById.get(person)?.settings.scheduleMode ?? 'queue') === 'queue') {
      for (const s of list) {
        if (cap <= EPS) break;
        if (!eligible(s, day)) continue;
        const u = consume(s, cap, day);
        cap -= u;
        usedTotal += u;
      }
      return usedTotal;
    }
    for (let pass = 0; pass < 6 && cap > EPS; pass++) {
      const groups = new Map<string, Sim[]>();
      for (const s of list) if (eligible(s, day)) groups.set(s.projectId, [...(groups.get(s.projectId) ?? []), s]);
      if (!groups.size) break;
      const totalW = [...groups.values()].reduce((sum, g) => sum + g[0].weight, 0);
      let used = 0;
      for (const g of groups.values()) {
        let share = (cap * g[0].weight) / totalW;
        for (const s of g) {
          if (share <= EPS) break;
          if (!eligible(s, day)) continue;
          const u = consume(s, share, day);
          share -= u;
          used += u;
        }
      }
      cap -= used;
      usedTotal += used;
      if (used <= EPS) break;
    }
    return usedTotal;
  }

  let horizonHit = false;
  let day = today;
  for (let i = 0; left > 0; i++, day = addDays(day, 1)) {
    if (i > MAX_DAYS) {
      horizonHit = true;
      break;
    }
    let usedToday = 0;
    let anyCapacity = false;
    for (const [person, list] of byPerson) {
      if (calOf(person).capacity(day) > EPS) anyCapacity = true;
      usedToday += work(person, list, day);
    }
    // End-of-day remaining = start of the next day.
    for (const [pid, points] of burn) {
      const last = points[points.length - 1];
      if (last.remaining > EPS) points.push({ date: addDays(day, 1), remaining: projRem.get(pid)! });
    }
    // Nothing moved on a working day and nothing waits on a future start → circular dependencies.
    if (anyCapacity && usedToday <= EPS && !sims.some((s) => rem.get(s.id)! > 0 && s.start > day)) break;
  }

  for (const s of sims) if (rem.get(s.id)! > 0 && tasks[s.id]) tasks[s.id].unscheduled = true;

  const people: Record<string, PersonForecast> = {};
  for (const p of data.people) {
    const mine = sims.filter((s) => s.who === p.id);
    people[p.id] = {
      end: mine.some((s) => rem.get(s.id)! > 0) ? null : personEnd.get(p.id) ?? null,
      visibleRemaining: mine.filter((s) => s.visible).reduce((sum, s) => sum + (tasks[s.id]?.remaining ?? 0), 0),
      externalRemaining: data.external.tasks
        .filter((t) => t.assigneeId === p.id)
        .reduce((sum, t) => sum + taskHours(t, hpdOf(p.id)) * (1 - clamp(t.progress || 0, 0, 100) / 100), 0),
    };
  }

  const projects: Record<string, ProjectForecast> = {};
  let overallEnd: string | null = null;
  for (const p of data.projects) {
    const cal = calOf(p.ownerId);
    const ts = data.tasks.filter((t) => t.projectId === p.id);
    let totalHours = 0, doneHours = 0, remainingHours = 0, originalHours = 0, addedHours = 0;
    let openCount = 0, doneCount = 0, blockedCount = 0, unscheduled = 0, paused = 0;
    let start: string | null = null, end: string | null = null, driverId: string | null = null;
    for (const t of ts) {
      const f = tasks[t.id];
      const hpd = hpdOf(f.who);
      totalHours += f.hours;
      doneHours += taskDoneHours(t, hpd);
      remainingHours += f.remaining;
      if (t.scope === 'added') addedHours += f.hours;
      else originalHours += f.hours;
      if (t.status === 'done') doneCount++;
      else openCount++;
      if (t.status === 'blocked') blockedCount++;
      if (f.unscheduled) unscheduled++;
      if (f.paused) paused++;
      if (f.start && (!start || f.start < start)) start = f.start;
      if (f.end && (!end || f.end > end)) {
        end = f.end;
        driverId = t.id;
      }
    }
    if (p.status !== 'active' || unscheduled > 0 || paused > 0 || remainingHours <= EPS) end = null;
    if (end && (!overallEnd || end > overallEnd)) overallEnd = end;

    let elapsed: number | null = null;
    if (end && p.startDate) {
      const span = workingDaysDiff(cal, p.startDate, end);
      if (span > 0) elapsed = clamp(workingDaysDiff(cal, p.startDate, today) / span, 0, 1);
    }
    const remainingScenario = remainingHours * inflate;
    const daysToTarget = p.targetDate ? workingDaysInclusive(cal, today, p.targetDate) : 0;
    const daysToEnd = end ? workingDaysInclusive(cal, today, end) : 0;

    projects[p.id] = {
      start,
      end,
      totalHours,
      doneHours,
      remainingHours,
      progress: totalHours > 0 ? doneHours / totalHours : 0,
      originalHours,
      addedHours,
      openCount,
      doneCount,
      blockedCount,
      unscheduled,
      paused,
      varianceTarget: end && p.targetDate ? workingDaysDiff(cal, p.targetDate, end) : null,
      varianceBaseline: end && p.baseline?.endDate ? workingDaysDiff(cal, p.baseline.endDate, end) : null,
      elapsed,
      neededPerDay: p.targetDate && remainingHours > EPS ? (daysToTarget > 0 ? remainingScenario / daysToTarget : Infinity) : null,
      plannedPerDay: daysToEnd > 0 ? remainingScenario / daysToEnd : null,
      driverId: end ? driverId : null,
      burn: burn.get(p.id) ?? [],
    };
  }

  return { tasks, projects, people, end: overallEnd, horizonHit };
}
