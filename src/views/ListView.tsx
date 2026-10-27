import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  closestCenter, CollisionDetection, DndContext, DragEndEvent, DragOverEvent, DragOverlay, DragStartEvent, DropAnimation,
  getFirstCollision, KeyboardSensor, MeasuringStrategy, Modifier, MouseSensor, pointerWithin, TouchSensor, UniqueIdentifier,
  useDroppable, useSensor, useSensors,
} from '@dnd-kit/core';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { Status, Task, UI } from '../types';
import { STATUS_LABEL, STATUSES } from '../types';
import { fmtShort } from '../dates';
import { filterTasks, taskKey, trackedSeconds, useStore } from '../store';
import { Avatar, Chip, Empty, fmtDuration, fmtEffort, ProgressBar } from '../ui';

type GroupBy = 'project' | 'status' | 'none';
interface Group {
  id: string;
  label: string;
  color?: string;
}

const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
const GROUP_PREFIX = 'grp:';
/** Lists only move up and down. */
const verticalOnly: Modifier = ({ transform }) => ({ ...transform, x: 0 });

const dropAnimation: DropAnimation = {
  duration: 220,
  easing: EASE,
  sideEffects: ({ active, dragOverlay }) => {
    active.node.style.opacity = '0';
    dragOverlay.node.querySelector<HTMLElement>('.row-float')?.animate(
      [{ transform: 'scale(1.015)', boxShadow: 'var(--shadow-lg)' }, { transform: 'scale(1)', boxShadow: 'none' }],
      { duration: 220, easing: EASE, fill: 'forwards' },
    );
    return () => {
      active.node.style.opacity = '';
    };
  },
};

function Row({ t, disabled, onOpen }: { t: Task; disabled: boolean; onOpen(): void }) {
  const { data, forecast, actions } = useStore();
  const hpd = data.settings.hoursPerDay;
  const f = forecast.tasks[t.id];
  const shared = (data.projects.find((p) => p.id === t.projectId)?.members.length ?? 0) > 1;
  const { setNodeRef, setActivatorNodeRef, attributes, listeners, transform, transition, isDragging } = useSortable({
    id: t.id,
    disabled,
    transition: { duration: 220, easing: EASE },
  });
  return (
    <tr
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      onClick={onOpen}
      className={`${t.status === 'blocked' ? 'row-blocked' : ''} ${isDragging ? 'row-placeholder' : ''}`}
    >
      <td className="grip-cell" onClick={(e) => e.stopPropagation()}>
        <button ref={setActivatorNodeRef} className="grip" disabled={disabled} aria-label={`Drag to reorder ${t.title}`} {...attributes} {...listeners}>
          <svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true">
            {[3, 8, 13].flatMap((y) => [<circle key={`a${y}`} cx="2.5" cy={y} r="1.3" />, <circle key={`b${y}`} cx="7.5" cy={y} r="1.3" />])}
          </svg>
        </button>
      </td>
      <td className="key">{taskKey(t, data)}</td>
      <td className="title-cell">
        {t.title} {t.scope === 'added' && <Chip tone="warn">Added</Chip>}
        {t.blocker && t.status !== 'done' && <div className="text-bad small">{t.blocker}</div>}
      </td>
      <td>{t.type}</td>
      <td onClick={(e) => e.stopPropagation()}>
        <select className={`status-select st-${t.status}`} disabled={disabled} value={t.status} onChange={(e) => actions.updateTask(t.id, { status: e.target.value as Status })}>
          {STATUSES.map((s) => (
            <option key={s.id} value={s.id}>
              {STATUS_LABEL[s.id]}
            </option>
          ))}
        </select>
      </td>
      <td>
        <span className={`prio prio-${t.priority.toLowerCase()}`}>{t.priority}</span>
      </td>
      <td className="num">{fmtEffort(f?.hours ?? 0, hpd)}</td>
      <td className="num">
        <ActualCell secs={trackedSeconds(data.time, t.id, 'all', data.me.id)} estimateHours={f?.hours ?? 0} />
      </td>
      <td className="progress-cell">
        <ProgressBar value={t.progress / 100} />
        <span className="small">{t.progress}%</span>
      </td>
      <td className="num">{fmtEffort(f?.remaining ?? 0, hpd)}</td>
      <td>{t.status === 'done' ? '' : fmtShort(f?.start)}</td>
      <td>
        <span className="finish-cell">
          {t.status === 'done' ? <span className="muted">done {fmtShort(t.doneAt)}</span> : f?.unscheduled ? <span className="text-bad">unscheduled</span> : fmtShort(f?.end)}
          {shared && <Avatar data={data} userId={f?.who ?? null} size={20} />}
        </span>
      </td>
    </tr>
  );
}

