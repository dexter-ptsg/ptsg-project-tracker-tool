import type { AppData, Project, Snapshot, Task } from './types';
import { Forecast, makeCalendar, workingDaysDiff, workingDaysInclusive } from './forecast';
import { addDays, diffDays, fmtDate, fmtShort } from './dates';
import { taskKey } from './store';
import { fmtEffort, pct, Tone } from './ui';
import { estimateStats } from './estimates';

export interface Insight {
  tone: Exclude<Tone, 'neutral'>;
  title: string;
  detail?: string;
  taskId?: string;
  projectId?: string;
  weight: number;
}

/** Last snapshot on or before `date`. */
export function snapshotAt(p: Project, date: string): Snapshot | undefined {
  let best: Snapshot | undefined;
  for (const s of p.snapshots) if (s.date <= date && (!best || s.date > best.date)) best = s;
  return best;
}

/** Open items that (transitively) wait on `id`. */
export function downstreamOf(id: string, tasks: Task[]): Task[] {
  const out = new Map<string, Task>();
  const walk = (x: string) => {
    for (const t of tasks) {
      if (t.status !== 'done' && t.dependsOn.includes(x) && !out.has(t.id)) {
        out.set(t.id, t);
        walk(t.id);
      }
    }
  };
  walk(id);
  return [...out.values()];
}

const TONE_ORDER = { bad: 0, warn: 1, info: 2, good: 3 } as const;

