import { useEffect, useMemo, useRef, useState } from 'react';
import type { Priority, Status, Task, TaskType, UI } from '../types';
import { PRIORITIES, STATUS_LABEL, TASK_TYPES } from '../types';
import { fmtShort } from '../dates';
import { workingDaysDiff } from '../forecast';
import { taskKey, trackedSeconds, useStore } from '../store';
import { ActualBar, Chip, EditIcon, Empty, fmtClock, fmtDuration, fmtEffort, Modal, PinButton, PinIcon } from '../ui';
import { SessionEditor } from '../editors';

/** True once `ref` has scrolled up under the sticky top bar. Also keeps --topbar-h current for sticky offsets. */
function useScrolledPast(ref: React.RefObject<HTMLElement>, enabled: boolean) {
  const [past, setPast] = useState(false);
  useEffect(() => {
    const el = ref.current;
    const bar = document.querySelector<HTMLElement>('.topbar');
    if (!enabled || !el) return setPast(false);
    const check = () => {
      const top = bar?.offsetHeight ?? 0;
      document.documentElement.style.setProperty('--topbar-h', `${top}px`);
      setPast(el.getBoundingClientRect().bottom < top);
    };
    check();
    window.addEventListener('scroll', check, { passive: true });
    window.addEventListener('resize', check);
    return () => {
      window.removeEventListener('scroll', check);
      window.removeEventListener('resize', check);
    };
  }, [ref, enabled]);
  return past;
}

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

// PRIORITIES runs Low → Critical, so Critical weighs most.
const PRIORITY_WEIGHT = Object.fromEntries(PRIORITIES.map((p, i) => [p, i + 1])) as Record<string, number>;
const localDay = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

type Bucket = 'now' | 'pinned' | 'due' | 'inprogress' | 'focus' | 'next' | 'more';
interface PlanItem {
  task: Task;
  bucket: Bucket;
  todayHours: number;
  due?: Due;
  /** Pushed down with "Do it later" today. */
  deferred?: boolean;
  /** Topped up from outside your own queue: nobody's on it yet, or its project is at 0% for you. */
  extra?: 'unassigned' | 'paused';
}
/** When your own queue runs this short, the plan tops itself up with other work you could pick up. */
const MIN_LINE = 5;
/** An item's deadline: its own due date, or its project's target date. */
interface Due {
  date: string;
  own: boolean;
  /** Working days from today (negative = overdue). */
  days: number;
  /** Forecast to finish after its own due date. */
  late: boolean;
}

/** Due within this many working days counts as "due soon". */
const DUE_SOON_DAYS = 5;

type SortBy = 'forecast' | 'priority' | 'due' | 'smallest';
const SORT_LABEL: Record<SortBy, string> = { forecast: 'Forecast order', priority: 'Priority', due: 'Due date', smallest: 'Smallest first' };
interface Focus {
  projectId: string;
  /** Minimum priority ('' = any). */
  priority: Priority | '';
  type: TaskType | '';
  sort: SortBy;
}
const NO_FOCUS: Focus = { projectId: '', priority: '', type: '', sort: 'forecast' };
const FOCUS_KEY = 'tracker.today.focus';

function useFocus() {
  const [focus, setFocus] = useState<Focus>(() => {
    try {
      return { ...NO_FOCUS, ...JSON.parse(localStorage.getItem(FOCUS_KEY) ?? '{}') };
    } catch {
      return NO_FOCUS;
    }
  });
  const update = (patch: Partial<Focus>) =>
    setFocus((f) => {
      const next = { ...f, ...patch };
      try {
        localStorage.setItem(FOCUS_KEY, JSON.stringify(next));
      } catch {
        /* storage blocked: keep it for this visit */
      }
      return next;
    });
  return [focus, update] as const;
}

