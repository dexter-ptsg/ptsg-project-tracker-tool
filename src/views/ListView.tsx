import { useState } from 'react';
import type { Status, Task, UI } from '../types';
import { STATUS_LABEL, STATUSES } from '../types';

import { fmtShort } from '../dates';
import { filterTasks, taskKey, useStore } from '../store';
import { Chip, Empty, fmtEffort, ProgressBar } from '../ui';

type GroupBy = 'project' | 'status' | 'none';

export function ListView({ ui }: { ui: UI }) {
  const { data, forecast, actions, canEdit } = useStore();
  const hpd = data.settings.hoursPerDay;
  const [groupBy, setGroupBy] = useState<GroupBy>('project');
  const [showDone, setShowDone] = useState(false);
  const all = filterTasks(data, ui);
  const tasks = all.filter((t) => showDone || t.status !== 'done');

  const groups: { id: string; label: string; color?: string; tasks: Task[] }[] =
    groupBy === 'project'
      ? data.projects
          .map((p) => ({ id: p.id, label: `${p.key} · ${p.name}`, color: p.color, tasks: tasks.filter((t) => t.projectId === p.id) }))
          .filter((g) => g.tasks.length)
      : groupBy === 'status'
        ? STATUSES.map((s) => ({ id: s.id, label: s.label, tasks: tasks.filter((t) => t.status === s.id) })).filter((g) => g.tasks.length)
        : [{ id: 'all', label: 'All items (queue order)', tasks }];

  // Moving within the visible order swaps queue rank with the neighbour.
  const move = (list: Task[], i: number, dir: -1 | 1) => {
    const other = list[i + dir];
    if (other) actions.swapRank(list[i].id, other.id);
  };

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
        <span className="muted small">Order = work queue. Use ↑ ↓ to re-prioritise; forecasts update instantly.</span>
        <button className="btn" onClick={() => ui.newTask()}>
          New item
        </button>
      </div>

      {groups.length === 0 && <Empty>No items match.</Empty>}
      {groups.map((g) => {
        const est = g.tasks.reduce((s, t) => s + (forecast.tasks[t.id]?.hours ?? 0), 0);
        const rem = g.tasks.reduce((s, t) => s + (forecast.tasks[t.id]?.remaining ?? 0), 0);
        return (
          <section key={g.id} className="list-group">
            <h3 style={{ borderLeftColor: g.color }}>
              {g.label} <span className="muted small">· {g.tasks.length} items · {fmtEffort(est, hpd)} est · {fmtEffort(rem, hpd)} remaining</span>
            </h3>
            <div className="table-wrap">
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
                    <th>Progress</th>
                    <th className="num">Remaining</th>
                    <th>Start</th>
                    <th>Finish</th>
                  </tr>
                </thead>
                <tbody>
                  {g.tasks.map((t, i) => {
                    const f = forecast.tasks[t.id];
                    return (
                      <tr key={t.id} onClick={() => ui.openTask(t.id)} className={t.status === 'blocked' ? 'row-blocked' : ''}>
                        <td className="reorder" onClick={(e) => e.stopPropagation()}>
                          <button className="icon-btn" disabled={i === 0 || !canEdit(t.projectId)} onClick={() => move(g.tasks, i, -1)} aria-label="Move up">
                            ↑
                          </button>
                          <button className="icon-btn" disabled={i === g.tasks.length - 1 || !canEdit(t.projectId)} onClick={() => move(g.tasks, i, 1)} aria-label="Move down">
                            ↓
                          </button>
                        </td>
                        <td className="key">{taskKey(t, data)}</td>
                        <td className="title-cell">
                          {t.title} {t.scope === 'added' && <Chip tone="warn">Added</Chip>}
                          {t.blocker && t.status !== 'done' && <div className="text-bad small">{t.blocker}</div>}
                        </td>
                        <td>{t.type}</td>
                        <td onClick={(e) => e.stopPropagation()}>
                          <select className={`status-select st-${t.status}`} disabled={!canEdit(t.projectId)} value={t.status} onChange={(e) => actions.updateTask(t.id, { status: e.target.value as Status })}>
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
                        <td className="num">{fmtEffort(forecast.tasks[t.id]?.hours ?? 0, hpd)}</td>
                        <td className="progress-cell">
                          <ProgressBar value={t.progress / 100} />
                          <span className="small">{t.progress}%</span>
                        </td>
                        <td className="num">{fmtEffort(f?.remaining ?? 0, hpd)}</td>
                        <td>{t.status === 'done' ? '' : fmtShort(f?.start)}</td>
                        <td>{t.status === 'done' ? <span className="muted">done {fmtShort(t.doneAt)}</span> : f?.unscheduled ? <span className="text-bad">unscheduled</span> : fmtShort(f?.end)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
    </div>
  );
}
