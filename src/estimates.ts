import type { AppData, Task } from './types';
import type { Forecast } from './forecast';

const MIN_TRACKED_SECS = 5 * 60;

export interface Overrun {
  task: Task;
  estimateSecs: number;
  actualSecs: number;
  ratio: number;
}

export interface EstimateStats {
  /** Finished items with an estimate and tracked time. */
  count: number;
  estimateSecs: number;
  actualSecs: number;
  /** actual ÷ estimate across all of them (1.25 = took 25% longer). */
  ratio: number | null;
  /** Share of items that came in at or under estimate. */
  onOrUnder: number | null;
  byType: { type: string; count: number; ratio: number }[];
  worst: Overrun[];
  /** Contingency % that would have covered ~your typical overrun. */
  suggestedContingency: number | null;
}

/**
 * How your estimates compare with tracked time, on finished items only
 * (in-progress items haven't had their full actual yet).
 */
export function estimateStats(data: AppData, forecast: Forecast, scope: (t: Task) => boolean): EstimateStats {
  const rows: Overrun[] = [];
  for (const t of data.tasks) {
    if (t.status !== 'done' || !scope(t)) continue;
    const estimateSecs = (forecast.tasks[t.id]?.hours ?? 0) * 3600;
    const actualSecs = data.time.totals[t.id]?.all ?? 0;
    if (estimateSecs <= 0 || actualSecs < MIN_TRACKED_SECS) continue;
    rows.push({ task: t, estimateSecs, actualSecs, ratio: actualSecs / estimateSecs });
  }
  const estimateSecs = rows.reduce((s, r) => s + r.estimateSecs, 0);
  const actualSecs = rows.reduce((s, r) => s + r.actualSecs, 0);
  const types = new Map<string, Overrun[]>();
  for (const r of rows) types.set(r.task.type, [...(types.get(r.task.type) ?? []), r]);

  // Suggest a buffer from the 75th-percentile item overrun, rounded to 5%.
  const sorted = rows.map((r) => r.ratio).sort((a, b) => a - b);
  const p75 = sorted.length >= 3 ? sorted[Math.floor(sorted.length * 0.75)] : null;
  const suggestedContingency = p75 == null ? null : Math.max(0, Math.round(((p75 - 1) * 100) / 5) * 5);

  return {
    count: rows.length,
    estimateSecs,
    actualSecs,
    ratio: estimateSecs ? actualSecs / estimateSecs : null,
    onOrUnder: rows.length ? rows.filter((r) => r.ratio <= 1).length / rows.length : null,
    byType: [...types].map(([type, rs]) => ({
      type,
      count: rs.length,
      ratio: rs.reduce((s, r) => s + r.actualSecs, 0) / rs.reduce((s, r) => s + r.estimateSecs, 0),
    })).sort((a, b) => b.ratio - a.ratio),
    worst: rows.filter((r) => r.ratio > 1).sort((a, b) => b.ratio - a.ratio).slice(0, 5),
    suggestedContingency,
  };
}
