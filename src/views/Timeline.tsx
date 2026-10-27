import { useEffect, useRef, useState } from 'react';
import type { Project, Task, UI } from '../types';
import { addDays, diffDays, dow, fmtDate, parseISO } from '../dates';
import { filterTasks, taskKey, useStore } from '../store';
import { Empty, fmtDuration, fmtEffort } from '../ui';


type Zoom = 'day' | 'week' | 'month';
const DAY_W: Record<Zoom, number> = { day: 28, week: 12, month: 4 };
// Narrower label column on phones so the bars get the space.
const labelWidth = () => (typeof window !== 'undefined' && window.matchMedia('(max-width: 720px)').matches ? 140 : 280);

type Row = { kind: 'project'; p: Project } | { kind: 'task'; p: Project; t: Task };

export function Timeline({ ui }: { ui: UI }) {
  const { data, forecast, today, cal } = useStore();
  const hpd = data.settings.hoursPerDay;
  const [zoom, setZoom] = useState<Zoom>('day');
  const [LABEL_W, setLabelW] = useState(labelWidth);
  useEffect(() => {
    const onResize = () => setLabelW(labelWidth());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const [showDone, setShowDone] = useState(false);
  const dw = DAY_W[zoom];
  // Open scrolled to today (a few days of context on the left) rather than the start of history.
  const scroller = useRef<HTMLDivElement>(null);
  const todayX = useRef(0);
  useEffect(() => {
    if (scroller.current) scroller.current.scrollLeft = Math.max(0, todayX.current - 4 * dw);
  }, [dw, ui.projectId]);

  const projects = data.projects.filter((p) => !ui.projectId || p.id === ui.projectId);
  const tasks = filterTasks(data, ui);
  const rows: Row[] = [];
  const dates: string[] = [today, addDays(today, 14)];
  const floor = addDays(today, -60);
  for (const p of projects) {
    const ts = tasks.filter((t) => t.projectId === p.id && (showDone || t.status !== 'done'));
    rows.push({ kind: 'project', p });
    ts.forEach((t) => rows.push({ kind: 'task', p, t }));
    const pf = forecast.projects[p.id];
    for (const d of [pf?.end, p.targetDate, p.baseline?.endDate]) if (d) dates.push(d);
    if (p.startDate) dates.push(p.startDate > floor ? p.startDate : floor);
    for (const t of ts) {
      const f = forecast.tasks[t.id];
      dates.push(t.createdAt > floor ? t.createdAt : floor);
      if (f?.end) dates.push(f.end);
      if (showDone && t.doneAt && t.doneAt > floor) dates.push(t.doneAt);
    }
  }
  if (!rows.length) return <Empty>No projects to show.</Empty>;

  dates.sort();
  const start = addDays(dates[0], -3);
  const end = addDays(dates[dates.length - 1], 10);
  const n = diffDays(start, end) + 1;
  const days = Array.from({ length: n }, (_, i) => addDays(start, i));
  const x = (d: string) => diffDays(start, d) * dw;
  const width = n * dw;
  todayX.current = x(today);

  const months: { label: string; left: number; width: number }[] = [];
  for (const d of days) {
    const label = parseISO(d).toLocaleDateString('en-GB', { month: zoom === 'month' ? 'short' : 'long', year: 'numeric' });
    const last = months[months.length - 1];
    if (last && last.label === label) last.width += dw;
    else months.push({ label, left: x(d), width: dw });
  }

  const stripes = days
    .map((d) => {
      if (cal.holiday(d)) return { d, cls: 'hol' };
      if (!cal.isWorkingDay(d)) return { d, cls: 'off' };
      const c = cal.capacity(d);
      if (c <= 0) return { d, cls: 'abs' };
      if (c < hpd) return { d, cls: 'abs partial' };
      return null;
    })
    .filter((s): s is { d: string; cls: string } => !!s);

  const bar = (s: string, e: string) => ({ left: x(s), width: (diffDays(s, e) + 1) * dw });
  const clip = (d: string) => (d < start ? start : d);

  // Tracked time per item per day: everyone's completed sessions, plus clocks running now.
  const now = Date.now();
  const workedOn = (taskId: string) => {
    const days = { ...data.time.worked[taskId] };
    for (const r of data.time.running) if (r.taskId === taskId) days[today] = (days[today] ?? 0) + Math.max(0, (now - Date.parse(r.start)) / 1000);
    return days;
  };

  /** What actually happened: waiting since it was added, in flight once started, darker on days with tracked work. */
  const history = (t: Task, color: string) => {
    const days = workedOn(t.id);
    const tracked = Object.values(days).reduce((a, b) => a + b, 0);
    const until = t.doneAt ?? today;
    const waitEnd = t.startedAt ? addDays(t.startedAt, -1) : today;
    const parts = [];
    if (t.createdAt <= waitEnd && waitEnd >= start) {
      const n = diffDays(t.createdAt, waitEnd) + 1;
      parts.push(
        <div key="wait" className="tl-hist wait" style={bar(clip(t.createdAt), waitEnd)}
          title={`Added ${fmtDate(t.createdAt)}
${t.startedAt ? `Waited ${n} day${n === 1 ? '' : 's'} before starting` : `Not started yet (${n} day${n === 1 ? '' : 's'} so far)`}`} />,
      );
    }
    if (t.startedAt && t.startedAt <= until && until >= start) {
      const n = diffDays(t.startedAt, until) + 1;
      parts.push(
        <div key="flight" className="tl-hist flight" style={bar(clip(t.startedAt), until)}
          title={`Started ${fmtDate(t.startedAt)}${t.doneAt ? ` · done ${fmtDate(t.doneAt)}` : ''}
${n} day${n === 1 ? '' : 's'} ${t.doneAt ? 'from start to done' : 'in progress'} · ${fmtDuration(tracked)} tracked`} />,
      );
    }
    for (const [d, secs] of Object.entries(days)) {
      if (d < start || secs < 60) continue;
      const share = Math.min(1, secs / 3600 / hpd);
      parts.push(
        <div key={d} className="tl-worked" style={{ left: x(d), width: dw, opacity: 0.4 + 0.6 * share }}
          title={`${fmtDate(d)}: ${fmtDuration(secs)} worked`} />,
      );
    }
    return <div className="tl-history" style={{ ['--c' as string]: color }}>{parts}</div>;
  };

  return (
    <div className="timeline-wrap">
      <div className="toolbar">
        <div className="seg">
          {(['day', 'week', 'month'] as Zoom[]).map((z) => (
            <button key={z} className={zoom === z ? 'active' : ''} onClick={() => setZoom(z)}>
              {z[0].toUpperCase() + z.slice(1)}
            </button>
          ))}
        </div>
        <label className="check">
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} /> Show done
        </label>
        <span className="legend">
          <i className="lg off" /> weekend <i className="lg hol" /> holiday <i className="lg abs" /> leave/absence <i className="lg target" /> target{' '}
          <i className="lg baseline" /> baseline <i className="lg today" /> today <i className="lg wait" /> waiting{' '}
          <i className="lg flight" /> in progress <i className="lg worked" /> time tracked
        </span>
      </div>

      <div className="timeline" ref={scroller}>
        <div className="tl-inner" style={{ width: LABEL_W + width }}>
          <div className="tl-header">
            <div className="tl-label" style={{ width: LABEL_W }} />
            <div className="tl-track" style={{ width }}>
              <div className="tl-months">
                {months.map((m) => (
                  <div key={m.label + m.left} style={{ left: m.left, width: m.width }}>
                    {m.width > 40 ? m.label : ''}
                  </div>
                ))}
              </div>
              <div className="tl-days">
                {zoom !== 'month' &&
                  days.map((d) =>
                    zoom === 'day' ? (
                      <div key={d} style={{ left: x(d), width: dw }} className={cal.isWorkingDay(d) ? '' : 'muted'}>
                        {Number(d.slice(8))}
                      </div>
                    ) : dow(d) === 1 ? (
                      <div key={d} style={{ left: x(d), width: dw * 7 }}>
                        {Number(d.slice(8))}/{Number(d.slice(5, 7))}
                      </div>
                    ) : null,
                  )}
              </div>
            </div>
          </div>

          <div className="tl-body">
            <div className="tl-layer" style={{ left: LABEL_W, width }}>
              {stripes.map((s) => (
                <div key={s.d} className={`stripe ${s.cls}`} style={{ left: x(s.d), width: dw }} />
              ))}
              {today >= start && <div className="today-line" style={{ left: x(today) }} />}
            </div>

            {rows.map((r) => {
              if (r.kind === 'project') {
                const pf = forecast.projects[r.p.id];
                const s = r.p.startDate && r.p.startDate > start ? r.p.startDate : start;
                return (
                  <div key={r.p.id} className="tl-row project-row">
                    <div className="tl-label" style={{ width: LABEL_W }} onClick={() => ui.openProject(r.p.id)}>
                      <span className="dot" style={{ background: r.p.color }} />
                      <strong>{r.p.name}</strong>
                    </div>
                    <div className="tl-track" style={{ width }}>
                      {pf?.end && (
                        <div className="tl-bar summary" style={{ ...bar(s, pf.end), background: r.p.color }} title={`${r.p.name}: forecast ${fmtDate(pf.end)}`} />
                      )}
                      {r.p.targetDate && <div className="marker target" style={{ left: x(r.p.targetDate) + dw / 2 }} title={`Target ${fmtDate(r.p.targetDate)}`} />}
                      {r.p.baseline?.endDate && (
                        <div className="marker baseline" style={{ left: x(r.p.baseline.endDate) + dw / 2 }} title={`Baseline ${fmtDate(r.p.baseline.endDate)}`} />
                      )}
                    </div>
                  </div>
                );
              }
              const f = forecast.tasks[r.t.id];
              const done = r.t.status === 'done';
              return (
                <div key={r.t.id} className="tl-row" onClick={() => ui.openTask(r.t.id)}>
                  <div className="tl-label" style={{ width: LABEL_W }} title={r.t.title}>
                    <span className="key">{taskKey(r.t, data)}</span> {r.t.title}
                  </div>
                  <div className="tl-track" style={{ width }}>
                    {history(r.t, r.p.color)}
                    {!done && f?.start && f.end && (
                      <div
                        className={`tl-bar ${r.t.status === 'blocked' ? 'blocked' : ''}`}
                        style={{ ...bar(f.start, f.end), borderColor: r.p.color }}
                        title={`${r.t.title}\n${fmtDate(f.start)} → ${fmtDate(f.end)}\n${fmtEffort(f.remaining, hpd)} remaining of ${fmtEffort(f.hours, hpd)}`}
                      >
                        <div className="tl-fill" style={{ width: `${r.t.progress}%`, background: r.p.color }} />
                        <div className="tl-rest" style={{ background: r.p.color }} />
                      </div>
                    )}
                    {done && r.t.doneAt && r.t.doneAt >= start && <div className="done-dot" style={{ left: x(r.t.doneAt) + dw / 2, background: r.p.color }} title={`Done ${fmtDate(r.t.doneAt)}`} />}
                    {f?.unscheduled && <span className="text-bad small tl-note">unscheduled — check dependencies</span>}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
