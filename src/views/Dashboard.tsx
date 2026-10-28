import { useMemo, useState } from 'react';
import type { Project, UI } from '../types';
import { STATUS_LABEL } from '../types';
import { BurnPoint, makeCalendar, workingDaysDiff } from '../forecast';
import { addDays, diffDays, dow, fmtDate, fmtShort, startOfWeek } from '../dates';
import { filterTasks, personName, taskKey, useStore } from '../store';
import { Avatar, AvatarStack, Chip, Empty, fmtDuration, fmtEffort, fmtVariance, healthOf, pct, ProgressBar, StatusIcon, Tone } from '../ui';
import { ColumnChart, LineChart, Series } from '../charts';
import { buildInsights, snapshotAt } from '../insights';
import { sampleBulk } from '../seed';
import { estimateStats } from '../estimates';
import { PeopleMenu } from '../PeopleMenu';

const TONE_LABEL = { bad: 'Risk', warn: 'Watch', info: 'Note', good: 'Good' } as const;

function StatTile(props: { label: string; value: string; sub?: string; delta?: { text: string; tone: Tone } | null; hero?: boolean; valueTone?: string; children?: React.ReactNode }) {
  return (
    <div className={`kpi ${props.hero ? 'hero-kpi' : ''}`}>
      <div className="kpi-label">{props.label}</div>
      <div className={`kpi-value ${props.valueTone ?? ''}`}>{props.value}</div>
      {props.delta && <div className={`kpi-delta ${props.delta.tone}`}>{props.delta.text}</div>}
      {props.sub && <div className="kpi-sub">{props.sub}</div>}
      {props.children}
    </div>
  );
}

/** Value of a step series at `d` (carry the last point forward; 0 once finished). */
function at(points: BurnPoint[], d: string): number {
  let v = points.length ? points[0].remaining : 0;
  for (const p of points) {
    if (p.date > d) break;
    v = p.remaining;
  }
  return v;
}

