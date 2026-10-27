import { useEffect, useRef, useState } from 'react';
import type { Project, Task, UI } from '../types';
import { addDays, diffDays, dow, fmtDate, parseISO, toISO } from '../dates';
import { filterTasks, personName, taskKey, useStore } from '../store';
import { Empty, fmtDuration, fmtEffort } from '../ui';


type Zoom = 'hour' | 'day' | 'week' | 'month';
const DAY_W: Record<Exclude<Zoom, 'hour'>, number> = { day: 28, week: 12, month: 4 };
/** 24h zoom: pixels per hour across the whole day. */
const HOUR_W = 30;
const ZOOM_LABEL: Record<Zoom, string> = { hour: '24h', day: 'Day', week: 'Week', month: 'Month' };
const hourOf = (d: Date) => d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600;
const timeOf = (d: Date) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

interface Session { taskId: string; userId: string; start: Date; end: Date; running: boolean }

/** Split a session at local midnights so each piece sits inside one day. */
function* byDay(s: Session) {
  let from = s.start;
  while (from < s.end) {
    const midnight = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1);
    const to = s.end < midnight ? s.end : midnight;
    yield { day: toISO(from), from, to };
    from = to;
  }
}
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
  const hourly = zoom === 'hour';
  const now = Date.now();
  const nowDate = new Date(now);

  // Every tracked session on visible items: yours (live from the store) and collaborators'.
  const sessions: Session[] = [
    ...data.time.entries.map((e) => ({ taskId: e.taskId, userId: data.me.id, start: e.start, end: e.end })),
    ...data.time.others,
  ].map((e) => ({ taskId: e.taskId, userId: e.userId, start: new Date(e.start), end: e.end ? new Date(e.end) : nowDate, running: !e.end }));

  const dw = hourly ? 24 * HOUR_W : DAY_W[zoom];
  // Open scrolled to today (a few days of context on the left) rather than the start of history.
  const scroller = useRef<HTMLDivElement>(null);
  const todayX = useRef(0);
  useEffect(() => {
    if (scroller.current) scroller.current.scrollLeft = Math.max(0, todayX.current - (hourly ? dw / 3 : 4 * dw));
  }, [dw, hourly, ui.projectId]);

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
  /** Exact position of a moment (24h zoom): its day, plus the time of day. */
  const xAt = (d: Date) => x(toISO(d)) + hourOf(d) * HOUR_W;
  const width = n * dw;
  todayX.current = hourly ? xAt(nowDate) : x(today);

  const months: { label: string; left: number; width: number }[] = [];
  for (const d of days) {
    const label = hourly
      ? parseISO(d).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
      : parseISO(d).toLocaleDateString('en-GB', { month: zoom === 'month' ? 'short' : 'long', year: 'numeric' });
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
  const workedOn = (taskId: string) => {
    const days = { ...data.time.worked[taskId] };
    for (const r of data.time.running) if (r.taskId === taskId) days[today] = (days[today] ?? 0) + Math.max(0, (now - Date.parse(r.start)) / 1000);
    return days;
  };

  /** What actually happened: a cloudy band for the item's life (added → done, or today), solid where effort was tracked. */
  const history = (t: Task, color: string) => {
    const days = workedOn(t.id);
    const tracked = Object.values(days).reduce((a, b) => a + b, 0);
    const worked = Object.values(days).filter((secs) => secs >= 60).length;
    const until = t.doneAt ?? today;
    const parts = [];
    if (t.createdAt <= until && until >= start) {
      const span = diffDays(t.createdAt, until) + 1;
      const lines = [
        `Added ${fmtDate(t.createdAt)}${t.startedAt ? ` · started ${fmtDate(t.startedAt)}` : ''}${t.doneAt ? ` · done ${fmtDate(t.doneAt)}` : ''}`,
        `${fmtDuration(tracked)} tracked on ${worked} of ${span} day${span === 1 ? '' : 's'}`,
      ];
      parts.push(<div key="life" className="tl-hist" style={bar(clip(t.createdAt), until)} title={lines.join('\n')} />);
    }
    if (hourly) {
      // Each start → pause at its real time of day.
      for (const s of sessions) {
        if (s.taskId !== t.id) continue;
        const secs = (s.end.getTime() - s.start.getTime()) / 1000;
        if (secs < 60 && !s.running) continue;
        const tip = `${personName(data, s.userId)}: ${timeOf(s.start)}–${s.running ? 'now' : timeOf(s.end)} · ${fmtDuration(secs)}`;
        for (const piece of byDay(s)) {
          if (piece.day < start) continue;
          const left = xAt(piece.from);
          const right = toISO(piece.to) === piece.day ? xAt(piece.to) : x(piece.day) + dw; // runs to midnight
          parts.push(
            <div key={`${s.start.getTime()}-${s.userId}-${piece.day}`} className={`tl-worked ${s.running ? 'live' : ''}`}
              style={{ left, width: Math.max(3, right - left) }} title={`${fmtDate(piece.day)}\n${tip}`} />,
          );
        }
      }
    } else {
      for (const [d, secs] of Object.entries(days)) {
        if (d < start || secs < 60) continue;
        parts.push(<div key={d} className="tl-worked" style={{ left: x(d), width: dw }} title={`${fmtDate(d)}: ${fmtDuration(secs)} worked`} />);
      }
    }
    return <div className="tl-history" style={{ ['--c' as string]: color }}>{parts}</div>;
  };

  return (
    <div className="timeline-wrap">
      <div className="toolbar">
        <div className="seg">
          {(['hour', 'day', 'week', 'month'] as Zoom[]).map((z) => (
            <button key={z} className={zoom === z ? 'active' : ''} onClick={() => setZoom(z)}>
              {ZOOM_LABEL[z]}
            </button>
          ))}
        </div>
        <label className="check">
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} /> Show done
        </label>
        <span className="legend">
          <i className="lg off" /> weekend <i className="lg hol" /> holiday <i className="lg abs" /> leave/absence <i className="lg target" /> target{' '}
          <i className="lg baseline" /> baseline <i className="lg today" /> today <i className="lg plan" /> planned{' '}
          <i className="lg wait" /> open, no effort <i className="lg worked" /> effort logged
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
                {hourly &&
                  days.flatMap((d) =>
                    Array.from({ length: 24 }, (_, i) => (
                      <div key={`${d}-${i}`} style={{ left: x(d) + i * HOUR_W, width: HOUR_W }} className={cal.isWorkingDay(d) ? '' : 'muted'}>
                        {String(i).padStart(2, '0')}
                      </div>
                    )),
                  )}
                {!hourly && zoom !== 'month' &&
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
            <div className={`tl-layer ${hourly ? 'hourly' : ''}`} style={{ left: LABEL_W, width, ['--hour' as string]: `${HOUR_W}px`, ['--day' as string]: `${dw}px` }}>
              {stripes.map((s) => (
                <div key={s.d} className={`stripe ${s.cls}`} style={{ left: x(s.d), width: dw }} />
              ))}
              {today >= start && <div className="today-line" style={{ left: todayX.current }} />}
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
                        title={`${r.t.title} (planned)\n${fmtDate(f.start)} → ${fmtDate(f.end)}\n${fmtEffort(f.remaining, hpd)} remaining of ${fmtEffort(f.hours, hpd)} · ${r.t.progress}% done`}
                      >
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
