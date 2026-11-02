import { forwardRef, HTMLAttributes, ReactNode, useEffect, useState } from 'react';
import type { AppData, Project, Task } from './types';
import type { ProjectForecast } from './forecast';
import { fmtShort } from './dates';
import { personName, taskKey, useStore } from './store';

export function fmtEffort(hours: number, hpd: number): string {
  if (!(hours > 0.01)) return '0h';
  let d = Math.floor(hours / hpd + 1e-9);
  let h = Math.round((hours - d * hpd) * 2) / 2;
  if (h >= hpd) {
    d += 1;
    h = 0;
  }
  return [d ? `${d}d` : '', h ? `${h}h` : ''].filter(Boolean).join(' ');
}

export const pct = (v: number) => `${Math.round(v * 100)}%`;

export function fmtVariance(v: number | null): string {
  if (v == null) return '—';
  if (v === 0) return 'on the day';
  return v > 0 ? `${v} wd late` : `${-v} wd early`;
}

export type Tone = 'good' | 'warn' | 'bad' | 'neutral' | 'info';

export function Chip({ tone = 'neutral', children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span className={`chip ${tone}`} title={title}>
      {children}
    </span>
  );
}

/** Status glyphs so state is never carried by colour alone. */
export function StatusIcon({ tone }: { tone: Tone }) {
  const paths: Record<Tone, ReactNode> = {
    bad: <path d="M8 4.5v4.2M8 11.2v.3" strokeLinecap="round" />,
    warn: <path d="M8 5v3.6M8 11v.3" strokeLinecap="round" />,
    good: <path d="M5 8.2l2 2 4-4.4" strokeLinecap="round" strokeLinejoin="round" fill="none" />,
    info: <path d="M8 7.2v4M8 4.8v.3" strokeLinecap="round" />,
    neutral: <path d="M5 8h6" strokeLinecap="round" />,
  };
  return (
    <span className={`status-icon ${tone}`} aria-hidden="true">
      <svg viewBox="0 0 16 16" width="16" height="16" stroke="currentColor" strokeWidth="1.8">
        {tone === 'warn' ? <path d="M8 1.8l6.6 11.6H1.4z" fill="currentColor" opacity=".16" stroke="none" /> : <circle cx="8" cy="8" r="7" fill="currentColor" opacity=".16" stroke="none" />}
        {paths[tone]}
      </svg>
    </span>
  );
}

export function ProgressBar({ value, color, marker }: { value: number; color?: string; marker?: number | null }) {
  return (
    <div className="bar">
      <div className="bar-fill" style={{ width: pct(Math.min(1, Math.max(0, value))), background: color }} />
      {marker != null && <div className="bar-marker" style={{ left: pct(marker) }} title={`Time elapsed: ${pct(marker)}`} />}
    </div>
  );
}

export function healthOf(p: Project, pf: ProjectForecast | undefined): { label: string; tone: Tone } {
  if (p.status === 'onhold') return { label: 'On hold', tone: 'neutral' };
  if (!pf || pf.openCount === 0 || p.status === 'done') return { label: 'Complete', tone: 'good' };
  if (pf.unscheduled) return { label: "Can't schedule", tone: 'bad' };
  if (pf.paused) return { label: '0% allocated', tone: 'neutral' };
  if (pf.varianceTarget == null) return { label: 'No target', tone: 'neutral' };
  if (pf.varianceTarget > 0) return { label: `${pf.varianceTarget} wd late`, tone: 'bad' };
  if (pf.varianceTarget >= -2) return { label: 'At risk', tone: 'warn' };
  return { label: 'On track', tone: 'good' };
}

// Avatars: initials on a hue derived from the user id, so a person keeps their colour everywhere.
const AVATAR_HUES = ['#2a78d6', '#eb6834', '#1baf7a', '#6250d6', '#e34948', '#008300', '#d55181', '#c98500'];
function hueFor(id: string) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return AVATAR_HUES[h % AVATAR_HUES.length];
}
export function Avatar({ data, userId, size = 22 }: { data: AppData; userId: string | null; size?: number }) {
  const all = [...data.people, ...(data.managers ?? []), ...(data.reports ?? [])];
  const name = userId ? (all.find((p) => p.id === userId)?.displayName ?? '?') : '?';
  const initials = name
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
  return (
    <span className="avatar" title={personName(data, userId)} style={{ width: size, height: size, fontSize: size * 0.42, background: userId ? hueFor(userId) : undefined }}>
      {initials}
    </span>
  );
}
export function AvatarStack({ data, ids, max = 4 }: { data: AppData; ids: string[]; max?: number }) {
  return (
    <span className="avatar-stack">
      {ids.slice(0, max).map((id) => (
        <Avatar key={id} data={data} userId={id} />
      ))}
      {ids.length > max && <span className="avatar more">+{ids.length - max}</span>}
    </span>
  );
}

export function PinIcon({ filled, className, title }: { filled?: boolean; className?: string; title?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" width="14" height="14" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" aria-hidden={title ? undefined : true} role={title ? 'img' : undefined}>
      {title && <title>{title}</title>}
      <path d="M6 1.75h4l-.5 4 2.5 2.5v1H4v-1l2.5-2.5z" />
      <path d="M8 9.25v5" fill="none" />
    </svg>
  );
}

export function EditIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
      <path d="M10.5 2.5l3 3L6 13H3v-3z" />
      <path d="M9 4l3 3" />
    </svg>
  );
}