export function buildInsights(data: AppData, projects: Project[], forecast: Forecast, buffered: Forecast, today: string): Insight[] {
  const hpd = data.settings.hoursPerDay;
  const eff = (h: number) => fmtEffort(h, hpd);
  const out: Insight[] = [];
  const ids = new Set(projects.map((p) => p.id));
  const tasks = data.tasks.filter((t) => ids.has(t.projectId));
  const open = tasks.filter((t) => t.status !== 'done');
  const weekAgo = addDays(today, -7);

  for (const p of projects) {
    if (p.status !== 'active') continue;
    const pf = forecast.projects[p.id];
    const bf = buffered.projects[p.id];
    if (!pf || pf.openCount === 0) continue;
    const owner = data.people.find((x) => x.id === p.ownerId);
    const cal = owner ? makeCalendar(owner) : makeCalendar(data);
    const driver = pf.driverId ? data.tasks.find((t) => t.id === pf.driverId) : undefined;
    const driverText = driver ? ` The finish is set by ${taskKey(driver, data)} ${driver.title}.` : '';

    if (pf.end && p.targetDate && pf.varianceTarget != null) {
      if (pf.varianceTarget > 0) {
        const pace =
          pf.neededPerDay === Infinity
            ? `The target date has passed with ${eff(pf.remainingHours)} still open.`
            : pf.neededPerDay && pf.plannedPerDay
              ? `Hitting ${fmtShort(p.targetDate)} needs ${pf.neededPerDay.toFixed(1)}h of work per day; the current plan delivers ${pf.plannedPerDay.toFixed(1)}h.`
              : '';
        out.push({
          tone: 'bad', weight: 100 + pf.varianceTarget, projectId: p.id,
          title: `${p.name} is forecast ${pf.varianceTarget} working day${pf.varianceTarget === 1 ? '' : 's'} past its target (${fmtDate(pf.end)} vs ${fmtDate(p.targetDate)}).`,
          detail: `${pace}${driverText}`,
        });
      } else if (pf.varianceTarget >= -2) {
        out.push({
          tone: 'warn', weight: 80, projectId: p.id,
          title: `${p.name} has only ${-pf.varianceTarget} working day${pf.varianceTarget === -1 ? '' : 's'} of slack before its target.`,
          detail: driverText.trim() || undefined,
        });
      } else if (bf?.end && bf.end > p.targetDate) {
        out.push({
          tone: 'warn', weight: 60, projectId: p.id,
          title: `${p.name} is on track, but a ${data.settings.contingency}% overrun on remaining estimates would push it to ${fmtDate(bf.end)} — past the ${fmtShort(p.targetDate)} target.`,
        });
      } else if (pf.varianceTarget <= -5) {
        out.push({ tone: 'good', weight: 10, projectId: p.id, title: `${p.name} is ${-pf.varianceTarget} working days ahead of target, even with a ${data.settings.contingency}% buffer.` });
      }
    }

    // Forecast drift over the last week.
    const prev = snapshotAt(p, weekAgo);
    if (prev?.forecastEnd && pf.end && prev.forecastEnd !== pf.end) {
      const moved = workingDaysDiff(cal, prev.forecastEnd, pf.end);
      if (moved >= 2) out.push({ tone: 'warn', weight: 70 + moved, projectId: p.id, title: `${p.name}'s forecast slipped ${moved} working days in the last week (was ${fmtShort(prev.forecastEnd)}).` });
      else if (moved <= -2) out.push({ tone: 'good', weight: 15, projectId: p.id, title: `${p.name}'s forecast pulled in ${-moved} working days over the last week.` });
    }

    // Scope growth.
    if (pf.originalHours > 0 && pf.addedHours / pf.originalHours >= 0.1) {
      out.push({
        tone: 'warn', weight: 50 + (pf.addedHours / pf.originalHours) * 20, projectId: p.id,
        title: `Scope on ${p.name} has grown ${pct(pf.addedHours / pf.originalHours)} (+${eff(pf.addedHours)}) beyond the original plan.`,
        detail: p.baseline ? `Baseline set ${fmtDate(p.baseline.capturedAt)}.` : undefined,
      });
    }

    if (pf.unscheduled) {
      out.push({ tone: 'bad', weight: 95, projectId: p.id, title: `${pf.unscheduled} item${pf.unscheduled === 1 ? '' : 's'} in ${p.name} can't be scheduled.`, detail: 'Usually a circular dependency — check the "Depends on" fields.' });
    }
  }

  // Blockers, weighted by how long and how much they hold up.
  for (const t of open.filter((x) => x.status === 'blocked' || x.blocker.trim())) {
    const days = t.blockedSince ? diffDays(t.blockedSince, today) : 0;
    const down = downstreamOf(t.id, data.tasks);
    const downHours = down.reduce((s, x) => s + (forecast.tasks[x.id]?.remaining ?? 0), 0);
    const holds = down.length ? ` and holds up ${down.length} item${down.length === 1 ? '' : 's'} (${eff(downHours)})` : '';
    out.push({
      tone: days >= 3 || down.length ? 'bad' : 'warn', weight: 85 + days + down.length * 3, taskId: t.id,
      title: `${taskKey(t, data)} ${t.title} ${t.status === 'blocked' ? `has been blocked ${days} day${days === 1 ? '' : 's'}` : 'has an open blocker'}${holds}.`,
      detail: t.blocker || undefined,
    });
  }

  // Items in progress far longer than their estimate.
  for (const t of open.filter((x) => x.status === 'doing' && x.startedAt)) {
    const f = forecast.tasks[t.id];
    const wd = workingDaysDiff(makeCalendar(data), t.startedAt!, today);
    const estDays = (f?.hours ?? 0) / hpd;
    if (wd >= 5 && wd > estDays * 2) {
      out.push({ tone: 'warn', weight: 40 + wd, taskId: t.id, title: `${taskKey(t, data)} ${t.title} has been in progress ${wd} working days against a ${eff(f?.hours ?? 0)} estimate.`, detail: 'Worth re-estimating or splitting.' });
    }
  }

  const unestimated = open.filter((t) => (forecast.tasks[t.id]?.hours ?? 0) === 0);
  if (unestimated.length) {
    out.push({
      tone: 'warn', weight: 45, taskId: unestimated[0].id,
      title: `${unestimated.length} open item${unestimated.length === 1 ? ' has' : 's have'} no estimate, so the forecast treats ${unestimated.length === 1 ? 'it' : 'them'} as zero effort.`,
      detail: unestimated.slice(0, 3).map((t) => `${taskKey(t, data)} ${t.title}`).join(' · '),
    });
  }

  // Throughput trend: last 14 days vs the 14 before.
  const doneIn = (from: string, to: string) =>
    tasks.filter((t) => t.doneAt && t.doneAt > from && t.doneAt <= to).reduce((s, t) => s + (forecast.tasks[t.id]?.hours ?? 0), 0);
  const recent = doneIn(addDays(today, -14), today);
  const before = doneIn(addDays(today, -28), addDays(today, -14));
  if (before > hpd * 2 && recent < before * 0.6) {
    out.push({ tone: 'warn', weight: 35, title: `Completed effort fell ${pct(1 - recent / before)} over the last fortnight (${eff(recent)} vs ${eff(before)}).` });
  } else if (recent > hpd && before > 0 && recent > before * 1.3) {
    out.push({ tone: 'good', weight: 12, title: `Completed effort is up ${pct(recent / before - 1)} on the previous fortnight (${eff(recent)}).` });
  }

  // Estimates vs tracked actuals on finished items.
  const acc = estimateStats(data, forecast, (t) => ids.has(t.projectId));
  if (acc.count >= 3 && acc.ratio != null) {
    if (acc.ratio > 1.15) {
      out.push({
        tone: 'warn', weight: 55,
        title: `Finished items took ${Math.round((acc.ratio - 1) * 100)}% longer than estimated (${acc.count} items) — remaining estimates may be optimistic.`,
        detail: acc.suggestedContingency != null && acc.suggestedContingency > data.settings.contingency
          ? `Your buffer is ${data.settings.contingency}%; your track record suggests ${acc.suggestedContingency}%.`
          : `The buffered forecast already adds ${data.settings.contingency}%.`,
      });
    } else if (acc.ratio < 0.85) {
      out.push({ tone: 'good', weight: 8, title: `Finished items came in ${Math.round((1 - acc.ratio) * 100)}% under estimate (${acc.count} items) — you may be over-estimating.` });
    }
  }

  // Allocations (parallel mode) adding up to more than your time.
  if (data.settings.scheduleMode === 'allocation') {
    const mine = data.projects.filter((p) => p.status === 'active').map((p) => p.members.find((m) => m.userId === data.me.id)?.allocation ?? 0);
    const sum = mine.reduce((s, a) => s + a, 0);
    if (sum > 100) out.push({ tone: 'info', weight: 20, title: `Your project allocations add up to ${sum}%.`, detail: 'They are treated as relative weights, so each project gets proportionally less than its number suggests.' });
  }

  // Leave that lands before the latest finish.
  const horizon = projects.map((p) => forecast.projects[p.id]?.end).filter(Boolean).sort().pop() as string | undefined;
  if (horizon) {
    const cal = makeCalendar(data);
    for (const a of data.absences.filter((x) => x.end >= today && x.start <= horizon)) {
      let lost = 0;
      for (let d = a.start < today ? today : a.start; d <= a.end; d = addDays(d, 1)) if (cal.isWorkingDay(d)) lost += a.hoursOff ?? hpd;
      if (lost >= hpd / 2) {
        out.push({
          tone: 'info', weight: 18,
          title: `Your ${a.type.toLowerCase()} ${a.start === a.end ? `on ${fmtShort(a.start)}` : `${fmtShort(a.start)}–${fmtShort(a.end)}`} removes ${eff(lost)} of capacity before the work finishes.`,
          detail: 'Already included in the forecast.',
        });
      }
    }
    const wd = workingDaysInclusive(cal, today, horizon);
    if (wd > 0 && !out.some((i) => i.tone === 'bad')) {
      out.push({ tone: 'good', weight: 5, title: `No hard risks right now — ${wd} working days of planned work remain.` });
    }
  }

  return out.sort((a, b) => TONE_ORDER[a.tone] - TONE_ORDER[b.tone] || b.weight - a.weight).slice(0, 9);
}
