import { useState } from 'react';
import type { AbsenceType } from '../types';
import { ABSENCE_TYPES } from '../types';
import { addDays, DOW_LABELS, fmtDate, fmtShort, startOfWeek } from '../dates';
import { useStore } from '../store';
import { UK_BANK_HOLIDAYS } from '../holidays';
import { Empty, fmtEffort } from '../ui';

const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

export function Availability() {
  const { data, today, cal, actions } = useStore();
  const s = data.settings;
  const [hol, setHol] = useState({ date: '', name: '' });
  const [abs, setAbs] = useState({ start: '', end: '', partial: false, hoursOff: 4, type: 'Annual leave' as AbsenceType, note: '' });
  const [showPast, setShowPast] = useState(false);

  const holidays = data.holidays.filter((h) => showPast || h.date >= today);
  const absences = data.absences.filter((a) => showPast || a.end >= today);

  const addAbsence = () => {
    if (!abs.start) return;
    const end = abs.end && abs.end >= abs.start ? abs.end : abs.start;
    actions.addAbsence({ start: abs.start, end, hoursOff: abs.partial ? abs.hoursOff : null, type: abs.type, note: abs.note });
    setAbs({ ...abs, start: '', end: '', note: '' });
  };

  // Capacity heatmap for the next 12 weeks.
  const weeks = Array.from({ length: 12 }, (_, w) => addDays(startOfWeek(today), w * 7));

  return (
    <div className="avail">
      <section className="panel">
        <h2>Working pattern</h2>
        <div className="form-grid">
          <label>
            Hours per working day
            <input type="number" min={1} max={24} step={0.25} value={s.hoursPerDay} onChange={(e) => actions.updateSettings({ hoursPerDay: Math.max(0.25, Number(e.target.value) || 0) })} />
            <span className="hint">Used to convert "days" of effort to hours.</span>
          </label>
          <div>
            <div className="label">Working days</div>
            <div className="days-pick">
              {WEEK_ORDER.map((d) => (
                <label key={d} className={`day-chip ${s.workDays.includes(d) ? 'on' : ''}`}>
                  <input
                    type="checkbox"
                    checked={s.workDays.includes(d)}
                    onChange={(e) => actions.updateSettings({ workDays: e.target.checked ? [...s.workDays, d] : s.workDays.filter((x) => x !== d) })}
                  />
                  {DOW_LABELS[d]}
                </label>
              ))}
            </div>
          </div>
        </div>
        <div className="label" style={{ marginTop: 16 }}>
          Scheduling mode
        </div>
        <label className="radio">
          <input type="radio" checked={s.scheduleMode === 'queue'} onChange={() => actions.updateSettings({ scheduleMode: 'queue' })} />
          <span>
            <strong>Single queue</strong> — work one item at a time, in list order across all projects (like a running Excel schedule).
          </span>
        </label>
        <label className="radio">
          <input type="radio" checked={s.scheduleMode === 'allocation'} onChange={() => actions.updateSettings({ scheduleMode: 'allocation' })} />
          <span>
            <strong>Parallel by allocation</strong> — split each day across projects by your allocation % (set them with Allocation on the Dashboard; 0% means you're not working on a project). When a project runs out of work its share goes to the others.
          </span>
        </label>
        <label className="contingency">
          <span>
            <strong>Contingency buffer</strong> — extra % on remaining effort for the cautious forecast shown next to every date.
          </span>
          <span className="contingency-input">
            <input type="number" min={0} max={200} step={5} value={s.contingency} onChange={(e) => actions.updateSettings({ contingency: Math.max(0, Math.min(200, Number(e.target.value) || 0)) })} />
            %
          </span>
        </label>
      </section>

      <section className="panel">
        <h2>Capacity — next 12 weeks</h2>
        <div className="heatmap">
          <div className="hm-row hm-head">
            <span />
            {WEEK_ORDER.map((d) => (
              <span key={d}>{DOW_LABELS[d][0]}</span>
            ))}
            <span>Total</span>
          </div>
          {weeks.map((w) => {
            const ds = WEEK_ORDER.map((_, i) => addDays(w, i));
            const total = ds.reduce((sum, d) => sum + (d >= today ? cal.capacity(d) : 0), 0);
            return (
              <div key={w} className="hm-row">
                <span className="muted small">{fmtShort(w)}</span>
                {ds.map((d) => {
                  const c = cal.capacity(d);
                  const reason = cal.holiday(d) ?? cal.absencesOn(d).map((a) => a.type).join(', ');
                  const cls = d < today ? 'past' : cal.holiday(d) ? 'hol' : !cal.isWorkingDay(d) ? 'off' : c <= 0 ? 'abs' : c < s.hoursPerDay ? 'partial' : 'full';
                  return (
                    <span key={d} className={`hm-cell ${cls} ${d === today ? 'is-today' : ''}`} title={`${fmtDate(d)}: ${c}h available${reason ? ` (${reason})` : ''}`}>
                      {cls === 'full' || cls === 'partial' ? c : cls === 'abs' ? '0' : ''}
                    </span>
                  );
                })}
                <span className="small">{fmtEffort(total, s.hoursPerDay)}</span>
              </div>
            );
          })}
        </div>
      </section>

      <section className="panel">
        <div className="section-head">
          <h2>Leave & absences</h2>
          <label className="check small">
            <input type="checkbox" checked={showPast} onChange={(e) => setShowPast(e.target.checked)} /> show past
          </label>
        </div>
        <div className="inline-form">
          <input type="date" value={abs.start} onChange={(e) => setAbs({ ...abs, start: e.target.value })} aria-label="From" />
          <span>to</span>
          <input type="date" value={abs.end} min={abs.start} onChange={(e) => setAbs({ ...abs, end: e.target.value })} aria-label="To" />
          <select value={abs.type} onChange={(e) => setAbs({ ...abs, type: e.target.value as AbsenceType })}>
            {ABSENCE_TYPES.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
          <label className="check">
            <input type="checkbox" checked={abs.partial} onChange={(e) => setAbs({ ...abs, partial: e.target.checked })} /> part day
          </label>
          {abs.partial && (
            <label className="check">
              <input type="number" min={0.25} step={0.25} style={{ width: 70 }} value={abs.hoursOff} onChange={(e) => setAbs({ ...abs, hoursOff: Number(e.target.value) || 0 })} />
              h off/day
            </label>
          )}
          <input placeholder="Note" value={abs.note} onChange={(e) => setAbs({ ...abs, note: e.target.value })} />
          <button className="btn" onClick={addAbsence} disabled={!abs.start}>
            Add
          </button>
        </div>
        {absences.length === 0 && <Empty>No leave booked.</Empty>}
        <ul className="rows">
          {absences.map((a) => (
            <li key={a.id}>
              <div>
                <strong>{a.type}</strong> {a.note && <span className="muted">— {a.note}</span>}
                <div className="small muted">
                  {a.start === a.end ? fmtDate(a.start) : `${fmtDate(a.start)} – ${fmtDate(a.end)}`} · {a.hoursOff == null ? 'full day' : `${a.hoursOff}h off per day`}
                </div>
              </div>
              <button className="icon-btn" onClick={() => actions.removeAbsence(a.id)} aria-label="Remove">
                ×
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section className="panel">
        <div className="section-head">
          <h2>Holidays</h2>
          <button className="btn ghost" onClick={() => actions.addHolidays(UK_BANK_HOLIDAYS)}>
            Add UK bank holidays 2026–27
          </button>
        </div>
        <div className="inline-form">
          <input type="date" value={hol.date} onChange={(e) => setHol({ ...hol, date: e.target.value })} aria-label="Date" />
          <input placeholder="Name (e.g. Company day)" value={hol.name} onChange={(e) => setHol({ ...hol, name: e.target.value })} />
          <button
            className="btn"
            disabled={!hol.date}
            onClick={() => {
              actions.addHolidays([{ date: hol.date, name: hol.name || 'Holiday' }]);
              setHol({ date: '', name: '' });
            }}
          >
            Add
          </button>
        </div>
        {holidays.length === 0 && <Empty>No holidays.</Empty>}
        <ul className="rows">
          {holidays.map((h) => (
            <li key={h.id}>
              <div>
                {h.name} <span className="small muted">· {fmtDate(h.date)}</span>
              </div>
              <button className="icon-btn" onClick={() => actions.removeHoliday(h.id)} aria-label="Remove">
                ×
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
