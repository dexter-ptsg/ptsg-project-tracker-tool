import { useState } from 'react';
import type { Priority, Project, Role, Scope, Status, Task, TaskType } from './types';
import { PRIORITIES, STATUSES, TASK_TYPES } from './types';
import { taskHours } from './forecast';
import { fmtDate } from './dates';
import { personName, taskKey, trackedSeconds, useStore } from './store';
import { PauseIcon, PlayIcon, useNow } from './views/Today';
import { PROJECT_COLORS, TASK_DEFAULTS } from './seed';
import { ActualBar, Avatar, EditIcon, fmtClock, fmtDuration, fmtEffort, Modal, PinButton } from './ui';

export function TaskEditor(props: { id?: string; preset?: Partial<Task>; defaultProjectId: string | null; onClose(): void }) {
  const { data, forecast, actions, canEdit } = useStore();
  const existing = props.id ? data.tasks.find((t) => t.id === props.id) : undefined;
  const editable = data.projects.filter((p) => canEdit(p.id));
  const fallback = editable.find((p) => p.status === 'active') ?? editable[0];
  const projectId = props.preset?.projectId ?? (props.defaultProjectId && canEdit(props.defaultProjectId) ? props.defaultProjectId : fallback?.id) ?? '';
  // New items in a baselined project default to "added" scope.
  const scopeFor = (pid?: string): Scope => (data.projects.find((p) => p.id === pid)?.baseline ? 'added' : 'original');
  const [draft, setDraft] = useState<Partial<Task>>(() => existing ?? { ...TASK_DEFAULTS, projectId, scope: scopeFor(projectId), ...props.preset });
  const set = (patch: Partial<Task>) => setDraft((d) => ({ ...d, ...patch }));

  if (!existing && !editable.length)
    return (
      <Modal title="New item" onClose={props.onClose}>
        <p>{data.projects.length ? 'You only have view access to these projects.' : 'Create a project first — items belong to a project.'}</p>
      </Modal>
    );

  const readOnly = existing ? !canEdit(existing.projectId) : false;
  const project = data.projects.find((p) => p.id === draft.projectId);
  const assigneeHpd = data.people.find((p) => p.id === (draft.assigneeId ?? project?.ownerId))?.settings.hoursPerDay ?? data.settings.hoursPerDay;
  const f = existing ? forecast.tasks[existing.id] : undefined;
  const depCandidates = data.tasks
    .filter((t) => t.id !== props.id && !draft.dependsOn?.includes(t.id) && t.status !== 'done')
    .sort((a, b) => a.rank - b.rank);

  const save = () => {
    if (readOnly || !draft.title?.trim()) return;
    const clean = { ...draft, title: draft.title.trim() };
    if (existing) actions.updateTask(existing.id, clean);
    else actions.addTask({ ...clean, projectId: clean.projectId! });
    props.onClose();
  };

  return (
    <Modal
      wide
      title={existing ? `${taskKey(existing, data)} · ${readOnly ? 'View item' : 'Edit item'}` : 'New item'}
      onClose={props.onClose}
      footer={
        readOnly ? (
          <>
            <PinButton variant="btn" taskId={existing!.id} title={existing!.title} />
            <span className="muted small">View only — ask the project owner for edit access.</span>
            <span className="spacer" />
            <button className="btn" onClick={props.onClose}>
              Close
            </button>
          </>
        ) : (
          <>
            {existing && (
              <button
                className="btn danger ghost"
                onClick={() => {
                  if (confirm(`Delete "${existing.title}"?`)) {
                    actions.deleteTask(existing.id);
                    props.onClose();
                  }
                }}
              >
                Delete
              </button>
            )}
            {existing && existing.status !== 'done' && <PinButton variant="btn" taskId={existing.id} title={existing.title} />}
            <span className="spacer" />
            <button className="btn ghost" onClick={props.onClose}>
              Cancel
            </button>
            <button className="btn primary" onClick={save} disabled={!draft.title?.trim()}>
              {existing ? 'Save' : 'Create'}
            </button>
          </>
        )
      }
    >
      <fieldset className="form-grid" disabled={readOnly}>
        <label className="span-2">
          Title
          <input autoFocus={!readOnly} value={draft.title ?? ''} onChange={(e) => set({ title: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && save()} />
        </label>
        <label>
          Project
          <select
            value={draft.projectId}
            onChange={(e) => set(existing ? { projectId: e.target.value, assigneeId: null } : { projectId: e.target.value, scope: scopeFor(e.target.value), assigneeId: null })}
          >
            {(readOnly ? data.projects : editable).map((p) => (
              <option key={p.id} value={p.id}>
                {p.key} · {p.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Assignee
          <select value={draft.assigneeId ?? ''} onChange={(e) => set({ assigneeId: e.target.value || null })}>
            <option value="">{project ? `Project owner (${personName(data, project.ownerId)})` : 'Project owner'}</option>
            {project?.members.map((m) => (
              <option key={m.userId} value={m.userId}>
                {personName(data, m.userId)}
                {m.role === 'viewer' ? ' (viewer)' : ''}
              </option>
            ))}
          </select>
        </label>
        <label>
          Type
          <select value={draft.type} onChange={(e) => set({ type: e.target.value as TaskType })}>
            {TASK_TYPES.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </label>
        <label>
          Status
          <select value={draft.status} onChange={(e) => set({ status: e.target.value as Status })}>
            {STATUSES.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Priority
          <select value={draft.priority} onChange={(e) => set({ priority: e.target.value as Priority })}>
            {PRIORITIES.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        </label>
        <label>
          Due date
          <input type="date" value={draft.dueDate ?? ''} onChange={(e) => set({ dueDate: e.target.value })} />
        </label>
        <label>
          Scope
          <select value={draft.scope ?? 'original'} onChange={(e) => set({ scope: e.target.value as Scope })}>
            <option value="original">Original scope</option>
            <option value="added">Added (outside original scope)</option>
          </select>
        </label>
        <div>
          <div className="label">Estimated effort</div>
          <div className="effort">
            <input type="number" min={0} step={0.5} value={draft.estDays ?? 0} onChange={(e) => set({ estDays: Math.max(0, Number(e.target.value) || 0) })} aria-label="Days" />
            <span>days</span>
            <input type="number" min={0} step={0.5} value={draft.estHours ?? 0} onChange={(e) => set({ estHours: Math.max(0, Number(e.target.value) || 0) })} aria-label="Hours" />
            <span>hours</span>
          </div>
          <span className="hint">
            = {fmtEffort(taskHours(draft as Task, assigneeHpd), assigneeHpd)} ({taskHours(draft as Task, assigneeHpd)}h at {assigneeHpd}h/day)
          </span>
        </div>
        <label>
          Progress: {draft.progress ?? 0}%
          <input type="range" min={0} max={100} step={5} value={draft.progress ?? 0} onChange={(e) => set({ progress: Number(e.target.value) })} />
        </label>
        <label className="span-2">
          Blocker / impediment
          <input placeholder="What's stopping this? (leave empty if nothing)" value={draft.blocker ?? ''} onChange={(e) => set({ blocker: e.target.value })} />
        </label>
        <div className="span-2">
          <div className="label">Depends on (won't be scheduled until these finish)</div>
          <div className="chips">
            {(draft.dependsOn ?? []).map((id) => {
              const t = data.tasks.find((x) => x.id === id);
              return (
                <span key={id} className="chip neutral">
                  {t ? `${taskKey(t, data)} ${t.title}` : 'missing'}
                  {!readOnly && (
                    <button type="button" className="chip-x" onClick={() => set({ dependsOn: draft.dependsOn!.filter((x) => x !== id) })} aria-label="Remove dependency">
                      ×
                    </button>
                  )}
                </span>
              );
            })}
            {!readOnly && (
              <select value="" onChange={(e) => e.target.value && set({ dependsOn: [...(draft.dependsOn ?? []), e.target.value] })}>
                <option value="">+ add dependency…</option>
                {depCandidates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {taskKey(t, data)} {t.title}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
        <label className="span-2">
          Description / notes
          <textarea rows={4} value={draft.description ?? ''} onChange={(e) => set({ description: e.target.value })} />
        </label>
      </fieldset>
      {existing && <TimeSection task={existing} readOnly={readOnly} />}
      {existing && (
        <div className="meta-line">
          Created {fmtDate(existing.createdAt)}
          {existing.startedAt && ` · Started ${fmtDate(existing.startedAt)}`}
          {existing.doneAt && ` · Done ${fmtDate(existing.doneAt)}`}
          {existing.blockedSince && ` · Blocked since ${fmtDate(existing.blockedSince)}`}
          {f && existing.status !== 'done' && (f.paused ? ' · Not forecast: 0% allocated to this project' : f.unscheduled ? ' · Not schedulable (check dependencies / project status)' : ` · Forecast ${fmtDate(f.start)} → ${fmtDate(f.end)}`)}
        </div>
      )}
    </Modal>
  );
}

export function ProjectEditor(props: { id?: string; onClose(): void }) {
  const { data, today, actions, canEdit, toast } = useStore();
  const existing = props.id ? data.projects.find((p) => p.id === props.id) : undefined;
  const [draft, setDraft] = useState<Partial<Project>>(
    () => existing ?? { startDate: today, key: '', name: '', description: '', targetDate: '', status: 'active', color: PROJECT_COLORS[data.projects.length % PROJECT_COLORS.length] },
  );
  const [invite, setInvite] = useState({ username: '', role: 'editor' as Role, busy: false });
  const set = (patch: Partial<Project>) => setDraft((d) => ({ ...d, ...patch }));
  const count = existing ? data.tasks.filter((t) => t.projectId === existing.id).length : 0;
  const isOwner = !existing || existing.myRole === 'owner';
  const readOnly = existing ? !canEdit(existing.id) : false;
  const me = existing?.members.find((m) => m.userId === data.me.id);

  const save = () => {
    if (readOnly || !draft.name?.trim()) return;
    const key = (draft.key?.trim() || draft.name.replace(/[^A-Za-z]/g, '').slice(0, 3)).toUpperCase() || 'PRJ';
    const clean = { ...draft, name: draft.name.trim(), key };
    if (existing) actions.updateProject(existing.id, clean);
    else actions.addProject(clean);
    props.onClose();
  };

  const sendInvite = async () => {
    if (!existing || !invite.username.trim()) return;
    setInvite((i) => ({ ...i, busy: true }));
    try {
      await actions.addMember(existing.id, invite.username.trim(), invite.role);
      toast(`Shared with ${invite.username.trim()}`, 'good');
      setInvite({ username: '', role: invite.role, busy: false });
    } catch {
      setInvite((i) => ({ ...i, busy: false }));
    }
  };

  return (
    <Modal
      wide
      title={existing ? (readOnly ? existing.name : 'Edit project') : 'New project'}
      onClose={props.onClose}
      footer={
        <>
          {existing && isOwner && (
            <button
              className="btn danger ghost"
              onClick={() => {
                if (confirm(`Delete project "${existing.name}" and its ${count} item(s) for everyone it's shared with?`)) {
                  actions.deleteProject(existing.id);
                  props.onClose();
                }
              }}
            >
              Delete
            </button>
          )}
          {existing && !isOwner && (
            <button
              className="btn danger ghost"
              onClick={() => {
                if (confirm(`Leave "${existing.name}"? You'll lose access until the owner shares it again.`)) {
                  actions.removeMember(existing.id, data.me.id);
                  props.onClose();
                }
              }}
            >
              Leave project
            </button>
          )}
          {existing?.baseline && !readOnly && (
            <button className="btn ghost" onClick={() => actions.clearBaseline(existing.id)}>
              Clear baseline
            </button>
          )}
          <span className="spacer" />
          <button className="btn ghost" onClick={props.onClose}>
            {readOnly ? 'Close' : 'Cancel'}
          </button>
          {!readOnly && (
            <button className="btn primary" onClick={save} disabled={!draft.name?.trim()}>
              {existing ? 'Save' : 'Create'}
            </button>
          )}
        </>
      }
    >
      <fieldset className="form-grid" disabled={readOnly}>
        <label className="span-2">
          Name
          <input autoFocus={!readOnly} value={draft.name ?? ''} onChange={(e) => set({ name: e.target.value })} />
        </label>
        <label>
          Key (prefix for item IDs)
          <input maxLength={6} placeholder="e.g. CPR" value={draft.key ?? ''} onChange={(e) => set({ key: e.target.value.toUpperCase() })} />
        </label>
        <label>
          Colour
          <div className="swatches">
            {PROJECT_COLORS.map((c) => (
              <button key={c} type="button" className={`swatch ${draft.color === c ? 'on' : ''}`} style={{ background: c }} onClick={() => set({ color: c })} aria-label={c} />
            ))}
          </div>
        </label>
        <label>
          Start date
          <input type="date" value={draft.startDate ?? ''} onChange={(e) => set({ startDate: e.target.value })} />
          <span className="hint">Work isn't scheduled before this.</span>
        </label>
        <label>
          Target / due date
          <input type="date" value={draft.targetDate ?? ''} onChange={(e) => set({ targetDate: e.target.value })} />
        </label>
        <label>
          Status
          <select value={draft.status} onChange={(e) => set({ status: e.target.value as Project['status'] })}>
            <option value="active">Active</option>
            <option value="onhold">On hold (not scheduled)</option>
            <option value="done">Done</option>
          </select>
        </label>
        <label className="span-2">
          Description
          <textarea rows={3} value={draft.description ?? ''} onChange={(e) => set({ description: e.target.value })} />
        </label>
      </fieldset>

      {existing && (
        <div className="sharing">
          <div className="section-head">
            <h3>People</h3>
            <span className="muted small">Editors can add and change items; viewers can only look.</span>
          </div>
          <ul className="rows member-rows">
            {existing.members.map((m) => {
              const self = m.userId === data.me.id;
              const canSetAlloc = isOwner || self;
              return (
                <li key={m.userId}>
                  <span className="person">
                    <Avatar data={data} userId={m.userId} size={28} />
                    <span>
                      {m.displayName}
                      {self && <span className="muted"> (you)</span>}
                      <div className="small muted">{m.username}</div>
                    </span>
                  </span>
                  <span className="member-controls">
                    <label className="alloc" title="Share of this person's time for this project — used in parallel scheduling mode">
                      <input
                        type="number"
                        min={0}
                        max={100}
                        disabled={!canSetAlloc}
                        defaultValue={m.allocation}
                        onBlur={(e) => {
                          const n = Number(e.target.value);
                          const v = e.target.value.trim() === '' || !Number.isFinite(n) ? m.allocation : Math.min(100, Math.max(0, Math.round(n)));
                          e.target.value = String(v);
                          if (v !== m.allocation) actions.updateMember(existing.id, m.userId, { allocation: v });
                        }}
                      />
                      %
                    </label>
                    {m.role === 'owner' ? (
                      <span className="chip info">Owner</span>
                    ) : isOwner ? (
                      <select value={m.role} onChange={(e) => actions.updateMember(existing.id, m.userId, { role: e.target.value as Role })}>
                        <option value="editor">Editor</option>
                        <option value="viewer">Viewer</option>
                      </select>
                    ) : (
                      <span className="chip">{m.role === 'editor' ? 'Editor' : 'Viewer'}</span>
                    )}
                    {isOwner && m.role !== 'owner' && (
                      <button className="icon-btn" aria-label={`Remove ${m.displayName}`} onClick={() => confirm(`Remove ${m.displayName} from this project?`) && actions.removeMember(existing.id, m.userId)}>
                        ×
                      </button>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
          {isOwner && (
            <div className="inline-form invite">
              <input
                placeholder="Their username"
                value={invite.username}
                autoCapitalize="none"
                autoCorrect="off"
                onChange={(e) => setInvite({ ...invite, username: e.target.value })}
                onKeyDown={(e) => e.key === 'Enter' && sendInvite()}
              />
              <select value={invite.role} onChange={(e) => setInvite({ ...invite, role: e.target.value as Role })}>
                <option value="editor">Can edit</option>
                <option value="viewer">Can view</option>
              </select>
              <button className="btn primary" disabled={!invite.username.trim() || invite.busy} onClick={sendInvite}>
                {invite.busy ? 'Sharing…' : 'Share'}
              </button>
            </div>
          )}
          {me && me.role !== 'owner' && <p className="hint">Your allocation is yours to set. Only the owner can invite or remove people.</p>}
        </div>
      )}
      {existing?.baseline && (
        <div className="meta-line">
          Baseline captured {fmtDate(existing.baseline.capturedAt)} — forecast then was {fmtDate(existing.baseline.endDate)}.
        </div>
      )}
    </Modal>
  );
}

export function AccountEditor({ onClose }: { onClose(): void }) {
  const { data, actions, toast } = useStore();
  const [name, setName] = useState(data.me.displayName);
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });
  const [busy, setBusy] = useState(false);
  const pwError = pw.next && pw.next.length < 8 ? 'At least 8 characters' : pw.confirm && pw.next !== pw.confirm ? "Passwords don't match" : '';

  const save = async () => {
    setBusy(true);
    try {
      if (name.trim() && name.trim() !== data.me.displayName) await actions.updateProfile(name.trim());
      if (pw.next) {
        await actions.changePassword(pw.current, pw.next);
        setPw({ current: '', next: '', confirm: '' });
        toast('Password changed. Other devices were signed out.', 'good');
      }
      onClose();
    } catch {
      /* toast already shown */
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Account"
      onClose={onClose}
      footer={
        <>
          <button className="btn danger ghost" onClick={() => actions.logout()}>
            Sign out
          </button>
          <span className="spacer" />
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !!pwError || (!!pw.next && !pw.current)} onClick={save}>
            Save
          </button>
        </>
      }
    >
      <div className="form-grid">
        <label className="span-2">
          Display name
          <input value={name} onChange={(e) => setName(e.target.value)} />
          <span className="hint">Signed in as <strong>{data.me.username}</strong> — that’s the username others enter to share projects with you.</span>
        </label>
        <label className="span-2">
          Current password
          <input type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
        </label>
        <label>
          New password
          <input type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
        </label>
        <label>
          Confirm new password
          <input type="password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />
          {pwError && <span className="hint text-bad">{pwError}</span>}
        </label>
      </div>
      <Managers />
    </Modal>
  );
}

/** Tracked time vs estimate for one item, with a clock control and your recent sessions. */
function TimeSection({ task, readOnly }: { task: Task; readOnly: boolean }) {
  const { data, forecast, actions } = useStore();
  const running = data.time.entries.find((e) => !e.end);
  const runningHere = running?.taskId === task.id;
  const now = useNow(!!running && runningHere);
  const all = trackedSeconds(data.time, task.id, 'all', data.me.id, now);
  const mine = trackedSeconds(data.time, task.id, 'mine', data.me.id, now);
  const sessions = data.time.entries.filter((e) => e.taskId === task.id).slice(-6).reverse();
  const [editingEntry, setEditingEntry] = useState<string | null>(null);
  const others = data.time.running.filter((r) => r.taskId === task.id && r.userId !== data.me.id);
  const at = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

  return (
    <div className="time-section">
      <div className="section-head">
        <h3>Time</h3>
        {!readOnly && task.status !== 'done' && (
          runningHere ? (
            <button className="btn" onClick={() => actions.pauseTimer()}>
              <PauseIcon /> Pause · {fmtClock((now - Date.parse(running!.start)) / 1000)}
            </button>
          ) : (
            <button className="btn" onClick={() => actions.startTimer(task.id)} disabled={task.status === 'blocked'} title={task.status === 'blocked' ? 'Unblock it first' : undefined}>
              <PlayIcon /> Start clock
            </button>
          )
        )}
      </div>
      <ActualBar actualSecs={all} estimateHours={forecast.tasks[task.id]?.hours ?? 0} />
      <div className="small muted time-split">
        {all > 0 ? (mine === all ? 'All tracked by you' : `You ${fmtDuration(mine)} · others ${fmtDuration(all - mine)}`) : 'No time tracked yet'}
        {others.map((r) => (
          <span key={r.userId} className="text-accent"> · {personName(data, r.userId)} is working on this now</span>
        ))}
      </div>
      {sessions.length > 0 && (
        <ul className="sessions">
          {sessions.map((e) => (
            <li key={e.id}>
              <span>{at(e.start)}{e.end ? ` – ${new Date(e.end).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : ' – now'}</span>
              <strong>{fmtDuration(((e.end ? Date.parse(e.end) : now) - Date.parse(e.start)) / 1000)}</strong>
              {!readOnly && (
                <button className="icon-btn" aria-label={`Edit session ${at(e.start)}`} title="Edit times" onClick={() => setEditingEntry(e.id)}>
                  <EditIcon />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {editingEntry && <SessionEditor entryId={editingEntry} onClose={() => setEditingEntry(null)} />}
    </div>
  );
}

/**
 * Your share of time per active project, out of a 100% budget. A slider can't go past what's left,
 * so once you're at 100% you reduce one project before you can increase another. 0% = not working on it.
 */
export function AllocationEditor({ focusId, onClose }: { focusId?: string; onClose(): void }) {
  const { data, actions } = useStore();
  const me = data.me.id;
  const projects = data.projects.filter((p) => p.status === 'active' && p.members.some((m) => m.userId === me));
  const saved = Object.fromEntries(projects.map((p) => [p.id, p.members.find((m) => m.userId === me)!.allocation]));
  const [draft, setDraft] = useState<Record<string, number>>(saved);
  const total = projects.reduce((s, p) => s + draft[p.id], 0);
  const left = 100 - total;
  // Room to grow: whatever is left of 100%, or nothing while you're over (old allocations).
  const maxFor = (id: string) => Math.max(draft[id], draft[id] + left);
  const set = (id: string, v: number) => setDraft((d) => ({ ...d, [id]: Math.min(maxFor(id), Math.max(0, Math.round(v))) }));
  const changed = projects.filter((p) => draft[p.id] !== saved[p.id]);
  const parallel = data.settings.scheduleMode === 'allocation';

  const save = () => {
    for (const p of changed) actions.updateMember(p.id, me, { allocation: draft[p.id] });
    onClose();
  };

  return (
    <Modal
      title="Your allocation"
      onClose={onClose}
      footer={
        <>
          <span className={`alloc-total ${left < 0 ? 'text-bad' : ''}`}>
            {left < 0 ? `${total}% allocated: reduce by ${-left}%` : left === 0 ? '100% allocated' : `${left}% unallocated`}
          </span>
          <span className="spacer" />
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!changed.length} onClick={save}>
            Save
          </button>
        </>
      }
    >
      <p className="hint alloc-intro">
        {parallel
          ? 'Each day is split across your projects by these shares. 0% means you’re not working on it: the forecast gives it none of your time.'
          : 'You’re on a single queue, so shares don’t split your day, but 0% still takes a project out of your plan and forecast.'}
      </p>
      <div className="alloc-total-bar" aria-hidden="true">
        {projects.map((p) => (
          <span key={p.id} style={{ width: `${(draft[p.id] / Math.max(100, total)) * 100}%`, background: p.color }} />
        ))}
      </div>
      {projects.length === 0 ? (
        <p className="muted">You’re not on any active projects.</p>
      ) : (
        <ul className="alloc-list">
          {projects.map((p) => {
            const v = draft[p.id];
            const max = maxFor(p.id);
            const locked = max === 0;
            return (
              <li key={p.id} className={`${v === 0 ? 'is-zero' : ''} ${p.id === focusId ? 'is-focus' : ''}`}>
                <div className="alloc-row-head">
                  <span className="alloc-dot" style={{ background: p.color }} />
                  <span className="key">{p.key}</span>
                  <span className="ellipsis">{p.name}</span>
                  {v === 0 && <span className="chip">Not working on it</span>}
                </div>
                <div className="alloc-row-ctl" title={locked ? 'You’ve allocated 100%. Reduce another project first.' : undefined}>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={v}
                    disabled={locked}
                    autoFocus={p.id === focusId}
                    aria-label={`${p.name} allocation`}
                    style={{ '--val': `${v}%`, '--cap': `${max}%`, '--c': p.color } as React.CSSProperties}
                    onChange={(e) => set(p.id, Number(e.target.value))}
                  />
                  <label className="alloc-num">
                    <input
                      type="number"
                      min={0}
                      max={max}
                      value={v}
                      disabled={locked}
                      aria-label={`${p.name} allocation %`}
                      onChange={(e) => e.target.value !== '' && set(p.id, Number(e.target.value))}
                    />
                    %
                  </label>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {left <= 0 && projects.some((p) => maxFor(p.id) <= draft[p.id]) && (
        <p className="hint">{left < 0 ? 'You’re over 100%. Sliders can only go down until you’re back within it.' : 'You’re at 100%. To give a project more, reduce another one first.'}</p>
      )}
    </Modal>
  );
}

/** People who can see everything you're working on (the Team view on their side). */
function Managers() {
  const { data, actions, offline } = useStore();
  const [username, setUsername] = useState('');
  const [busy, setBusy] = useState(false);
  const add = async () => {
    if (!username.trim()) return;
    setBusy(true);
    try {
      await actions.addManager(username.trim());
      setUsername('');
    } catch {
      /* toast already shown */
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="managers">
      <h3>Managers</h3>
      <p className="hint">
        A manager sees everything you're working on, read-only: your projects and items, today's plan, what's running, time tracked and time off. They can't change anything.
      </p>
      {data.managers.length > 0 && (
        <ul className="people-list">
          {data.managers.map((m) => (
            <li key={m.id}>
              <span className="person">
                <Avatar data={data} userId={m.id} size={28} />
                <span>
                  {m.displayName}
                  <div className="small muted">{m.username}</div>
                </span>
              </span>
              <button className="btn ghost small" disabled={offline} onClick={() => confirm(`Remove ${m.displayName} as your manager? They'll stop seeing your work.`) && actions.removeManager(m.id)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="inline-form">
        <input
          placeholder="Manager's username"
          value={username}
          autoCapitalize="none"
          autoCorrect="off"
          aria-label="Manager's username"
          onChange={(e) => setUsername(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
        />
        <button className="btn" disabled={offline || busy || !username.trim()} onClick={add}>
          {busy ? 'Adding…' : 'Add manager'}
        </button>
      </div>
    </div>
  );
}

// <input type="datetime-local"> works in local time: "2026-11-02T09:30".
const toLocalInput = (iso: string) => {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : '');

/** Correct a tracked session's times: one you forgot to stop, or started late. Deleting asks first. */
export function SessionEditor({ entryId, onClose }: { entryId: string; onClose(): void }) {
  const { data, actions, offline } = useStore();
  const entry = data.time.entries.find((e) => e.id === entryId);
  const [start, setStart] = useState(() => (entry ? toLocalInput(entry.start) : ''));
  const [running, setRunning] = useState(!entry?.end);
  const [end, setEnd] = useState(() => toLocalInput(entry?.end ?? new Date().toISOString()));
  const [saving, setSaving] = useState(false);
  const now = useNow(running);
  if (!entry) return null;
  const task = data.tasks.find((t) => t.id === entry.taskId);
  const label = task ? `${taskKey(task, data)} ${task.title}` : 'Deleted item';

  const startMs = start ? Date.parse(fromLocalInput(start)) : NaN;
  const endMs = running ? now : end ? Date.parse(fromLocalInput(end)) : NaN;
  const overlaps = data.time.entries.some(
    (e) => e.id !== entry.id && Date.parse(e.start) < endMs && (e.end ? Date.parse(e.end) : now) > startMs,
  );
  const error = !Number.isFinite(startMs)
    ? 'Enter a start time.'
    : !Number.isFinite(endMs)
      ? 'Enter an end time.'
      : startMs > now + 60000 || (!running && endMs > now + 60000)
        ? "Times can't be in the future."
        : endMs <= startMs
          ? 'The end has to be after the start.'
          : overlaps
            ? 'That overlaps another of your sessions.'
            : '';

  const save = async () => {
    if (error) return;
    setSaving(true);
    try {
      await actions.updateTimeEntry(entry.id, fromLocalInput(start), running ? null : fromLocalInput(end));
      onClose();
    } catch {
      /* toast already shown */
    } finally {
      setSaving(false);
    }
  };
  const remove = () => {
    const secs = ((entry.end ? Date.parse(entry.end) : now) - Date.parse(entry.start)) / 1000;
    if (!confirm(`Delete this ${fmtDuration(secs)} session on ${label}?\n\nThe time comes off the item's total. This can't be undone.`)) return;
    actions.deleteTimeEntry(entry.id);
    onClose();
  };

  return (
    <Modal
      title="Edit session"
      onClose={onClose}
      footer={
        <>
          {entry.end && (
            <button className="btn danger ghost" disabled={offline} onClick={remove}>
              Delete session
            </button>
          )}
          <span className="spacer" />
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={offline || saving || !!error} onClick={save}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <div className="session-edit">
        <div className="session-item">{label}</div>
        <div className="form-grid">
          <label>
            Started
            <input type="datetime-local" step={60} value={start} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label>
            Ended
            <input type="datetime-local" step={60} value={running ? '' : end} disabled={running} onChange={(e) => setEnd(e.target.value)} />
          </label>
          {!entry.end && (
            <label className="check span-2">
              <input type="checkbox" checked={running} onChange={(e) => setRunning(e.target.checked)} /> Still running (untick to stop it at the end time)
            </label>
          )}
        </div>
        <div className={`session-total ${error ? 'text-bad' : ''}`} role="status">
          {error || `${fmtDuration((endMs - startMs) / 1000)}${running ? ' so far' : ''}`}
        </div>
      </div>
    </Modal>
  );
}