/** Pin / unpin an item to the top of your Today plan. */
export function PinButton({ taskId, title, variant = 'round' }: { taskId: string; title: string; variant?: 'round' | 'btn' }) {
  const { data, actions, offline } = useStore();
  const pinned = data.pins.includes(taskId);
  const label = pinned ? `Unpin ${title}` : `Pin ${title} to the top of your plan`;
  if (variant === 'btn')
    return (
      <button className={`btn ghost pin-btn ${pinned ? 'on' : ''}`} disabled={offline} onClick={() => actions.togglePin(taskId)} aria-pressed={pinned} title={label}>
        <PinIcon filled={pinned} /> {pinned ? 'Pinned' : 'Pin'}
      </button>
    );
  return (
    <button className={`round-btn pin-btn ${pinned ? 'on' : ''}`} disabled={offline} onClick={() => actions.togglePin(taskId)} aria-pressed={pinned} aria-label={label} title={pinned ? 'Unpin' : 'Pin to top'}>
      <PinIcon filled={pinned} />
    </button>
  );
}

// Open modals, innermost last: Escape only closes the top one (e.g. a session editor over an item).
const modalStack: object[] = [];

export function Modal(props: { title: string; onClose(): void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const [me] = useState(() => ({}));
  useEffect(() => {
    modalStack.push(me);
    return () => void modalStack.splice(modalStack.indexOf(me), 1);
  }, [me]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && modalStack[modalStack.length - 1] === me && props.onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className={`modal ${props.wide ? 'wide' : ''}`} role="dialog" aria-label={props.title}>
        <div className="modal-head">
          <h2>{props.title}</h2>
          <button className="icon-btn" onClick={props.onClose} aria-label="Close">
            ×
          </button>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.footer && <div className="modal-foot">{props.footer}</div>}
      </div>
    </div>
  );
}

/** Presentational card. Drag behaviour is supplied by the Board's sortable wrapper. */
export const TaskCard = forwardRef<HTMLDivElement, { task: Task; onOpen?(): void; overlay?: boolean } & HTMLAttributes<HTMLDivElement>>(
  function TaskCard({ task, onOpen, overlay, className, ...rest }, ref) {
    const { data, forecast } = useStore();
    const p = data.projects.find((x) => x.id === task.projectId);
    const f = forecast.tasks[task.id];
    const hpd = data.settings.hoursPerDay;
    const open = task.status !== 'done';
    const shared = (p?.members.length ?? 0) > 1;
    return (
      <div
        ref={ref}
        className={`card ${task.status === 'blocked' ? 'is-blocked' : ''} ${overlay ? 'is-overlay' : ''} ${className ?? ''}`}
        style={{ borderLeftColor: p?.color }}
        onClick={onOpen}
        {...rest}
      >
        <div className="card-top">
          <span className="key">{taskKey(task, data)}</span>
          {task.scope === 'added' && <Chip tone="warn">Added</Chip>}
          <span className={`prio prio-${task.priority.toLowerCase()}`}>{task.priority}</span>
          {data.pins.includes(task.id) && <PinIcon filled className="card-pin" title="Pinned to your plan" />}
        </div>
        <div className="card-title">{task.title}</div>
        {task.blocker && open && <div className="card-blocker">{task.blocker}</div>}
        <div className="card-meta">
          <span>{task.type}</span>
          <span>{fmtEffort(f?.hours ?? 0, hpd)}</span>
          {open && f?.end && <span title="Forecast finish">→ {fmtShort(f.end)}</span>}
          {open && f?.unscheduled && <span className="text-bad">unscheduled</span>}
          {open && f?.paused && <span>0% allocated</span>}
          {shared && <Avatar data={data} userId={f?.who ?? null} size={20} />}
        </div>
        {open && task.progress > 0 && <ProgressBar value={task.progress / 100} color={p?.color} />}
      </div>
    );
  },
);

/** 1h 05m / 12m / 0m */
export function fmtDuration(secs: number): string {
  const m = Math.floor(Math.max(0, secs) / 60);
  const h = Math.floor(m / 60);
  return h ? `${h}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`;
}
/** 01:05:23 — for a ticking clock. */
export function fmtClock(secs: number): string {
  const s = Math.floor(Math.max(0, secs));
  return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((n) => String(n).padStart(2, '0')).join(':');
}

/** Actual time against the estimate. The marker is the estimate; past it the fill turns red. */
export function ActualBar({ actualSecs, estimateHours }: { actualSecs: number; estimateHours: number }) {
  const est = estimateHours * 3600;
  if (est <= 0) return <span className="muted small">{actualSecs > 0 ? `${fmtDuration(actualSecs)} · no estimate` : 'No estimate'}</span>;
  const ratio = actualSecs / est;
  const scale = Math.max(1, ratio);
  const tone = ratio > 1 ? 'over' : ratio > 0.85 ? 'near' : '';
  return (
    <span className="actual-bar" title={`${fmtDuration(actualSecs)} of ${fmtDuration(est)} estimated (${Math.round(ratio * 100)}%)`}>
      <span className="actual-track">
        <span className={`actual-fill ${tone}`} style={{ width: `${(Math.min(ratio, scale) / scale) * 100}%` }} />
        {ratio > 1 && <span className="actual-est" style={{ left: `${(1 / scale) * 100}%` }} />}
      </span>
      <span className={`actual-label ${tone}`}>
        {fmtDuration(actualSecs)} / {fmtDuration(est)}
      </span>
    </span>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}
