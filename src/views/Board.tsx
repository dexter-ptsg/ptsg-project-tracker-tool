import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  closestCenter, CollisionDetection, DndContext, DragEndEvent, DragOverEvent, DragOverlay, DragStartEvent, DropAnimation,
  getFirstCollision, KeyboardSensor, MeasuringStrategy, MouseSensor, pointerWithin, rectIntersection, TouchSensor,
  UniqueIdentifier, useDroppable, useSensor, useSensors,
} from '@dnd-kit/core';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { Status, Task, UI } from '../types';
import { STATUSES } from '../types';
import { filterTasks, useStore } from '../store';
import { fmtEffort, TaskCard } from '../ui';

type Columns = Record<Status, string[]>;
const STATUS_IDS = STATUSES.map((s) => s.id) as string[];
const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

const columnsOf = (tasks: Task[]): Columns =>
  Object.fromEntries(STATUSES.map((s) => [s.id, tasks.filter((t) => t.status === s.id).map((t) => t.id)])) as Columns;

/** Drop: the lifted card settles into its slot while un-tilting, then the real card fades back in. */
const dropAnimation: DropAnimation = {
  duration: 240,
  easing: EASE,
  keyframes: ({ transform }) => [
    { transform: CSS.Transform.toString(transform.initial) },
    { transform: CSS.Transform.toString({ ...transform.final, scaleX: 1, scaleY: 1 }) },
  ],
  sideEffects: ({ active, dragOverlay }) => {
    active.node.style.opacity = '0';
    const card = dragOverlay.node.querySelector<HTMLElement>('.card');
    card?.animate([{ transform: 'rotate(2.5deg) scale(1.03)' }, { transform: 'rotate(0deg) scale(1)' }], { duration: 240, easing: EASE, fill: 'forwards' });
    return () => {
      active.node.style.opacity = '';
    };
  },
};

function SortableCard({ task, disabled, onOpen }: { task: Task; disabled: boolean; onOpen(): void }) {
  const { setNodeRef, attributes, listeners, transform, transition, isDragging } = useSortable({
    id: task.id,
    disabled,
    transition: { duration: 220, easing: EASE },
  });
  return (
    <div
      ref={setNodeRef}
      // Translate only (no scale): cards of different heights would otherwise squash as they pass each other.
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={`sortable ${isDragging ? 'is-placeholder' : ''} ${disabled ? 'is-locked' : ''}`}
      {...attributes}
      {...listeners}
    >
      <TaskCard task={task} onOpen={onOpen} />
    </div>
  );
}

function Column(props: { id: Status; label: string; ids: string[]; hours: string; byId: Map<string, Task>; over: boolean; canEdit(t: Task): boolean; ui: UI; canAdd: boolean }) {
  const { setNodeRef } = useDroppable({ id: props.id });
  return (
    <div className={`column col-${props.id} ${props.over ? 'over' : ''}`}>
      <div className="column-head">
        <span>{props.label}</span>
        <span className="count">{props.ids.length}</span>
        <span className="muted small">{props.hours}</span>
        {props.canAdd && (
          <button className="icon-btn" title={`New item in ${props.label}`} onClick={() => props.ui.newTask({ status: props.id })}>
            +
          </button>
        )}
      </div>
      <SortableContext id={props.id} items={props.ids} strategy={verticalListSortingStrategy}>
        <div ref={setNodeRef} className="column-body">
          {props.ids.map((id) => {
            const t = props.byId.get(id);
            return t ? <SortableCard key={id} task={t} disabled={!props.canEdit(t)} onOpen={() => props.ui.openTask(id)} /> : null;
          })}
          {props.ids.length === 0 && <div className="column-empty">Drop items here</div>}
        </div>
      </SortableContext>
    </div>
  );
}