export function Today({ ui }: { ui: UI }) {
  const { data, forecast, today, cal, actions, canEdit } = useStore();
  const me = data.me.id;
  const hpd = data.settings.hoursPerDay;
  const running = data.time.entries.find((e) => !e.end);
  const now = useNow(!!running);
  const [finishing, setFinishing] = useState<Task | null>(null);
  const [editingEntry, setEditingEntry] = useState<string | null>(null);
  const focusCard = useRef<HTMLElement>(null);
  const scrolledPast = useScrolledPast(focusCard, !!running);
  const [focusBy, setFocusBy] = useFocus();
  // A focused project that's gone (deleted, or you were removed) no longer counts.
  const focusProject = data.projects.some((p) => p.id === focusBy.projectId) ? focusBy.projectId : '';
  const hasFocus = !!(focusProject || focusBy.priority || focusBy.type);

  const doneIds = new Set(data.tasks.filter((t) => t.status === 'done').map((t) => t.id));
  const inScope = (t: Task) => !ui.projectId || t.projectId === ui.projectId;

  // ── Auto-sorted plan: running → pinned → due soon → in progress → your focus → everything else. ──
  const planDay = data.planDays.find((d) => d.date === today);
  const { plan, blocked, skipped } = useMemo(() => {
    // Yours, plus anything you've pinned (even someone else's item, or one on a 0% project) and whatever's running.
    const pinRank = new Map(data.pins.map((id, i) => [id, i]));
    const open = data.tasks.filter((t) => t.status !== 'done' && inScope(t) && data.projects.find((p) => p.id === t.projectId)?.status === 'active');
    const mine = open.filter(
      (t) => running?.taskId === t.id || pinRank.has(t.id) || (forecast.tasks[t.id]?.who === me && !forecast.tasks[t.id]?.paused),
    );
    const isBlocked = (t: Task) => t.status === 'blocked' || t.dependsOn.some((d) => !doneIds.has(d) && data.tasks.some((x) => x.id === d));
    const blocked = mine.filter(isBlocked);
    const skippedIds = new Set(planDay?.skipped ?? []);

    // Keep the line at MIN_LINE: other open work you could pick up, unassigned first, then your 0% projects.
    const extraKind = (t: Task): PlanItem['extra'] => {
      if (mine.includes(t)) return undefined;
      const project = data.projects.find((p) => p.id === t.projectId)!;
      if (forecast.tasks[t.id]?.who === me) return 'paused';
      const assigned = !!t.assigneeId && project.members.some((m) => m.userId === t.assigneeId);
      return !assigned && canEdit(t.projectId) ? 'unassigned' : undefined;
    };
    const skipped = open.filter((t) => skippedIds.has(t.id) && running?.taskId !== t.id && (mine.includes(t) || extraKind(t)));
    const workable = mine.filter((t) => !blocked.includes(t) && !skipped.includes(t));
    const extras = open
      .filter((t) => !mine.includes(t) && !isBlocked(t) && !skippedIds.has(t.id))
      .map((task) => ({ task, extra: extraKind(task) }))
      .filter((x) => x.extra)
      .sort(
        (a, b) =>
          +(a.extra === 'paused') - +(b.extra === 'paused') ||
          PRIORITY_WEIGHT[b.task.priority] - PRIORITY_WEIGHT[a.task.priority] ||
          a.task.rank - b.task.rank,
      )
      .slice(0, Math.max(0, MIN_LINE - workable.length));

    const dueOf = (t: Task): Due | undefined => {
      const date = t.dueDate || data.projects.find((p) => p.id === t.projectId)?.targetDate;
      if (!date) return undefined;
      const end = forecast.tasks[t.id]?.end;
      return { date, own: !!t.dueDate, days: workingDaysDiff(cal, today, date), late: !!t.dueDate && !!end && end > date };
    };
    const minPriority = focusBy.priority ? PRIORITY_WEIGHT[focusBy.priority] : 0;
    const matches = (t: Task) =>
      hasFocus && (!focusProject || t.projectId === focusProject) && PRIORITY_WEIGHT[t.priority] >= minPriority && (!focusBy.type || t.type === focusBy.type);

    const items: PlanItem[] = workable.map((t) => {
      const due = dueOf(t);
      // A project target only pulls items forward when it's close; an item's own due date also does when the forecast misses it.
      const dueSoon = !!due && (due.days <= DUE_SOON_DAYS || due.late);
      const bucket: Bucket =
        running?.taskId === t.id ? 'now' : pinRank.has(t.id) ? 'pinned' : dueSoon ? 'due' : t.status === 'doing' || t.status === 'review' ? 'inprogress' : matches(t) ? 'focus' : 'next';
      return { task: t, bucket, todayHours: forecast.tasks[t.id].todayHours, due };
    });

    const order: Record<Bucket, number> = { now: 0, pinned: 1, due: 2, inprogress: 3, focus: 4, next: 5, more: 6 };
    const byPriority = (a: PlanItem, b: PlanItem) => PRIORITY_WEIGHT[b.task.priority] - PRIORITY_WEIGHT[a.task.priority];
    const byForecast = (a: PlanItem, b: PlanItem) =>
      (b.todayHours > 0.01 ? 1 : 0) - (a.todayHours > 0.01 ? 1 : 0) ||
      (forecast.tasks[a.task.id].todayOrder ?? Infinity) - (forecast.tasks[b.task.id].todayOrder ?? Infinity) ||
      a.task.rank - b.task.rank;
    const byDue = (a: PlanItem, b: PlanItem) => (a.due?.date ?? '9999').localeCompare(b.due?.date ?? '9999');
    const bySize = (a: PlanItem, b: PlanItem) => (forecast.tasks[a.task.id].remaining ?? 0) - (forecast.tasks[b.task.id].remaining ?? 0);
    const chosen = { forecast: byForecast, priority: byPriority, due: byDue, smallest: bySize }[focusBy.sort];
    items.sort((a, b) => {
      if (order[a.bucket] !== order[b.bucket]) return order[a.bucket] - order[b.bucket];
      if (a.bucket === 'pinned') return pinRank.get(a.task.id)! - pinRank.get(b.task.id)!;
      if (a.bucket === 'due') return byDue(a, b) || +matches(b.task) - +matches(a.task) || byPriority(a, b) || byForecast(a, b);
      if (a.bucket === 'inprogress') return +matches(b.task) - +matches(a.task) || chosen(a, b) || byForecast(a, b);
      return chosen(a, b) || byForecast(a, b);
    });
    // Already in their own order (unassigned first, then by priority).
    for (const { task, extra } of extras) items.push({ task, bucket: 'more', todayHours: 0, due: dueOf(task), extra });

    // "Do it later" moves, in the order you made them: each item goes right after the one it was swapped past.
    for (const m of planDay?.moves ?? []) {
      const i = items.findIndex((x) => x.task.id === m.id);
      if (i < 0 || items[i].bucket === 'now' || !items.some((x) => x.task.id === m.after)) continue;
      const [moved] = items.splice(i, 1);
      const j = items.findIndex((x) => x.task.id === m.after);
      items.splice(j + 1, 0, { ...moved, bucket: items[j].bucket === 'now' ? moved.bucket : items[j].bucket, deferred: true });
    }
    return { plan: items, blocked, skipped };
  }, [data, forecast, me, ui.projectId, running?.taskId, cal, today, focusBy, focusProject, hasFocus, planDay, canEdit]);
  /** The item a "Do it later" would swap past: the next one in the plan (never the running one). */
  const nextAfter = (taskId: string) => {
    const i = plan.findIndex((p) => p.task.id === taskId);
    return i >= 0 ? plan.slice(i + 1).find((p) => p.bucket !== 'now')?.task : undefined;
  };

  const capacity = cal.capacity(today);
  const plannedHours = plan.reduce((s, p) => s + p.todayHours, 0);
  const plannedCount = plan.filter((p) => p.todayHours > 0.01).length;
  const focusLabel = [
    focusProject && data.projects.find((p) => p.id === focusProject)?.name,
    focusBy.priority && (focusBy.priority === 'Critical' ? 'Critical' : `${focusBy.priority} and above`),
    focusBy.type,
  ]
    .filter(Boolean)
    .join(' · ');
  const dividerLabel: Record<Bucket, string> = {
    now: 'Now',
    pinned: 'Pinned',
    due: 'Due soon',
    inprogress: 'In progress',
    focus: `Your focus: ${focusLabel}`,
    next: hasFocus ? 'Everything else' : 'Up next',
    more: 'More to pick up',
  };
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
        <section ref={focusCard} className={`focus panel ${running ? 'is-running' : ''}`} style={{ borderLeftColor: data.projects.find((p) => p.id === focus.projectId)?.color }}>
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
                <>
                  <button className="btn primary" disabled={!canEdit(focus.projectId)} onClick={() => start(focus)}>
                    <PlayIcon /> Start
                  </button>
                  <LaterMenu task={focus} next={nextAfter(focus.id)} label="Later" />
                </>
              )}
              <button className="btn" disabled={!canEdit(focus.projectId)} onClick={() => setFinishing(focus)}>
                <CheckIcon /> Finish
              </button>
            </div>
          </div>
        </section>
      )}
      {running && focus && (
        // Zero-height sticky anchor: the compact bar only shows once the card above has scrolled under the top bar.
        <div className="focus-sticky" aria-hidden={!scrolledPast}>
          <div className={`focus-mini ${scrolledPast ? 'show' : ''}`} style={{ borderLeftColor: data.projects.find((p) => p.id === focus.projectId)?.color }}>
            <span className="focus-mini-dot" aria-hidden="true" />
            <button className="focus-mini-title ellipsis" tabIndex={scrolledPast ? 0 : -1} onClick={() => ui.openTask(focus.id)}>
              <span className="key">{taskKey(focus, data)}</span> {focus.title}
            </button>
            <span className="focus-mini-clock">{fmtClock((now - Date.parse(running.start)) / 1000)}</span>
            <button className="round-btn" tabIndex={scrolledPast ? 0 : -1} onClick={() => actions.pauseTimer()} aria-label="Pause" title="Pause">
              <PauseIcon />
            </button>
            <button className="round-btn" tabIndex={scrolledPast ? 0 : -1} disabled={!canEdit(focus.projectId)} onClick={() => setFinishing(focus)} aria-label="Finish" title="Finish">
              <CheckIcon />
            </button>
          </div>
        </div>
      )}

      <section className="panel">
        <div className="section-head">
          <h2>Your plan</h2>
          <span className="muted small">Pinned first, then due soon, in progress, your focus</span>
        </div>
        <div className="plan-focus" role="group" aria-label="Focus and sort">
          <span className="plan-focus-label">Focus</span>
          <select className={focusProject ? 'on' : ''} value={focusProject} onChange={(e) => setFocusBy({ projectId: e.target.value })} aria-label="Focus project">
            <option value="">Any project</option>
            {data.projects
              .filter((p) => p.status === 'active')
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
          <select className={focusBy.priority ? 'on' : ''} value={focusBy.priority} onChange={(e) => setFocusBy({ priority: e.target.value as Priority | '' })} aria-label="Focus priority">
            <option value="">Any priority</option>
            {[...PRIORITIES].reverse().map((p) => (
              <option key={p} value={p}>
                {p === 'Critical' ? 'Critical' : `${p} and above`}
              </option>
            ))}
          </select>
          <select className={focusBy.type ? 'on' : ''} value={focusBy.type} onChange={(e) => setFocusBy({ type: e.target.value as TaskType | '' })} aria-label="Focus type">
            <option value="">Any type</option>
            {TASK_TYPES.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
          <span className="plan-focus-label">Then by</span>
          <select value={focusBy.sort} onChange={(e) => setFocusBy({ sort: e.target.value as SortBy })} aria-label="Sort the rest by">
            {(Object.keys(SORT_LABEL) as SortBy[]).map((k) => (
              <option key={k} value={k}>
                {SORT_LABEL[k]}
              </option>
            ))}
          </select>
          {hasFocus && (
            <button className="btn ghost small" onClick={() => setFocusBy({ projectId: '', priority: '', type: '' })}>
              Clear focus
            </button>
          )}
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
                  <div className={`plan-divider ${p.bucket}`}>{dividerLabel[p.bucket]}</div>
                )}
                <div className="plan-row" style={{ borderLeftColor: project?.color }}>
                  <div className="plan-info" onClick={() => ui.openTask(t.id)}>
                    <div className="plan-title">
                      {p.bucket === 'pinned' && <PinIcon filled className="plan-pin" title="Pinned" />}
                      <span className="key">{taskKey(t, data)}</span> {t.title}
                    </div>
                    <div className="plan-meta">
                      <span className={`prio prio-${t.priority.toLowerCase()}`}>{t.priority}</span>
                      <span>{STATUS_LABEL[t.status]}</span>
                      {p.due && (p.due.own || p.due.days <= DUE_SOON_DAYS) && <DueLabel due={p.due} />}
                      {p.deferred && <span className="later-tag">moved later</span>}
                      {p.extra === 'unassigned' && <span>unassigned</span>}
                      {p.extra === 'paused' && <span>0% allocated</span>}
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
                    {!isRunning && <LaterMenu task={t} next={nextAfter(t.id)} />}
                    <PinButton taskId={t.id} title={t.title} />
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
        {skipped.length > 0 && (
          <div className="skipped">
            <div className="plan-divider">Not today ({skipped.length})</div>
            <ul>
              {skipped.map((t) => (
                <li key={t.id}>
                  <span className="ellipsis" onClick={() => ui.openTask(t.id)}>
                    <span className="key">{taskKey(t, data)}</span> {t.title}
                  </span>
                  <button className="btn ghost small" onClick={() => actions.restoreToday(t.id)}>
                    Put back
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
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
                <li key={e.id} className="log-row" onClick={() => setEditingEntry(e.id)}>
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
                    <button className="icon-btn" title="Edit times" aria-label={`Edit session ${timeOf(e.start)}`} onClick={(ev) => (ev.stopPropagation(), setEditingEntry(e.id))}>
                      <EditIcon />
                    </button>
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
      {editingEntry && <SessionEditor entryId={editingEntry} onClose={() => setEditingEntry(null)} />}
    </div>
  );
}

/** "Do it later": swap past the next item, or take it off today's list so the plan refills. */
function LaterMenu({ task, next, label }: { task: Task; next?: Task; label?: string }) {
  const { data, actions } = useStore();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  const pick = (fn: () => void) => {
    fn();
    setOpen(false);
  };
  return (
    <div className="later" ref={ref}>
      {label ? (
        <button className="btn" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="menu">
          <LaterIcon /> {label}
        </button>
      ) : (
        <button className="round-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="menu" aria-label={`Do ${task.title} later`} title="Do it later">
          <LaterIcon />
        </button>
      )}
      {open && (
        <div className="later-pop" role="menu">
          <button role="menuitem" disabled={!next} onClick={() => next && pick(() => actions.deferToday(task.id, next.id))}>
            <strong>Do it after the next one</strong>
            <span className="small muted">{next ? `Swap with ${taskKey(next, data)} ${next.title}` : 'Nothing after it today'}</span>
          </button>
          <button role="menuitem" onClick={() => pick(() => actions.skipToday(task.id))}>
            <strong>Not today</strong>
            <span className="small muted">Take it off today's list and fill the time with the next best item. It's back tomorrow.</span>
          </button>
        </div>
      )}
    </div>
  );
}

const LaterIcon = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="8" cy="8" r="5.8" />
    <path d="M8 4.8V8l2.2 1.6" />
  </svg>
);

function DueLabel({ due }: { due: Due }) {
  const what = due.own ? 'Due' : 'Project target';
  if (due.days < 0) return <span className="due bad">{`${what} ${fmtShort(due.date)} · ${-due.days} working day${due.days === -1 ? '' : 's'} overdue`}</span>;
  if (due.late) return <span className="due bad">{`Due ${fmtShort(due.date)} · forecast misses it`}</span>;
  const when = due.days === 0 ? 'today' : due.days === 1 ? 'tomorrow' : fmtShort(due.date);
  return <span className={`due ${due.days <= DUE_SOON_DAYS ? 'warn' : ''}`}>{`${what} ${when}`}</span>;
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