/** Tracked time, coloured against the estimate. */
function ActualCell({ secs, estimateHours }: { secs: number; estimateHours: number }) {
  if (secs < 60) return <span className="muted">—</span>;
  const ratio = estimateHours > 0 ? secs / (estimateHours * 3600) : 0;
  const tone = ratio > 1 ? 'text-bad' : ratio > 0.85 ? 'text-warn' : '';
  return (
    <span className={tone} title={estimateHours > 0 ? `${Math.round(ratio * 100)}% of estimate` : 'No estimate'}>
      {fmtDuration(secs)}
    </span>
  );
}

/** The lifted row while dragging: a compact floating strip (a <tr> can't float outside its table). */
function RowFloat({ t }: { t: Task }) {
  const { data, forecast } = useStore();
  const p = data.projects.find((x) => x.id === t.projectId);
  return (
    <div className="row-float" style={{ borderLeftColor: p?.color }}>
      <span className="grip active" aria-hidden="true">
        <svg viewBox="0 0 10 16" width="10" height="16">
          {[3, 8, 13].flatMap((y) => [<circle key={`a${y}`} cx="2.5" cy={y} r="1.3" />, <circle key={`b${y}`} cx="7.5" cy={y} r="1.3" />])}
        </svg>
      </span>
      <span className="key">{taskKey(t, data)}</span>
      <span className="row-float-title">{t.title}</span>
      <span className={`chip st-chip st-${t.status}`}>{STATUS_LABEL[t.status]}</span>
      <span className="muted small">{fmtEffort(forecast.tasks[t.id]?.hours ?? 0, data.settings.hoursPerDay)}</span>
    </div>
  );
}

function GroupBody({ id, ids, byId, canEdit, ui, over, emptyText }: {
  id: string; ids: string[]; byId: Map<string, Task>; canEdit(t: Task): boolean; ui: UI; over: boolean; emptyText: string;
}) {
  const { setNodeRef } = useDroppable({ id: GROUP_PREFIX + id });
  return (
    <SortableContext id={id} items={ids} strategy={verticalListSortingStrategy}>
      <tbody ref={setNodeRef} className={over ? 'drop-over' : ''}>
        {ids.map((tid) => {
          const t = byId.get(tid);
          return t ? <Row key={tid} t={t} disabled={!canEdit(t)} onOpen={() => ui.openTask(tid)} /> : null;
        })}
        {ids.length === 0 && (
          <tr className="drop-empty">
            <td colSpan={12}>{emptyText}</td>
          </tr>
        )}
      </tbody>
    </SortableContext>
  );
}

