import { useEffect, useMemo, useState } from 'react';
import type { AppData, Task, User } from '../types';
import { STATUS_LABEL } from '../types';
import { api, ApiError } from '../api';
import { computeForecast, makeCalendar } from '../forecast';
import { addDays, fmtDate, fmtShort, startOfWeek, todayISO } from '../dates';
import { resolveData, taskKey, useStore } from '../store';
import { Avatar, Chip, Empty, fmtClock, fmtDuration, fmtEffort, healthOf, pct, ProgressBar } from '../ui';
import { useNow } from './Today';

const PICK_KEY = 'tracker.team.person';
const POLL_MS = 60_000;

/** Managers: what each person who added you is working on, at a glance (read-only). */
export function Team() {
  const { data, actions } = useStore();
  const reports = data.reports;
  const [picked, setPicked] = useState(() => {
    try {
      return localStorage.getItem(PICK_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const person = reports.find((r) => r.id === picked) ?? reports[0];
  const pick = (id: string) => {
    setPicked(id);
    try {
      localStorage.setItem(PICK_KEY, id);
    } catch {
      /* per-device convenience only */
    }
  };

  if (!person)
    return (
      <section className="panel">
        <Empty>
          Nobody has added you as their manager yet. They can do it from their account (click their avatar, then "Managers") using your username{' '}
          <strong>{data.me.username}</strong>.
        </Empty>
      </section>
    );

  return (
    <div className="team">
      {reports.length > 1 && (
        <div className="seg team-pick" role="tablist" aria-label="Person">
          {reports.map((r) => (
            <button key={r.id} role="tab" aria-selected={r.id === person.id} className={r.id === person.id ? 'active' : ''} onClick={() => pick(r.id)}>
              {r.displayName}
            </button>
          ))}
        </div>
      )}
      <Report key={person.id} person={person} onStop={() => confirm(`Stop seeing ${person.displayName}'s work? They can add you again later.`) && actions.stopManaging(person.id)} />
    </div>
  );
}

function useReport(id: string) {
  const [state, setState] = useState<{ data?: AppData; error?: string; at?: number }>({});
  useEffect(() => {
    let live = true;
    const load = () =>
      api<AppData>('GET', `/reports/${id}/workspace?tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`)
        .then((d) => live && setState({ data: resolveData(d), at: Date.now() }))
        .catch((e: ApiError) => live && setState((s) => ({ ...s, error: e.status === 0 ? 'Offline — showing the last copy.' : e.message })));
    load();
    const iv = setInterval(load, POLL_MS);
    window.addEventListener('focus', load);
    return () => {
      live = false;
      clearInterval(iv);
      window.removeEventListener('focus', load);
    };
  }, [id]);
  return state;
}

function Report({ person, onStop }: { person: User; onStop(): void }) {
  const { data: rd, error } = useReport(person.id);
  const [today] = useState(todayISO);
  const forecast = useMemo(() => (rd ? computeForecast(rd, today) : null), [rd, today]);
  const cal = useMemo(() => (rd ? makeCalendar(rd) : null), [rd]);
  const running = rd?.time.entries.find((e) => !e.end);
  const now = useNow(!!running);

  if (!rd || !forecast || !cal) return <section className="panel">{error ? <Empty>{error}</Empty> : <p className="muted">Loading {person.displayName}'s work…</p>}</section>;

  const id = rd.me.id;
  const hpd = rd.settings.hoursPerDay;
  const projectOf = (t: Task) => rd.projects.find((p) => p.id === t.projectId);
  const theirs = rd.tasks.filter((t) => forecast.tasks[t.id]?.who === id);
  const open = theirs.filter((t) => t.status !== 'done' && projectOf(t)?.status === 'active');
  const runningTask = running && rd.tasks.find((t) => t.id === running.taskId);

  // Their own time (entries are theirs: the workspace is built for them).
  const localDay = (iso: string) => {
    const d = new Date(iso);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const trackedOn = (from: string, to: string) =>
    rd.time.entries.filter((e) => localDay(e.start) >= from && localDay(e.start) <= to).reduce((s, e) => s + ((e.end ? Date.parse(e.end) : now) - Date.parse(e.start)) / 1000, 0);
  const weekStart = startOfWeek(today);
  const trackedToday = trackedOn(today, today);
  const trackedWeek = trackedOn(weekStart, today);
  const lastEntry = [...rd.time.entries].filter((e) => e.end).sort((a, b) => b.end!.localeCompare(a.end!))[0];

  const capacity = cal.capacity(today);
  const offToday = cal.holiday(today) ?? cal.absencesOn(today).map((a) => a.type).join(', ');
  const pins = new Set(rd.pins);
  const planned = open
    .filter((t) => forecast.tasks[t.id].todayHours > 0.01 || pins.has(t.id) || t.id === runningTask?.id)
    .sort(
      (a, b) =>
        +(b.id === runningTask?.id) - +(a.id === runningTask?.id) ||
        (forecast.tasks[a.id].todayOrder ?? Infinity) - (forecast.tasks[b.id].todayOrder ?? Infinity) ||
        a.rank - b.rank,
    );
  const inProgress = open.filter((t) => (t.status === 'doing' || t.status === 'review') && !planned.includes(t));
  const blocked = open.filter((t) => t.status === 'blocked');
  const doneWeek = theirs.filter((t) => t.status === 'done' && t.doneAt && t.doneAt >= weekStart).sort((a, b) => b.doneAt!.localeCompare(a.doneAt!));
  const horizon = addDays(today, 30);
  const timeOff = [
    ...rd.absences.filter((a) => a.end >= today && a.start <= horizon).map((a) => ({ key: a.id, start: a.start, end: a.end, label: a.type + (a.hoursOff != null ? ` (${a.hoursOff}h)` : '') })),
    ...rd.holidays.filter((h) => h.date >= today && h.date <= horizon).map((h) => ({ key: h.id, start: h.date, end: h.date, label: h.name })),
  ].sort((a, b) => a.start.localeCompare(b.start));
  const projects = rd.projects.filter((p) => p.status === 'active' && p.members.some((m) => m.userId === id));

  const Item = ({ t, children }: { t: Task; children?: React.ReactNode }) => {
    const p = projectOf(t);
    return (
      <li className="team-item" style={{ borderLeftColor: p?.color }}>
        <div className="team-item-main">
          <div className="team-item-title">
            <span className="key">{taskKey(t, rd)}</span> {t.title}
          </div>
          <div className="team-item-meta">
            <span>{p?.name}</span>
            <span className={`prio prio-${t.priority.toLowerCase()}`}>{t.priority}</span>
            <span>{STATUS_LABEL[t.status]}</span>
            {children}
          </div>
        </div>
      </li>
    );
  };

  return (
    <>
      <section className="panel team-head">
        <div className="team-who">
          <Avatar data={rd} userId={id} size={44} />
          <div>
            <h2>{rd.me.displayName}</h2>
            <div className="muted small">
              {rd.me.username} · {rd.settings.scheduleMode === 'queue' ? 'single queue' : 'parallel by allocation'} · {hpd}h/day
            </div>
          </div>
          <span className="spacer" />
          {error && <span className="small text-bad">{error}</span>}
          <button className="btn ghost small" onClick={onStop}>
            Stop seeing
          </button>
        </div>
        <div className={`team-now ${runningTask ? 'is-running' : ''}`} style={{ borderLeftColor: runningTask ? projectOf(runningTask)?.color : undefined }}>
          <div className="focus-label">{runningTask ? 'Working on now' : 'Not clocked in'}</div>
          {runningTask ? (
            <div className="team-now-row">
              <div className="team-now-title">
                <span className="key">{taskKey(runningTask, rd)}</span> {runningTask.title}
                <div className="muted small">{projectOf(runningTask)?.name}</div>
              </div>
              <span className="team-now-clock">{fmtClock((now - Date.parse(running!.start)) / 1000)}</span>
            </div>
          ) : (
            <div className="muted">
              {lastEntry ? `Last tracked ${rd.tasks.find((t) => t.id === lastEntry.taskId)?.title ?? 'an item'}, ${fmtWhen(lastEntry.end!)}` : 'No time tracked recently.'}
            </div>
          )}
        </div>
      </section>

      <section className="today-stats">
        <div className="kpi">
          <div className="kpi-label">Available today</div>
          <div className="kpi-value">{capacity ? `${+capacity.toFixed(2)}h` : 'Day off'}</div>
          <div className="kpi-sub">{offToday || `of ${hpd}h normal day`}</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Tracked today</div>
          <div className="kpi-value">{fmtDuration(trackedToday)}</div>
          <div className="kpi-sub">{fmtDuration(trackedWeek)} this week</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Open items</div>
          <div className="kpi-value">{open.length}</div>
          <div className="kpi-sub">{fmtEffort(open.reduce((s, t) => s + forecast.tasks[t.id].remaining, 0), hpd)} left</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Finishes everything</div>
          <div className="kpi-value">{forecast.people[id]?.end ? fmtShort(forecast.people[id].end) : '—'}</div>
          <div className="kpi-sub">{doneWeek.length} done this week</div>
        </div>
      </section>

      <div className="two-col">
        <section className="panel">
          <h2>Planned for today</h2>
          {planned.length === 0 ? (
            <Empty>{capacity ? 'Nothing planned for today.' : 'Not working today.'}</Empty>
          ) : (
            <ul className="team-list">
              {planned.map((t) => (
                <Item key={t.id} t={t}>
                  {t.id === runningTask?.id && <span className="text-accent">running</span>}
                  {pins.has(t.id) && <span>pinned</span>}
                  {forecast.tasks[t.id].todayHours > 0.01 && <span>{fmtDuration(forecast.tasks[t.id].todayHours * 3600)} today</span>}
                  {forecast.tasks[t.id].end && <span>finishes {fmtShort(forecast.tasks[t.id].end)}</span>}
                </Item>
              ))}
            </ul>
          )}
          {inProgress.length > 0 && (
            <>
              <div className="plan-divider">Also in progress</div>
              <ul className="team-list">
                {inProgress.map((t) => (
                  <Item key={t.id} t={t}>
                    {forecast.tasks[t.id].end && <span>finishes {fmtShort(forecast.tasks[t.id].end)}</span>}
                  </Item>
                ))}
              </ul>
            </>
          )}
        </section>

        <section className="panel">
          <h2>Blocked</h2>
          {blocked.length === 0 ? (
            <Empty>Nothing blocked.</Empty>
          ) : (
            <ul className="team-list">
              {blocked.map((t) => (
                <Item key={t.id} t={t}>
                  {t.blockedSince && <span>since {fmtShort(t.blockedSince)}</span>}
                  {t.blocker && <span className="team-blocker">{t.blocker}</span>}
                </Item>
              ))}
            </ul>
          )}
          <h2 className="team-sub">Done this week</h2>
          {doneWeek.length === 0 ? (
            <Empty>Nothing finished yet this week.</Empty>
          ) : (
            <ul className="team-list">
              {doneWeek.map((t) => (
                <Item key={t.id} t={t}>
                  <span>{fmtShort(t.doneAt)}</span>
                </Item>
              ))}
            </ul>
          )}
        </section>
      </div>

      <div className="two-col">
        <section className="panel">
          <h2>Projects</h2>
          {projects.length === 0 && <Empty>Not on any active projects.</Empty>}
          <ul className="team-projects">
            {projects.map((p) => {
              const pf = forecast.projects[p.id];
              const h = healthOf(p, pf);
              const alloc = p.members.find((m) => m.userId === id)?.allocation ?? 0;
              const mineOpen = open.filter((t) => t.projectId === p.id).length;
              return (
                <li key={p.id} style={{ borderLeftColor: p.color }}>
                  <div className="team-proj-head">
                    <span className="key">{p.key}</span>
                    <strong className="ellipsis">{p.name}</strong>
                    <Chip tone={h.tone}>{h.label}</Chip>
                  </div>
                  <div className="progress-row">
                    <ProgressBar value={pf?.progress ?? 0} color={p.color} />
                    <strong>{pct(pf?.progress ?? 0)}</strong>
                  </div>
                  <div className="team-item-meta">
                    <span>{alloc}% allocated</span>
                    <span>
                      {mineOpen} open item{mineOpen === 1 ? '' : 's'} theirs
                    </span>
                    <span>finish {fmtShort(pf?.end)}</span>
                    {p.targetDate && <span>target {fmtShort(p.targetDate)}</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="panel">
          <h2>Time off (next 30 days)</h2>
          {timeOff.length === 0 ? (
            <Empty>No time off booked.</Empty>
          ) : (
            <ul className="rows">
              {timeOff.map((o) => (
                <li key={o.key}>
                  <span>{o.label}</span>
                  <span className="muted small">{o.start === o.end ? fmtDate(o.start) : `${fmtShort(o.start)} – ${fmtShort(o.end)}`}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}

function fmtWhen(iso: string): string {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 24 * 60) return `${Math.round(mins / 60)}h ago`;
  return fmtShort(iso.slice(0, 10));
}
