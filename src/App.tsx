import { useEffect, useRef, useState } from 'react';
import type { Task, UI } from './types';
import { LEGACY_KEY, useStore } from './store';
import { backupToBulk, download, exportBackup, exportCSV, importCSV } from './io';
import { fmtDate } from './dates';
import { Dashboard } from './views/Dashboard';
import { Board } from './views/Board';
import { ListView } from './views/ListView';
import { Timeline } from './views/Timeline';
import { Availability } from './views/Availability';
import { Team } from './views/Team';
import { PauseIcon, Today, useNow } from './views/Today';
import { AccountEditor, AllocationEditor, ProjectEditor, TaskEditor } from './editors';
import { useTheme } from './theme';
import { Logo } from './Login';
import { Avatar, fmtClock } from './ui';
import { taskKey } from './store';

const VIEWS = [
  { id: 'today', label: 'Today', blurb: 'Your plan for today — start the clock and get going.' },
  { id: 'dashboard', label: 'Dashboard', blurb: 'Where every project stands today.' },
  { id: 'board', label: 'Board', blurb: 'Drag work across stages.' },
  { id: 'list', label: 'List', blurb: 'Your work queue, in the order it gets done.' },
  { id: 'timeline', label: 'Timeline', blurb: 'The forecast, laid against your calendar.' },
  { id: 'availability', label: 'Availability', blurb: 'Working pattern, holidays and time off.' },
  { id: 'team', label: 'Team', blurb: 'What the people who added you as their manager are working on.' },
] as const;
type ViewId = (typeof VIEWS)[number]['id'];

function usePersisted<T extends string>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      return (localStorage.getItem(key) as T) || initial;
    } catch {
      return initial;
    }
  });
  const set = (next: T) => {
    setV(next);
    try {
      localStorage.setItem(key, next);
    } catch {
      /* ignore */
    }
  };
  return [v, set];
}

/** View tabs. On narrow screens they scroll sideways; chevrons show there's more off either edge. */
function Tabs({ views, view, onSelect }: { views: readonly (typeof VIEWS)[number][]; view: ViewId; onSelect(v: ViewId): void }) {
  const nav = useRef<HTMLElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const measure = () => {
    const el = nav.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
  };
  useEffect(() => {
    const el = nav.current;
    if (!el) return;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [views.length]);
  // Keep the selected tab in view, clear of the chevrons (which cover ~36px at each edge).
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const el = nav.current;
      const b = el?.querySelector<HTMLElement>('.active');
      if (!el || !b) return;
      const start = b.offsetLeft - el.offsetLeft;
      const end = start + b.offsetWidth;
      if (end > el.scrollLeft + el.clientWidth - 36) el.scrollLeft = end - el.clientWidth + 36;
      else if (start < el.scrollLeft + 36) el.scrollLeft = start - 36;
      measure();
    });
    return () => cancelAnimationFrame(id);
  }, [view]);
  const nudge = (dir: 1 | -1) => nav.current?.scrollBy({ left: dir * nav.current.clientWidth * 0.6, behavior: 'smooth' });
  return (
    <div className={`tabs-wrap ${edges.left ? 'more-left' : ''} ${edges.right ? 'more-right' : ''}`}>
      <nav className="tabs" role="tablist" ref={nav} onScroll={measure}>
        {views.map((v) => (
          <button key={v.id} role="tab" aria-selected={view === v.id} className={view === v.id ? 'active' : ''} onClick={() => onSelect(v.id)}>
            {v.label}
          </button>
        ))}
      </nav>
      {edges.left && (
        <button className="tabs-chev left" onClick={() => nudge(-1)} aria-label="Show earlier tabs" tabIndex={-1}>
          ‹
        </button>
      )}
      {edges.right && (
        <button className="tabs-chev right" onClick={() => nudge(1)} aria-label="Show more tabs" tabIndex={-1}>
          ›
        </button>
      )}
    </div>
  );
}

function hasLegacyData() {
  try {
    return !!localStorage.getItem(LEGACY_KEY);
  } catch {
    return false;
  }
}