export function ListView({ ui }: { ui: UI }) {
  const { data, forecast, actions, canEdit, setBusy } = useStore();
  const hpd = data.settings.hoursPerDay;
  const [groupBy, setGroupBy] = useState<GroupBy>('project');
  const [showDone, setShowDone] = useState(false);
  const all = useMemo(() => filterTasks(data, ui), [data, ui.projectId, ui.search]);
  const tasks = useMemo(() => all.filter((t) => showDone || t.status !== 'done'), [all, showDone]);
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  const groups: Group[] = useMemo(() => {
    if (groupBy === 'project') {
      return data.projects.filter((p) => tasks.some((t) => t.projectId === p.id)).map((p) => ({ id: p.id, label: `${p.key} · ${p.name}`, color: p.color }));
    }
    // Status groups always show (even empty) so you can drop into any stage.
    if (groupBy === 'status') return STATUSES.filter((s) => showDone || s.id !== 'done').map((s) => ({ id: s.id, label: s.label }));
    return [{ id: 'all', label: 'All items (queue order)' }];
  }, [groupBy, data.projects, tasks, showDone]);

  const base = useMemo(() => {
    const key = (t: Task) => (groupBy === 'project' ? t.projectId : groupBy === 'status' ? t.status : 'all');
    const m: Record<string, string[]> = Object.fromEntries(groups.map((g) => [g.id, []]));
    for (const t of tasks) m[key(t)]?.push(t.id);
    return m;
  }, [tasks, groups, groupBy]);

  // Local copy while dragging; the store (and server) change only on drop.
  const [draft, setDraft] = useState<Record<string, string[]> | null>(null);
  const columns = draft ?? base;
  const columnsRef = useRef(columns);
  columnsRef.current = columns;
  const [activeId, setActiveId] = useState<string | null>(null);
  const lastOverId = useRef<UniqueIdentifier | null>(null);
  const movedGroup = useRef(false);
  const crossGroup = groupBy === 'status';

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const groupOf = (id: UniqueIdentifier): string | undefined => {
    const s = String(id);
    if (s.startsWith(GROUP_PREFIX)) return s.slice(GROUP_PREFIX.length);
    return Object.keys(columnsRef.current).find((g) => columnsRef.current[g].includes(s));
  };

  /** Same anti-jitter strategy as the Board, restricted to the dragged row's own group unless grouped by status. */
  const collision: CollisionDetection = useCallback(
    (args) => {
      const home = activeId ? groupOf(activeId) : undefined;
      const containers = crossGroup ? args.droppableContainers : args.droppableContainers.filter((c) => groupOf(c.id) === home);
      const scoped = { ...args, droppableContainers: containers };
      const hits = pointerWithin(scoped);
      let overId = getFirstCollision(hits.length ? hits : closestCenter(scoped), 'id');
      if (overId != null) {
        const g = String(overId).startsWith(GROUP_PREFIX) ? String(overId).slice(GROUP_PREFIX.length) : null;
        if (g && columnsRef.current[g]?.length) {
          const rows = containers.filter((c) => columnsRef.current[g].includes(String(c.id)));
          overId = closestCenter({ ...scoped, droppableContainers: rows })[0]?.id ?? overId;
        }
        lastOverId.current = overId;
        return [{ id: overId }];
      }
      if (movedGroup.current) lastOverId.current = activeId;
      return lastOverId.current ? [{ id: lastOverId.current }] : [];
    },
    [activeId, crossGroup],
  );

  useEffect(() => {
    requestAnimationFrame(() => {
      movedGroup.current = false;
    });
  }, [draft]);

  const finish = () => {
    setActiveId(null);
    setDraft(null);
    setBusy(false);
  };

  const onDragStart = ({ active }: DragStartEvent) => {
    setActiveId(String(active.id));
    setDraft(base);
    setBusy(true);
  };

  const onDragOver = ({ active, over }: DragOverEvent) => {
    if (!crossGroup || !over) return;
    const from = groupOf(active.id);
    const to = groupOf(over.id);
    if (!from || !to || from === to) return;
    setDraft((prev) => {
      const c = prev ?? base;
      const target = c[to];
      const overIndex = target.indexOf(String(over.id));
      let index = target.length;
      if (overIndex >= 0) {
        const r = active.rect.current.translated;
        index = overIndex + (r && r.top + r.height / 2 > over.rect.top + over.rect.height / 2 ? 1 : 0);
      }
      movedGroup.current = true;
      return { ...c, [from]: c[from].filter((x) => x !== active.id), [to]: [...target.slice(0, index), String(active.id), ...target.slice(index)] };
    });
  };

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    const id = String(active.id);
    const g = groupOf(id);
    if (!over || !g) return finish();
    let list = columnsRef.current[g];
    if (groupOf(over.id) === g && !String(over.id).startsWith(GROUP_PREFIX)) {
      const from = list.indexOf(id);
      const to = list.indexOf(String(over.id));
      if (to >= 0 && from !== to) list = arrayMove(list, from, to);
    }
    const t = byId.get(id);
    const i = list.indexOf(id);
    const prev = byId.get(list[i - 1]);
    const next = byId.get(list[i + 1]);
    const newStatus = crossGroup ? (g as Status) : t?.status;
    if (t && (base[g]?.indexOf(id) !== i || newStatus !== t.status)) {
      const rank = prev && next ? (prev.rank + next.rank) / 2 : prev ? prev.rank + 1 : next ? next.rank - 1 : t.rank;
      actions.updateTask(id, newStatus !== t.status ? { status: newStatus, rank } : { rank });
    }
    finish();
  };

  const active = activeId ? byId.get(activeId) : undefined;
  const overGroup = activeId && crossGroup ? groupOf(activeId) : undefined;
  const hint =
    groupBy === 'status' ? 'Drag rows (⠿) to reorder, or into another status to change it.' : 'Drag rows (⠿) to re-prioritise — the order is your work queue.';

  return (
    <div className="list-view">
      <div className="toolbar">
        <label>
          Group by{' '}
          <select value={groupBy} onChange={(e) => setGroupBy(e.target.value as GroupBy)}>
            <option value="project">Project</option>
            <option value="status">Status</option>
            <option value="none">None (queue)</option>
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} /> Show done ({all.length - all.filter((t) => t.status !== 'done').length})
        </label>
        <span className="muted small">{hint}</span>
        <button className="btn" onClick={() => ui.newTask()}>
          New item
        </button>
      </div>

      {tasks.length === 0 && groupBy !== 'status' && <Empty>No items match.</Empty>}
      <DndContext
        sensors={sensors}
        collisionDetection={collision}
        modifiers={[verticalOnly]}
        measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragEnd={onDragEnd}
        onDragCancel={finish}
      >
        {groups.map((g) => {
          const ids = columns[g.id] ?? [];
          const est = ids.reduce((s, id) => s + (forecast.tasks[id]?.hours ?? 0), 0);
          const rem = ids.reduce((s, id) => s + (forecast.tasks[id]?.remaining ?? 0), 0);
          if (!ids.length && groupBy !== 'status') return null;
          return (
            <section key={g.id} className={`list-group ${groupBy === 'status' ? `grp-${g.id}` : ''}`}>
              <h3 style={{ borderLeftColor: g.color }}>
                {g.label} <span className="muted small">· {ids.length} items · {fmtEffort(est, hpd)} est · {fmtEffort(rem, hpd)} remaining</span>
              </h3>
              <div className={`table-wrap ${activeId ? 'is-dragging' : ''}`}>
                <table className="table">
                  <thead>
                    <tr>
                      <th />
                      <th>Key</th>
                      <th>Title</th>
                      <th>Type</th>
                      <th>Status</th>
                      <th>Priority</th>
                      <th className="num">Estimate</th>
                      <th className="num">Actual</th>
                      <th>Progress</th>
                      <th className="num">Remaining</th>
                      <th>Start</th>
                      <th>Finish</th>
                    </tr>
                  </thead>
                  <GroupBody
                    id={g.id}
                    ids={ids}
                    byId={byId}
                    canEdit={(t) => canEdit(t.projectId)}
                    ui={ui}
                    over={overGroup === g.id && active?.status !== g.id}
                    emptyText={`Drop here to mark as ${g.label.toLowerCase()}`}
                  />
                </table>
              </div>
            </section>
          );
        })}
        {/* Portal to <body>: glass panels (backdrop-filter) would otherwise become the containing block for the fixed overlay. */}
        {createPortal(
          <DragOverlay dropAnimation={dropAnimation} modifiers={[verticalOnly]}>
            {active ? <RowFloat t={active} /> : null}
          </DragOverlay>,
          document.body,
        )}
      </DndContext>
    </div>
  );
}