export function Dashboard({ ui }: { ui: UI }) {
  const { data, forecast, buffered, today, cal, actions, canEdit } = useStore();
  const [loadingSample, setLoadingSample] = useState(false);
  const hpd = data.settings.hoursPerDay;
  const eff = (h: number) => fmtEffort(h, hpd);
  const projects = data.projects.filter((p) => !ui.projectId || p.id === ui.projectId);
  const tasks = filterTasks(data, ui);
  const open = tasks.filter((t) => t.status !== 'done');
  const weekAgo = addDays(today, -7);

  const pfs = projects.map((p) => forecast.projects[p.id]).filter(Boolean);
  const total = pfs.reduce((s, f) => s + f.totalHours, 0);
  const done = pfs.reduce((s, f) => s + f.doneHours, 0);
  const remaining = pfs.reduce((s, f) => s + f.remainingHours, 0);
  const original = pfs.reduce((s, f) => s + f.originalHours, 0);
  const added = pfs.reduce((s, f) => s + f.addedHours, 0);
  const active = projects.filter((p) => p.status === 'active' && forecast.projects[p.id]?.openCount);
  const latest = (xs: (string | null | undefined)[]) => (xs.filter(Boolean) as string[]).sort().pop() ?? null;
  const end = latest(active.map((p) => forecast.projects[p.id]?.end));
  const bufferedEnd = latest(active.map((p) => buffered.projects[p.id]?.end));
  const unscheduled = active.some((p) => forecast.projects[p.id]?.unscheduled);

  // Week-over-week deltas from daily snapshots.
  const prevSnaps = active.map((p) => snapshotAt(p, weekAgo));
  const havePrev = active.length > 0 && prevSnaps.every(Boolean);
  const prevEnd = havePrev ? latest(prevSnaps.map((s) => s!.forecastEnd)) : null;
  const prevRemaining = havePrev ? prevSnaps.reduce((s, x) => s + x!.remainingHours, 0) : null;
  const prevProgress = havePrev ? (() => {
    const t = prevSnaps.reduce((s, x) => s + x!.totalHours, 0);
    return t ? prevSnaps.reduce((s, x) => s + x!.doneHours, 0) / t : null;
  })() : null;
  const endDelta = end && prevEnd ? workingDaysDiff(cal, prevEnd, end) : null;

  const blockers = open.filter((t) => t.status === 'blocked' || t.blocker.trim());
  const blockedHours = blockers.reduce((s, t) => s + (forecast.tasks[t.id]?.remaining ?? 0), 0);
  const doneRecent = tasks.filter((t) => t.doneAt && t.doneAt > addDays(today, -14));
  const doneRecentHours = doneRecent.reduce((s, t) => s + (forecast.tasks[t.id]?.hours ?? 0), 0);

  const insights = useMemo(() => buildInsights(data, projects, forecast, buffered, today), [data, ui.projectId, forecast, buffered, today]);

  // ── burn-down: actual (snapshots) + projected (simulation), in days ──
  const burn = useMemo(() => {
    const scope = active;
    const projDates = [...new Set(scope.flatMap((p) => forecast.projects[p.id].burn.map((b) => b.date)))].sort();
    const projected = projDates.map((d) => ({ x: d, y: scope.reduce((s, p) => s + at(forecast.projects[p.id].burn, d), 0) / hpd }));
    const from = addDays(today, -60);
    const snapDates = [...new Set(scope.flatMap((p) => p.snapshots.map((s) => s.date)))].filter((d) => d >= from && d <= today).sort();
    const actual = snapDates
      .map((d) => {
        const snaps = scope.map((p) => snapshotAt(p, d));
        return snaps.every(Boolean) ? { x: d, y: snaps.reduce((s, x) => s + x!.remainingHours, 0) / hpd } : null;
      })
      .filter((x): x is { x: string; y: number } => !!x);
    return { projected, actual };
  }, [active.map((p) => p.id).join(), forecast, hpd, today]);

  const burnSeries: Series[] = [
    ...(burn.actual.length > 1 ? [{ id: 'actual', label: 'Actual remaining', color: 'var(--series-1)', points: burn.actual, area: true }] : []),
    { id: 'forecast', label: 'Forecast', color: 'var(--series-1)', points: burn.projected, muted: true },
  ];
  const single = projects.length === 1 ? projects[0] : null;
  const burnMarkers = [
    ...(single?.targetDate ? [{ x: single.targetDate, label: 'Target' }] : []),
    ...(bufferedEnd && bufferedEnd !== end ? [{ x: bufferedEnd, label: `+${data.settings.contingency}%` }] : []),
  ];

  // ── throughput: effort completed per week, last 8 weeks ──
  const thisWeek = startOfWeek(today);
  const weeks = Array.from({ length: 8 }, (_, i) => addDays(thisWeek, (i - 7) * 7));
  const throughput = weeks.map((w) => {
    const items = tasks.filter((t) => t.doneAt && t.doneAt >= w && t.doneAt < addDays(w, 7));
    const hours = items.reduce((s, t) => s + (forecast.tasks[t.id]?.hours ?? 0), 0);
    return { key: w, label: `${Number(w.slice(8))}/${Number(w.slice(5, 7))}`, value: hours / hpd, detail: `Week of ${fmtShort(w)} · ${items.length} item${items.length === 1 ? '' : 's'} done` };
  });
  const completedTasks = tasks.filter((t) => t.doneAt && t.startedAt);
  const cycle = completedTasks.map((t) => diffDays(t.startedAt!, t.doneAt!)).sort((a, b) => a - b);
  const medianCycle = cycle.length ? cycle[Math.floor(cycle.length / 2)] : null;

  // ── forecast drift vs target, per project ──
  const drift: Series[] = projects
    .filter((p) => p.targetDate && p.snapshots.filter((s) => s.forecastEnd).length > 1)
    .slice(0, 4)
    .map((p) => {
      const owner = data.people.find((x) => x.id === p.ownerId);
      const oc = owner ? makeCalendar(owner) : cal;
      return {
        id: p.id,
        label: p.name,
        color: p.color,
        points: p.snapshots.filter((s) => s.forecastEnd && s.date >= addDays(today, -90)).map((s) => ({ x: s.date, y: workingDaysDiff(oc, p.targetDate, s.forecastEnd!) })),
      };
    });

  // ── next up + team ──
  const nextUp = open
    .filter((t) => forecast.tasks[t.id]?.start)
    .sort((a, b) => forecast.tasks[a.id].start!.localeCompare(forecast.tasks[b.id].start!) || a.rank - b.rank)
    .slice(0, 6);
  const memberIds = [...new Set(projects.flatMap((p) => p.members.map((m) => m.userId)))];
  const team = memberIds.map((id) => {
    const here = open.filter((t) => forecast.tasks[t.id]?.who === id).reduce((s, t) => s + (forecast.tasks[t.id]?.remaining ?? 0), 0);
    const pf = forecast.people[id];
    const elsewhere = pf ? Math.max(0, pf.visibleRemaining - here) + pf.externalRemaining : 0;
    const person = data.people.find((x) => x.id === id);
    const nextOff = person?.absences.find((a) => a.end >= today);
    return { id, here, elsewhere, until: pf?.end ?? null, nextOff };
  });

  // Upcoming time off (60 days).
  const horizon = addDays(today, 60);
  const holidays = data.holidays.filter((h) => h.date >= today && h.date <= horizon && data.settings.workDays.includes(dow(h.date)));
  const absences = data.absences.filter((a) => a.end >= today && a.start <= horizon);
  const lostHours = (start: string, endD: string) => {
    let lost = 0;
    for (let d = start < today ? today : start; d <= endD; d = addDays(d, 1)) if (cal.isWorkingDay(d)) lost += hpd - cal.capacity(d);
    return lost;
  };

  if (!data.projects.length) {
    return (
      <div className="welcome panel">
        <h2>Start your first project</h2>
        <p className="muted">Create a project and add items with effort estimates. The forecast is worked out against your hours, holidays and leave.</p>
        <div className="welcome-actions">
          <button className="btn primary" onClick={() => ui.openProject()}>
            New project
          </button>
          <button
            className="btn"
            disabled={loadingSample}
            onClick={async () => {
              setLoadingSample(true);
              await actions.bulkImport(sampleBulk(today, 0)).finally(() => setLoadingSample(false));
            }}
          >
            {loadingSample ? 'Loading…' : 'Load sample projects'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="dash">
      <section className="kpis">
        <StatTile
          hero
          label="Forecast completion"
          value={end ? fmtDate(end) : unscheduled ? 'Unschedulable' : remaining > 0 ? '—' : 'Complete'}
          delta={endDelta == null || endDelta === 0 ? null : { text: `${endDelta > 0 ? '▲' : '▼'} ${Math.abs(endDelta)} wd ${endDelta > 0 ? 'later' : 'sooner'} than last week`, tone: endDelta > 0 ? 'bad' : 'good' }}
          sub={end ? `${workingDaysDiff(cal, today, end)} working days away · with ${data.settings.contingency}% buffer ${fmtShort(bufferedEnd)}` : unscheduled ? 'Check circular dependencies' : undefined}
        />
        <StatTile
          label="Progress by effort"
          value={total ? pct(done / total) : '—'}
          delta={prevProgress != null && total ? (() => {
            const d = Math.round((done / total - prevProgress) * 100);
            return d ? { text: `${d > 0 ? '+' : ''}${d} pts this week`, tone: d > 0 ? 'good' : 'bad' } : null;
          })() : null}
        >
          <ProgressBar value={total ? done / total : 0} />
        </StatTile>
        <StatTile
          label="Remaining effort"
          value={eff(remaining)}
          sub={`of ${eff(total)} · ${open.length} open items`}
          delta={prevRemaining != null && Math.abs(remaining - prevRemaining) >= 0.5 ? {
            text: `${remaining < prevRemaining ? '−' : '+'}${eff(Math.abs(remaining - prevRemaining))} this week`,
            tone: remaining < prevRemaining ? 'good' : 'warn',
          } : null}
        />
        <StatTile label="Done · last 14 days" value={eff(doneRecentHours)} sub={`${doneRecent.length} items${medianCycle != null ? ` · median cycle ${medianCycle}d` : ''}`} />
        <StatTile
          label="Blockers"
          value={String(blockers.length)}
          valueTone={blockers.length ? 'text-bad' : ''}
          sub={blockers.length ? `${eff(blockedHours)} of work stuck` : 'Nothing blocked'}
        />
        <StatTile
          label="Scope added"
          value={`+${eff(added)}`}
          valueTone={added ? 'text-warn' : ''}
          sub={original ? `+${pct(added / original)} on original ${eff(original)}` : 'No original scope yet'}
        />
      </section>

      <div className="dash-grid">
        <section className="panel span-2">
          <div className="section-head">
            <h2>Insights</h2>
            <span className="muted small">Generated from the forecast, history and items</span>
          </div>
          {insights.length === 0 && <Empty>Add items with estimates to see insights.</Empty>}
          <ul className="insights">
            {insights.map((i, n) => (
              <li key={n} className={i.taskId || i.projectId ? 'clickable' : ''} onClick={() => (i.taskId ? ui.openTask(i.taskId) : i.projectId ? ui.openProject(i.projectId) : undefined)}>
                <StatusIcon tone={i.tone} />
                <div>
                  <div className="insight-title">
                    <span className={`insight-tag ${i.tone}`}>{TONE_LABEL[i.tone]}</span>
                    {i.title}
                  </div>
                  {i.detail && <div className="insight-detail">{i.detail}</div>}
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section className="panel">
          <h2>Next up</h2>
          {nextUp.length === 0 && <Empty>Nothing scheduled.</Empty>}
          <ul className="rows">
            {nextUp.map((t) => {
              const f = forecast.tasks[t.id];
              return (
                <li key={t.id} onClick={() => ui.openTask(t.id)}>
                  <div className="next-title">
                    <span className="key">{taskKey(t, data)}</span> {t.title}
                    <div className="small muted">
                      {STATUS_LABEL[t.status]} · {eff(f.remaining)} left
                    </div>
                  </div>
                  <div className="right small muted">
                    {fmtShort(f.start)} → {fmtShort(f.end)}
                    <div>
                      <Avatar data={data} userId={f.who} size={18} />
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      </div>

      <div className="dash-grid">
        <section className="panel span-2">
          <div className="section-head">
            <h2>Burn-down</h2>
            <span className="muted small">{single ? single.name : 'All active projects'} · remaining effort in days</span>
          </div>
          <LineChart
            series={burnSeries}
            markers={burnMarkers}
            format={(v) => `${Math.round(v * 10) / 10}d`}
            empty="Add open items with estimates to see the burn-down."
          />
        </section>
        <section className="panel">
          <div className="section-head">
            <h2>Throughput</h2>
            <span className="muted small">Effort completed per week</span>
          </div>
          <ColumnChart bars={throughput} format={(v) => `${Math.round(v * 10) / 10}d`} />
        </section>
      </div>

      <section className="panel">
        <div className="section-head">
          <h2>Forecast drift</h2>
          <span className="muted small">Working days late (+) or early (−) against target, as forecast on each day</span>
        </div>
        <LineChart
          series={drift}
          height={190}
          zeroLabel="Target"
          format={(v) => `${v > 0 ? '+' : ''}${v}`}
          empty="Drift appears once a project with a target date has a few days of history."
        />
      </section>

      <EstimateAccuracy projectIds={projects.map((p) => p.id)} ui={ui} />

      <section>
        <div className="section-head">
          <h2>Projects</h2>
          <button className="btn" onClick={() => ui.openProject()}>
            New project
          </button>
        </div>
        <div className="project-grid">
          {projects.map((p) => (
            <ProjectCard key={p.id} p={p} ui={ui} canEdit={canEdit(p.id)} onBaseline={() => (!p.baseline || confirm(`Replace the baseline captured on ${fmtDate(p.baseline.capturedAt)}?`)) && actions.setBaseline(p.id)} />
          ))}
        </div>
      </section>

      {team.length > 1 && (
        <section className="panel">
          <div className="section-head">
            <h2>Team workload</h2>
            <span className="muted small">Remaining effort per person, including their other projects</span>
          </div>
          <div className="table-scroll">
            <table className="table compact">
              <thead>
                <tr>
                  <th>Person</th>
                  <th className="num">Here</th>
                  <th className="num">Other projects</th>
                  <th>Busy until</th>
                  <th>Next time off</th>
                </tr>
              </thead>
              <tbody>
                {team.map((m) => (
                  <tr key={m.id}>
                    <td>
                      <span className="person">
                        <Avatar data={data} userId={m.id} /> {personName(data, m.id)}
                      </span>
                    </td>
                    <td className="num">{eff(m.here)}</td>
                    <td className="num muted">{eff(m.elsewhere)}</td>
                    <td>{fmtDate(m.until)}</td>
                    <td className="muted">{m.nextOff ? `${m.nextOff.type} · ${fmtShort(m.nextOff.start)}${m.nextOff.end !== m.nextOff.start ? `–${fmtShort(m.nextOff.end)}` : ''}` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <div className="two-col">
        <section className="panel">
          <h2>Blockers</h2>
          {blockers.length === 0 && <Empty>Nothing blocked.</Empty>}
          <ul className="rows">
            {blockers.map((t) => (
              <li key={t.id} onClick={() => ui.openTask(t.id)}>
                <div>
                  <span className="key">{taskKey(t, data)}</span> {t.title}
                  <div className="text-bad small">{t.blocker || 'No reason recorded'}</div>
                </div>
                <div className="right small muted">
                  {t.blockedSince ? `${diffDays(t.blockedSince, today)}d blocked` : t.status === 'blocked' ? 'Blocked' : 'Has blocker'}
                  <div>{eff(forecast.tasks[t.id]?.remaining ?? 0)}</div>
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section className="panel">
          <h2>Your time off · next 60 days</h2>
          {holidays.length + absences.length === 0 && <Empty>No holidays or leave in the next 60 days.</Empty>}
          <ul className="rows">
            {holidays.map((h) => (
              <li key={h.id}>
                <div>
                  <Chip tone="info">Holiday</Chip> {h.name}
                </div>
                <div className="right small muted">{fmtShort(h.date)}</div>
              </li>
            ))}
            {absences.map((a) => (
              <li key={a.id}>
                <div>
                  <Chip>{a.type}</Chip> {a.note}
                </div>
                <div className="right small muted">
                  {a.start === a.end ? fmtShort(a.start) : `${fmtShort(a.start)} – ${fmtShort(a.end)}`}
                  <div>−{eff(lostHours(a.start, a.end))}</div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}

/** Who's on the project and what share of their time it gets, at a glance. */
function Allocation({ p, onEdit }: { p: Project; onEdit?(): void }) {
  const { data } = useStore();
  const parallel = data.settings.scheduleMode === 'allocation';
  // Allocations are relative weights per person: over 100% in total, each project gets proportionally less.
  const totalFor = (userId: string) =>
    data.projects.filter((x) => x.status === 'active').reduce((sum, x) => sum + (x.members.find((m) => m.userId === userId)?.allocation ?? 0), 0);
  const members = [...p.members].sort((a, b) => +(b.userId === data.me.id) - +(a.userId === data.me.id) || b.allocation - a.allocation);
  if (!members.length) return null;
  return (
    <div
      className={`alloc-strip ${parallel ? '' : 'is-queue'} ${onEdit ? 'is-editable' : ''}`}
      title={`${parallel ? 'Share of each person\'s time for this project' : 'Shares only split your day in parallel scheduling mode; 0% takes a project out of your plan in either mode'}${onEdit ? '. Click to change yours.' : ''}`}
      role={onEdit ? 'button' : undefined}
      tabIndex={onEdit ? 0 : undefined}
      onClick={onEdit}
      onKeyDown={(e) => onEdit && (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onEdit())}
    >
      {members.map((m) => {
        const total = p.status === 'active' ? totalFor(m.userId) : 0;
        const effective = total > 100 ? Math.round((m.allocation / total) * 100) : null;
        const me = m.userId === data.me.id;
        return (
          <span key={m.userId} className={`alloc ${me ? 'mine' : ''}`} title={effective != null ? `${m.allocation}% of ${total}% allocated in total, so about ${effective}% of their time` : undefined}>
            <Avatar data={data} userId={m.userId} size={20} />
            <span className="alloc-name">{me ? 'You' : m.displayName.split(' ')[0]}</span>
            <span className="alloc-bar">
              <span style={{ width: `${Math.min(100, effective ?? m.allocation)}%`, background: p.color }} />
            </span>
            <strong>{m.allocation}%</strong>
            {effective != null && <span className="alloc-eff">≈{effective}%</span>}
          </span>
        );
      })}
    </div>
  );
}

function ProjectCard({ p, ui, canEdit, onBaseline }: { p: Project; ui: UI; canEdit: boolean; onBaseline(): void }) {
  const { data, forecast, buffered } = useStore();
  const hpd = data.settings.hoursPerDay;
  const eff = (h: number) => fmtEffort(h, hpd);
  const pf = forecast.projects[p.id];
  const bf = buffered.projects[p.id];
  const h = healthOf(p, pf);
  const driver = pf?.driverId ? data.tasks.find((t) => t.id === pf.driverId) : undefined;
  const paceTone = pf?.neededPerDay != null && pf.plannedPerDay != null ? (pf.neededPerDay > pf.plannedPerDay * 1.02 ? 'text-bad' : 'text-good') : '';
  return (
    <article className="project-card" style={{ borderTopColor: p.color }}>
      <header>
        <div>
          <span className="key">{p.key}</span>
          {p.myRole !== 'owner' && <span className="role-tag">{p.myRole === 'editor' ? 'Shared with you' : 'View only'}</span>}
          <h3>{p.name}</h3>
        </div>
        <Chip tone={h.tone}>{h.label}</Chip>
      </header>
      <Allocation p={p} onEdit={p.status === 'active' ? () => ui.openAllocation(p.id) : undefined} />
      <div className="progress-row">
        <ProgressBar value={pf?.progress ?? 0} color={p.color} marker={pf?.elapsed} />
        <strong>{pct(pf?.progress ?? 0)}</strong>
      </div>
      {pf?.elapsed != null && (
        <div className="muted small">
          Work done {pct(pf.progress)} vs time elapsed {pct(pf.elapsed)}
        </div>
      )}
      <dl className="facts">
        <dt>Forecast finish</dt>
        <dd>
          {fmtDate(pf?.end)}
          {bf?.end && pf?.end && bf.end !== pf.end && <span className="muted"> · +{data.settings.contingency}%: {fmtShort(bf.end)}</span>}
        </dd>
        <dt>Target</dt>
        <dd>
          {fmtDate(p.targetDate)} {pf?.varianceTarget != null && <span className={pf.varianceTarget > 0 ? 'text-bad' : 'text-good'}>({fmtVariance(pf.varianceTarget)})</span>}
        </dd>
        <dt>Baseline</dt>
        <dd>
          {p.baseline ? (
            <>
              {fmtDate(p.baseline.endDate)} {pf?.varianceBaseline != null && <span className={pf.varianceBaseline > 0 ? 'text-bad' : 'text-good'}>({fmtVariance(pf.varianceBaseline)})</span>}
            </>
          ) : (
            <span className="muted">not set</span>
          )}
        </dd>
        {pf?.neededPerDay != null && pf.plannedPerDay != null && (
          <>
            <dt>Pace</dt>
            <dd>
              <span className={paceTone}>{pf.neededPerDay === Infinity ? 'target passed' : `need ${pf.neededPerDay.toFixed(1)}h/day`}</span>
              <span className="muted"> · plan {pf.plannedPerDay.toFixed(1)}h/day</span>
            </dd>
          </>
        )}
        <dt>Remaining</dt>
        <dd>
          {eff(pf?.remainingHours ?? 0)} · {pf?.openCount ?? 0} open · {pf?.doneCount ?? 0} done
        </dd>
        <dt>Scope</dt>
        <dd>
          {eff(pf?.originalHours ?? 0)} original
          {pf?.addedHours ? <span className="text-warn"> + {eff(pf.addedHours)} added</span> : null}
        </dd>
        {driver && (
          <>
            <dt>Finish set by</dt>
            <dd className="ellipsis" title={driver.title}>
              {taskKey(driver, data)} {driver.title}
            </dd>
          </>
        )}
      </dl>
      <footer>
        <button className="btn ghost" onClick={() => ui.openProject(p.id)}>
          {canEdit ? 'Edit' : 'Details'}
        </button>
        {canEdit && (
          <button className="btn ghost" title="Snapshot today's forecast; items added after this count as added scope" onClick={onBaseline}>
            {p.baseline ? 'Re-baseline' : 'Set baseline'}
          </button>
        )}
        <span className="spacer" />
        {pf?.blockedCount ? <Chip tone="bad">{pf.blockedCount} blocked</Chip> : null}
        <PeopleMenu project={p} />
      </footer>
    </article>
  );
}

/** Estimate vs actual on finished items, so future estimates (and the buffer) can be calibrated. */
function EstimateAccuracy({ projectIds, ui }: { projectIds: string[]; ui: UI }) {
  const { data, forecast, actions } = useStore();
  const ids = new Set(projectIds);
  const s = estimateStats(data, forecast, (t) => ids.has(t.projectId));
  const pctOff = s.ratio != null ? Math.round((s.ratio - 1) * 100) : 0;
  const maxRatio = Math.max(1.5, ...s.byType.map((b) => b.ratio));
  const suggest = s.suggestedContingency != null && Math.abs(s.suggestedContingency - data.settings.contingency) >= 10 ? s.suggestedContingency : null;

  return (
    <section className="panel">
      <div className="section-head">
        <h2>Estimate vs actual</h2>
        <span className="muted small">Finished items with tracked time</span>
      </div>
      {s.count === 0 ? (
        <Empty>Use the clock on the Today view. Once tracked items are finished, you'll see how actual time compares with your estimates.</Empty>
      ) : (
        <div className="accuracy">
          <div className="accuracy-headline">
            <div className={`accuracy-ratio ${pctOff > 10 ? 'text-bad' : pctOff < -10 ? 'text-good' : ''}`}>{s.ratio!.toFixed(2)}×</div>
            <div>
              <div className="accuracy-text">
                {pctOff > 0 ? `Items took ${pctOff}% longer than estimated` : pctOff < 0 ? `Items came in ${-pctOff}% under estimate` : 'Spot on — actuals match estimates'}
              </div>
              <div className="small muted">
                {s.count} item{s.count === 1 ? '' : 's'} · {fmtDuration(s.actualSecs)} tracked vs {fmtDuration(s.estimateSecs)} estimated
                {s.onOrUnder != null && ` · ${pct(s.onOrUnder)} on or under estimate`}
              </div>
              {suggest != null && (
                <div className="accuracy-suggest">
                  Your buffer is {data.settings.contingency}%; your track record suggests about {suggest}%.
                  <button className="btn ghost" onClick={() => actions.updateSettings({ contingency: suggest })}>
                    Use {suggest}%
                  </button>
                </div>
              )}
            </div>
          </div>
          <div className="accuracy-cols">
            <div>
              <div className="label">By type (actual ÷ estimate)</div>
              <ul className="ratio-bars">
                {s.byType.map((b) => (
                  <li key={b.type} title={`${b.count} item${b.count === 1 ? '' : 's'}`}>
                    <span className="ratio-name">{b.type}</span>
                    <span className="ratio-track">
                      <span className={`ratio-fill ${b.ratio > 1 ? 'over' : ''}`} style={{ width: `${(b.ratio / maxRatio) * 100}%` }} />
                      <span className="ratio-one" style={{ left: `${(1 / maxRatio) * 100}%` }} title="Estimate" />
                    </span>
                    <span className="ratio-val">{b.ratio.toFixed(2)}×</span>
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <div className="label">Biggest overruns</div>
              {s.worst.length === 0 ? (
                <p className="small muted">None — everything finished within its estimate.</p>
              ) : (
                <ul className="rows">
                  {s.worst.map((w) => (
                    <li key={w.task.id} onClick={() => ui.openTask(w.task.id)}>
                      <div className="next-title">
                        <span className="key">{taskKey(w.task, data)}</span> {w.task.title}
                      </div>
                      <div className="right small">
                        <span className="text-bad">+{Math.round((w.ratio - 1) * 100)}%</span>
                        <div className="muted">
                          {fmtDuration(w.actualSecs)} / {fmtDuration(w.estimateSecs)}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