export function Board({ ui }: { ui: UI }) {
  const { data, forecast, actions, canEdit, setBusy } = useStore();
  const hpd = data.settings.hoursPerDay;
  const tasks = useMemo(() => filterTasks(data, ui), [data, ui.projectId, ui.search]);
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const base = useMemo(() => columnsOf(tasks), [tasks]);

  // While dragging we work on a local copy so the store (and the server) only change on drop.
  const [draft, setDraft] = useState<Columns | null>(null);
  const columns = draft ?? base;
  const columnsRef = useRef(columns);
  columnsRef.current = columns;
  const [activeId, setActiveId] = useState<string | null>(null);
  const lastOverId = useRef<UniqueIdentifier | null>(null);
  const movedContainer = useRef(false);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    // Press-and-hold on touch so normal scrolling still works.
    useSensor(TouchSensor, { activationConstraint: { delay: 180, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const findColumn = (id: UniqueIdentifier): Status | undefined => {
    const c = columnsRef.current;
    if (STATUS_IDS.includes(String(id))) return id as Status;
    return (Object.keys(c) as Status[]).find((k) => c[k].includes(String(id)));
  };

  /**
   * Anti-jitter collision detection:
   *  - pointer position decides the column (not card rectangles, which overlap while animating);
   *  - inside a column, the closest card centre wins;
   *  - right after a card hops columns, keep the last target for a frame so the layout shift
   *    caused by the hop can't immediately bounce it back (the classic kanban "vibration").
   */
  const collision: CollisionDetection = useCallback(
    (args) => {
      const pointer = pointerWithin(args);
      const hits = pointer.length ? pointer : rectIntersection(args);
      let overId = getFirstCollision(hits, 'id');
      if (overId != null) {
        if (STATUS_IDS.includes(String(overId))) {
          const items = columnsRef.current[overId as Status];
          if (items.length) {
            const inColumn = args.droppableContainers.filter((c) => c.id !== overId && items.includes(String(c.id)));
            overId = closestCenter({ ...args, droppableContainers: inColumn })[0]?.id ?? overId;
          }
        }
        lastOverId.current = overId;
        return [{ id: overId }];
      }
      if (movedContainer.current) lastOverId.current = activeId;
      return lastOverId.current ? [{ id: lastOverId.current }] : [];
    },
    [activeId],
  );

  useEffect(() => {
    requestAnimationFrame(() => {
      movedContainer.current = false;
    });
  }, [draft]);

  const onDragStart = ({ active }: DragStartEvent) => {
    setActiveId(String(active.id));
    setDraft(base);
    setBusy(true);
  };

  const onDragOver = ({ active, over }: DragOverEvent) => {
    if (!over) return;
    const from = findColumn(active.id);
    const to = findColumn(over.id);
    if (!from || !to || from === to) return;
    setDraft((prev) => {
      const c = prev ?? base;
      const target = c[to];
      const overIndex = target.indexOf(String(over.id));
      let index = target.length;
      if (overIndex >= 0) {
        // Insert after the hovered card when the dragged card's centre is past that card's middle.
        const r = active.rect.current.translated;
        const below = r && r.top + r.height / 2 > over.rect.top + over.rect.height / 2;
        index = overIndex + (below ? 1 : 0);
      }
      movedContainer.current = true;
      return {
        ...c,
        [from]: c[from].filter((id) => id !== active.id),
        [to]: [...target.slice(0, index), String(active.id), ...target.slice(index)],
      };
    });
  };

  const finish = () => {
    setActiveId(null);
    setDraft(null);
    setBusy(false);
  };

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    const id = String(active.id);
    const col = findColumn(id);
    if (!over || !col) return finish();
    let list = columnsRef.current[col];
    const overCol = findColumn(over.id);
    if (overCol === col) {
      const from = list.indexOf(id);
      const to = STATUS_IDS.includes(String(over.id)) ? list.length - 1 : list.indexOf(String(over.id));
      if (to >= 0 && from !== to) list = arrayMove(list, from, to);
    }
    const task = byId.get(id);
    const i = list.indexOf(id);
    const prev = byId.get(list[i - 1]);
    const next = byId.get(list[i + 1]);
    const sameSpot = task?.status === col && base[col].indexOf(id) === i;
    if (task && !sameSpot) {
      // New queue position between the visible neighbours.
      const rank = prev && next ? (prev.rank + next.rank) / 2 : prev ? prev.rank + 1 : next ? next.rank - 1 : task.rank;
      actions.updateTask(id, col === task.status ? { rank } : { status: col, rank });
    }
    finish();
  };

  const active = activeId ? byId.get(activeId) : undefined;
  const overColumn = activeId ? findColumn(activeId) : undefined;
  const editableProjects = data.projects.filter((p) => canEdit(p.id));
  const canAdd = ui.projectId ? canEdit(ui.projectId) : editableProjects.length > 0;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collision}
      measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onDragCancel={finish}
    >
      <div className={`board ${activeId ? 'is-dragging' : ''}`}>
        {STATUSES.map((s) => (
          <Column
            key={s.id}
            id={s.id}
            label={s.label}
            ids={columns[s.id]}
            byId={byId}
            over={overColumn === s.id && active?.status !== s.id}
            hours={fmtEffort(columns[s.id].reduce((sum, id) => sum + (forecast.tasks[id]?.hours ?? 0), 0), hpd)}
            canEdit={(t) => canEdit(t.projectId)}
            canAdd={canAdd}
            ui={ui}
          />
        ))}
      </div>
      {/* Portal to <body>: glass panels (backdrop-filter) would otherwise become the containing block for the fixed overlay. */}
      {createPortal(<DragOverlay dropAnimation={dropAnimation}>{active ? <TaskCard task={active} overlay /> : null}</DragOverlay>, document.body)}
    </DndContext>
  );
}