export default function App() {
  const { data, forecast, today, actions, offline, syncing, toasts, toast, canEdit } = useStore();
  const [storedView, setStoredView] = usePersisted<ViewId>('ptsg-tracker:view', 'dashboard');
  // A #board / #list … hash wins, so views can be bookmarked or opened from a home-screen shortcut.
  const hashView = VIEWS.find((v) => `#${v.id}` === window.location.hash)?.id;
  const view = hashView ?? storedView;
  const setView = (v: ViewId) => {
    history.replaceState(null, '', `#${v}`);
    setStoredView(v);
  };
  const [projectFilter, setProjectFilter] = usePersisted<string>('ptsg-tracker:project', 'all');
  const [search, setSearch] = useState('');
  const [taskEdit, setTaskEdit] = useState<{ id?: string; preset?: Partial<Task> } | null>(null);
  const [projectEdit, setProjectEdit] = useState<{ id?: string } | null>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const [allocFor, setAllocFor] = useState<{ projectId?: string } | null>(null);
  const jsonInput = useRef<HTMLInputElement>(null);
  const csvInput = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);

  const projectId = data.projects.some((p) => p.id === projectFilter) ? projectFilter : null;
  const current = VIEWS.find((v) => v.id === view) ?? VIEWS[0];
  const ui: UI = {
    projectId,
    search,
    openTask: (id) => setTaskEdit({ id }),
    newTask: (preset) => setTaskEdit({ preset }),
    openProject: (id) => setProjectEdit({ id }),
    openAllocation: (projectId) => setAllocFor({ projectId }),
  };
  const maxRank = data.tasks.reduce((m, t) => Math.max(m, t.rank), 0);

  const closeMenu = () => menu.current?.removeAttribute('open');
  const readFile = (file: File, fn: (text: string) => Promise<void> | void) =>
    file
      .text()
      .then(fn)
      .catch((e) => toast(e?.message ?? String(e), 'bad'));
  const restore = async (raw: unknown, label: string) => {
    const payload = backupToBulk(raw, maxRank);
    if (!confirm(`Import ${payload.projects.length} project(s) and ${payload.tasks.length} item(s) from ${label}? They'll be added as new projects you own.`)) return;
    const r = await actions.bulkImport(payload);
    toast(`Imported ${r.projects} project(s) and ${r.tasks} item(s).`, 'good');
  };

  return (
    <div className="app">
      <div className="ambient" aria-hidden="true">
        <span className="blob b1" />
        <span className="blob b2" />
        <span className="blob b3" />
      </div>
      <header className="topbar">
        <div className="brand">
          <Logo />
          Tracker
        </div>
        <Tabs views={VIEWS.filter((v) => v.id !== 'team' || data.reports.length > 0 || view === 'team')} view={view} onSelect={setView} />
        <div className="topbar-right">
          <TimerPill onOpen={() => setView('today')} />
          <ThemeToggle />
          <details className="menu" ref={menu}>
            <summary className="btn ghost" aria-label="Data menu">
              ⋯
            </summary>
            <div className="menu-pop">
              <button onClick={() => { download(`tracker-backup-${today}.json`, JSON.stringify(exportBackup(data), null, 2)); closeMenu(); }}>Export backup (JSON)</button>
              <button disabled={offline} onClick={() => { jsonInput.current?.click(); closeMenu(); }}>Import backup (JSON)…</button>
              {hasLegacyData() && (
                <button
                  disabled={offline}
                  onClick={() => {
                    closeMenu();
                    try {
                      restore(JSON.parse(localStorage.getItem(LEGACY_KEY)!), 'this browser (saved before accounts existed)').catch(() => {});
                    } catch {
                      toast("Couldn't read the old browser data.", 'bad');
                    }
                  }}
                >
                  Import data saved in this browser…
                </button>
              )}
              <hr />
              <button onClick={() => { download(`tracker-items-${today}.csv`, exportCSV(data, forecast), 'text/csv'); closeMenu(); }}>Export items (CSV / Excel)</button>
              <button disabled={offline} onClick={() => { csvInput.current?.click(); closeMenu(); }}>Import items from CSV…</button>
            </div>
          </details>
          <button className="avatar-btn" onClick={() => setAccountOpen(true)} aria-label="Account" title={`${data.me.displayName} · ${data.me.username}`}>
            <Avatar data={data} userId={data.me.id} size={30} />
          </button>
          <input
            ref={jsonInput}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) readFile(f, (text) => restore(JSON.parse(text), f.name));
            }}
          />
          <input
            ref={csvInput}
            type="file"
            accept=".csv,text/csv"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f)
                readFile(f, async (text) => {
                  const r = importCSV(text, data, today, projectId, canEdit);
                  await actions.bulkImport(r.payload);
                  toast(r.summary, 'good');
                });
            }}
          />
        </div>
      </header>

      {offline && <div className="offline-bar">Offline — showing your last synced copy. Changes are paused until you reconnect.</div>}

      <section className="hero">
        <div>
          <h1>{current.label}</h1>
          <p>{current.blurb}</p>
        </div>
        {view !== 'availability' && view !== 'team' && (
          <div className="hero-controls">
            <select className="pill-input" value={projectId ?? 'all'} onChange={(e) => setProjectFilter(e.target.value)} aria-label="Project filter">
              <option value="all">All projects</option>
              {data.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.key} · {p.name}
                </option>
              ))}
            </select>
            <input className="pill-input search" type="search" placeholder="Search items" value={search} onChange={(e) => setSearch(e.target.value)} />
            {view === 'dashboard' && (
              <>
                <button className="btn" onClick={() => ui.openAllocation()} disabled={offline || !data.projects.some((p) => p.status === 'active')}>
                  Allocation
                </button>
                <button className="btn primary" onClick={() => ui.openProject()} disabled={offline}>
                  New project
                </button>
              </>
            )}
            {(view === 'board' || view === 'list') && (
              <button
                className="btn primary"
                onClick={() => ui.newTask()}
                disabled={offline || !(projectId ? canEdit(projectId) : data.projects.some((p) => canEdit(p.id)))}
              >
                New item
              </button>
            )}
          </div>
        )}
      </section>

      <main className={`main view-${view}`}>
        {view === 'dashboard' && <Dashboard ui={ui} />}
        {view === 'today' && <Today ui={ui} />}
        {view === 'board' && <Board ui={ui} />}
        {view === 'list' && <ListView ui={ui} />}
        {view === 'timeline' && <Timeline ui={ui} />}
        {view === 'availability' && <Availability />}
        {view === 'team' && <Team />}
      </main>

      <footer className="statusbar">
        <span className={`sync-dot ${offline ? 'off' : syncing ? 'busy' : ''}`} /> {offline ? 'Offline' : syncing ? 'Saving…' : 'All changes saved'} · Today {fmtDate(today)} · {data.settings.hoursPerDay}h/day ·{' '}
        {data.settings.scheduleMode === 'queue' ? 'Single queue' : 'Parallel by allocation'}
        {forecast.horizonHit && <span className="text-bad"> · Forecast exceeds 5 years — check estimates/capacity</span>}
      </footer>

      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`}>
            {t.text}
          </div>
        ))}
      </div>

      {taskEdit && <TaskEditor key={taskEdit.id ?? 'new'} {...taskEdit} defaultProjectId={projectId} onClose={() => setTaskEdit(null)} />}
      {projectEdit && <ProjectEditor key={projectEdit.id ?? 'new'} id={projectEdit.id} onClose={() => setProjectEdit(null)} />}
      {accountOpen && <AccountEditor onClose={() => setAccountOpen(false)} />}
      {allocFor && <AllocationEditor focusId={allocFor.projectId} onClose={() => setAllocFor(null)} />}
    </div>
  );
}

/** Running clock, visible from every view. */
function TimerPill({ onOpen }: { onOpen(): void }) {
  const { data, actions } = useStore();
  const running = data.time.entries.find((e) => !e.end);
  const now = useNow(!!running);
  if (!running) return null;
  const task = data.tasks.find((t) => t.id === running.taskId);
  return (
    <div className="timer-pill">
      <button className="timer-pill-main" onClick={onOpen} title={task ? `Working on ${task.title}` : 'Running clock'}>
        <span className="rec-dot" aria-hidden="true" />
        <span className="timer-pill-key">{task ? taskKey(task, data) : '—'}</span>
        <span className="timer-pill-clock">{fmtClock((now - Date.parse(running.start)) / 1000)}</span>
      </button>
      <button className="timer-pill-pause" onClick={() => actions.pauseTimer()} aria-label="Pause the clock" title="Pause">
        <PauseIcon />
      </button>
    </div>
  );
}

function ThemeToggle() {
  const { theme, followsSystem, toggle, followSystem } = useTheme();
  const next = theme === 'dark' ? 'light' : 'dark';
  return (
    <button
      className="btn ghost theme-btn"
      onClick={toggle}
      onContextMenu={(e) => {
        e.preventDefault();
        followSystem();
      }}
      aria-label={`Switch to ${next} mode`}
      title={`Switch to ${next} mode${followsSystem ? ' (currently following your system)' : ' · right-click to follow your system'}`}
    >
      {theme === 'dark' ? (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
          <circle cx="12" cy="12" r="4.5" />
          <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </svg>
      ) : (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11z" />
        </svg>
      )}
    </button>
  );
}
