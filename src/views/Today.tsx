import { useEffect, useMemo, useState } from 'react';
import type { Status, Task, UI } from '../types';
import { PRIORITIES, STATUS_LABEL } from '../types';
import { fmtShort } from '../dates';
import { taskKey, trackedSeconds, useStore } from '../store';
import { ActualBar, Chip, Empty, fmtClock, fmtDuration, fmtEffort, Modal } from '../ui';

/** Re-render every second while a clock is running. */
export function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const iv = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, [active]);
  return now;
}

const PRIORITY_WEIGHT = Object.fromEntries(PRIORITIES.map((p, i) => [p, PRIORITIES.length - i])) as Record<string, number>;
const localDay = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

type Bucket = 'now' | 'planned' | 'inprogress' | 'available';
interface PlanItem {
  task: Task;
  bucket: Bucket;
  todayHours: number;
}

export function Today({ ui }: { ui: UI }) {
  const { data, forecast, today, cal, actions, canEdit } = useStore();
  const me = data.me.id;
  const hpd = data.settings.hoursPerDay;
  const running = data.time.entries.find((e) => !e.end);
  const now = useNow(!!running);
  const [finishing, setFinishing] = useState<Task | null>(null);

  const doneIds = new Set(data.tasks.filter((t) => t.status === 'done').map((t) => t.id));
  const inScope = (t: Task) => !ui.projectId || t.projectId === ui.projectId;

  // ── Auto-sorted plan: the forecast's order for today, then in-progress, then whatever is workable. ──
  const { plan, blocked } = useMemo(() => {
    const mine = data.tasks.filter(
      (t) => t.status !== 'done' && forecast.tasks[t.id]?.who === me && inScope(t) && data.projects.find((p) => p.id === t.projectId)?.status === 'active',
    );
    const blocked = mine.filter((t) => t.status === 'blocked' || t.dependsOn.some((d) => !doneIds.has(d) && data.tasks.some((x) => x.id === d)));
    const workable = mine.filter((t) => !blocked.includes(t));
    const items: PlanItem[] = workable.map((t) => {
      const f = forecast.tasks[t.id];
      const bucket: Bucket = running?.taskId === t.id ? 'now' : f.todayHours > 0.01 ? 'planned' : t.status === 'doing' || t.status === 'review' ? 'inprogress' : 'available';
      return { task: t, bucket, todayHours: f.todayHours };
    });
    const order: Record<Bucket, number> = { now: 0, planned: 1, inprogress: 2, available: 3 };
    items.sort((a, b) => {
      if (order[a.bucket] !== order[b.bucket]) return order[a.bucket] - order[b.bucket];
      if (a.bucket === 'planned') return (forecast.tasks[a.task.id].todayOrder ?? 0) - (forecast.tasks[b.task.id].todayOrder ?? 0);
      return PRIORITY_WEIGHT[b.task.priority] - PRIORITY_WEIGHT[a.task.priority] || a.task.rank - b.task.rank;
    });
    return { plan: items, blocked };
  }, [data, forecast, me, ui.projectId, running?.taskId]);

  const capacity = cal.capacity(today);
  const plannedHours = plan.reduce((s, p) => s + p.todayHours, 0);
  const plannedCount = plan.filter((p) => p.todayHours > 0.01).length;
  const todaysEntries = data.time.entries.filter((e) => localDay(e.start) === today);
  const trackedToday = todaysEntries.reduce((s, e) => s + ((e.end ? Date.parse(e.end) : now) - Date.parse(e.start)) / 1000, 0);
  const doneToday = data.tasks.filter((t) => t.doneAt === today && inScope(t));
  const focus = running ? data.tasks.find((t) => t.id === running.taskId) : plan[0]?.task;

  const actual = (t: Task) => trackedSeconds(data.time, t.id, 'all', me, now);
  const start = (t: Task) => actions.startTimer(t.id);

  return (
    <div className="today">
      <section className="today-stats">
        <div className="kpi">
          <div className="kpi-label">Available today</div>
          <div className="kpi-value">{capacity ? `${+capacity.toFixed(2)}h` : 'Day off'}</div>
          <div className="kpi-sub">{cal.holiday(today) ?? (cal.absencesOn(today).map((a) => a.type).join(', ') || `of ${hpd}h normal day`)}</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Planned for you</div>
          <div className="kpi-value">{fmtDuration(plannedHours * 3600)}</div>
          <div className="kpi-sub">{plannedCount} item{plannedCount === 1 ? '' : 's'} from the forecast</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Tracked today</div>
          <div className="kpi-value">{fmtDuration(trackedToday)}</div>
          <div className="today-meter">
            <span style={{ width: `${Math.min(100, capacity ? (trackedToday / 3600 / capacity) * 100 : 0)}%` }} />
          </div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Done today</div>
          <div className="kpi-value">{doneToday.length}</div>
          <div className="kpi-sub">{doneToday.length ? doneToday.map((t) => taskKey(t, data)).join(', ') : 'Nothing finished yet'}</div>
        </div>
      </section>

      {focus && (
        <section className={`focus panel ${running ? 'is-running' : ''}`} style={{ borderLeftColor: data.projects.find((p) => p.id === focus.projectId)?.color }}>
          <div className="focus-main">
            <div className="focus-label">{running ? 'Working on' : 'Up first'}</div>
            <button className="focus-title" onClick={() => ui.openTask(focus.id)}>
              <span className="key">{taskKey(focus, data)}</span> {focus.title}
            </button>
            <div className="focus-meta">
              <Chip>{STATUS_LABEL[focus.status]}</Chip>
              <ActualBar actualSecs={actual(focus)} estimateHours={forecast.tasks[focus.id]?.hours ?? 0} />
            </div>
          </div>
          <div className="focus-clock">
            <div className="clock" aria-live="off">
              {running ? fmtClock((now - Date.parse(running.start)) / 1000) : '00:00:00'}
            </div>
            <div className="focus-actions">
              {running ? (
                <button className="btn" onClick={() => actions.pauseTimer()}>
                  <PauseIcon /> Pause
                </button>
              ) : (
                <button className="btn primary" disabled={!canEdit(focus.projectId)} onClick={() => start(focus)}>
                  <PlayIcon /> Start
                </button>
              )}
              <button className="btn" disabled={!canEdit(focus.projectId)} onClick={() => setFinishing(focus)}>
                <CheckIcon /> Finish
              </button>
            </div>
          </div>
        </section>
      )}

      <section className="panel">
        <div className="section-head">
          <h2>Your plan</h2>
          <span className="muted small">Sorted by today's forecast, then in-progress work, then priority</span>
        </div>
        {plan.length === 0 && <Empty>Nothing to work on — enjoy the quiet, or pick something from the Board.</Empty>}
        <ol className="plan">
          {plan.map((p, i) => {
            const t = p.task;
            const isRunning = running?.taskId === t.id;
            const prevBucket = plan[i - 1]?.bucket;
            const project = data.projects.find((x) => x.id === t.projectId);
            return (
              <li key={t.id} className={isRunning ? 'is-running' : ''}>
                {p.bucket !== prevBucket && (
                  <div className="plan-divider">{p.bucket === 'now' ? 'Now' : p.bucket === 'planned' ? 'Planned for today' : p.bucket === 'inprogress' ? 'Also in progress' : 'Ready when you are'}</div>
                )}
                <div className="plan-row" style={{ borderLeftColor: project?.color }}>
                  <div className="plan-info" onClick={() => ui.openTask(t.id)}>
                    <div className="plan-title">
                      <span className="key">{taskKey(t, data)}</span> {t.title}
                    </div>
                    <div className="plan-meta">
                      <span className={`prio prio-${t.priority.toLowerCase()}`}>{t.priority}</span>
                      <span>{STATUS_LABEL[t.status]}</span>
                      {p.todayHours > 0.01 && <span>{fmtDuration(p.todayHours * 3600)} planned today</span>}
                      {forecast.tasks[t.id]?.end && <span>finishes {fmtShort(forecast.tasks[t.id].end)}</span>}
                    </div>
                  </div>
                  <ActualBar actualSecs={actual(t)} estimateHours={forecast.tasks[t.id]?.hours ?? 0} />
                  <div className="plan-actions">
                    {isRunning ? (
                      <>
                        <span className="live-clock">{fmtClock((now - Date.parse(running!.start)) / 1000)}</span>
                        <button className="round-btn" onClick={() => actions.pauseTimer()} aria-label={`Pause ${t.title}`} title="Pause">
                          <PauseIcon />
                        </button>
                      </>
                    ) : (
                      <button className="round-btn primary" disabled={!canEdit(t.projectId)} onClick={() => start(t)} aria-label={`Start ${t.title}`} title="Start">
                        <PlayIcon />
                      </button>
                    )}
                    <button className="round-btn" disabled={!canEdit(t.projectId)} onClick={() => setFinishing(t)} aria-label={`Finish ${t.title}`} title="Finish">
                      <CheckIcon />
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      </section>

      <div className="two-col">
        <section className="panel">
          <h2>Today's log</h2>
          {todaysEntries.length === 0 && <Empty>Start the clock on an item and your sessions show up here.</Empty>}
          <ul className="rows">
            {[...todaysEntries].reverse().map((e) => {
              const t = data.tasks.find((x) => x.id === e.taskId);
              const secs = ((e.end ? Date.parse(e.end) : now) - Date.parse(e.start)) / 1000;
              return (
                <li key={e.id}>
                  <div>
                    {t ? (
                      <>
                        <span className="key">{taskKey(t, data)}</span> {t.title}
                      </>
                    ) : (
                      'Deleted item'
                    )}
                    <div className="small muted">
                      {timeOf(e.start)} – {e.end ? timeOf(e.end) : 'now'}
                    </div>
                  </div>
                  <div className="right">
                    <strong className={e.end ? '' : 'text-accent'}>{fmtDuration(secs)}</strong>
                    {e.end && (
                      <button className="icon-btn" title="Delete this session" aria-label="Delete session" onClick={() => confirm('Delete this tracked session?') && actions.deleteTimeEntry(e.id)}>
                        ×
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
        <section className="panel">
          <h2>Can't work on yet</h2>
          {blocked.length === 0 && <Empty>Nothing blocked or waiting.</Empty>}
          <ul className="rows">
            {blocked.map((t) => {
              const waiting = t.dependsOn.map((d) => data.tasks.find((x) => x.id === d)).filter((x): x is Task => !!x && x.status !== 'done');
              return (
                <li key={t.id} onClick={() => ui.openTask(t.id)}>
                  <div>
                    <span className="key">{taskKey(t, data)}</span> {t.title}
                    <div className="small text-bad">
                      {t.status === 'blocked' ? t.blocker || 'Blocked' : `Waiting on ${waiting.map((w) => taskKey(w, data)).join(', ')}`}
                    </div>
                  </div>
                  <span className="muted small">{fmtEffort(forecast.tasks[t.id]?.remaining ?? 0, hpd)}</span>
                </li>
              );
            })}
          </ul>
        </section>
      </div>

      {finishing && <FinishDialog task={finishing} now={now} onClose={() => setFinishing(null)} />}
    </div>
  );
}

function FinishDialog({ task, now, onClose }: { task: Task; now: number; onClose(): void }) {
  const { data, forecast, actions } = useStore();
  const actualSecs = trackedSeconds(data.time, task.id, 'all', data.me.id, now);
  const estHours = forecast.tasks[task.id]?.hours ?? 0;
  // Suggest progress from tracked time vs estimate, capped below 100 (only "Done" means done).
  const suggested = estHours > 0 ? Math.min(95, Math.max(task.progress, Math.round((actualSecs / (estHours * 3600)) * 20) * 5)) : task.progress;
  const [status, setStatus] = useState<Status>('done');
  const [progress, setProgress] = useState(suggested);
  const ratio = estHours > 0 ? actualSecs / (estHours * 3600) : null;

  const outcomes: { id: Status; label: string; hint: string }[] = [
    { id: 'done', label: 'Done', hint: 'Finished — stops the clock' },
    { id: 'review', label: 'Send to review', hint: 'Ready for someone to check' },
    { id: 'doing', label: 'Keep in progress', hint: 'Stopping for now' },
  ];

  return (
    <Modal
      title={`Finish ${taskKey(task, data)}`}
      onClose={onClose}
      footer={
        <>
          <span className="spacer" />
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            onClick={() => {
              actions.finishItem(task.id, { status, progress });
              onClose();
            }}
          >
            {status === 'done' ? 'Mark done' : status === 'review' ? 'Send to review' : 'Save progress'}
          </button>
        </>
      }
    >
      <p className="finish-title">{task.title}</p>
      <div className="finish-actual">
        <ActualBar actualSecs={actualSecs} estimateHours={estHours} />
        {ratio != null && (
          <span className={`small ${ratio > 1 ? 'text-bad' : 'muted'}`}>
            {ratio > 1 ? `${Math.round((ratio - 1) * 100)}% over estimate` : `${Math.round(ratio * 100)}% of estimate used`}
          </span>
        )}
      </div>
      <div className="outcomes" role="radiogroup">
        {outcomes.map((o) => (
          <label key={o.id} className={`outcome ${status === o.id ? 'on' : ''}`}>
            <input type="radio" name="outcome" checked={status === o.id} onChange={() => setStatus(o.id)} />
            <strong>{o.label}</strong>
            <span className="small muted">{o.hint}</span>
          </label>
        ))}
      </div>
      {status !== 'done' && (
        <label className="finish-progress">
          Progress: {progress}%{estHours > 0 && progress === suggested && suggested !== task.progress && <span className="muted"> (suggested from tracked time)</span>}
          <input type="range" min={0} max={95} step={5} value={progress} onChange={(e) => setProgress(Number(e.target.value))} />
        </label>
      )}
    </Modal>
  );
}

export const PlayIcon = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <path d="M5 3.2v9.6a.6.6 0 0 0 .9.5l7.4-4.8a.6.6 0 0 0 0-1L5.9 2.7a.6.6 0 0 0-.9.5z" fill="currentColor" />
  </svg>
);
export const PauseIcon = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <rect x="4" y="3" width="2.8" height="10" rx="0.8" fill="currentColor" />
    <rect x="9.2" y="3" width="2.8" height="10" rx="0.8" fill="currentColor" />
  </svg>
);
export const CheckIcon = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <path d="M3.5 8.4l3 3 6-6.6" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
