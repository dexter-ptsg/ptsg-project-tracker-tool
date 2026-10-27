import { ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { diffDays, fmtShort, parseISO } from './dates';

export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(([e]) => setW(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/** Clean tick values covering [min, max]. */
function niceTicks(min: number, max: number, count = 4): number[] {
  if (max === min) max = min + 1;
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const lo = Math.floor(min / step) * step;
  const ticks: number[] = [];
  for (let v = lo; v < max + step * 0.999; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return ticks;
}

export interface Series {
  id: string;
  label: string;
  /** CSS colour (usually a var()). */
  color: string;
  points: { x: string; y: number }[];
  /** Secondary series (e.g. a projection) — lighter stroke, no wash. */
  muted?: boolean;
  area?: boolean;
}
export interface Marker {
  x: string;
  label: string;
}

const M = { top: 14, right: 18, bottom: 28, left: 48 };

function Legend({ series }: { series: Series[] }) {
  if (series.length < 2) return null;
  return (
    <div className="chart-legend">
      {series.map((s) => (
        <span key={s.id}>
          <i style={{ background: s.color, opacity: s.muted ? 0.5 : 1 }} />
          {s.label}
        </span>
      ))}
    </div>
  );
}

function DataTable({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <details className="chart-table">
      <summary>View data</summary>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {head.map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                {r.map((c, j) => (
                  <td key={j}>{c}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** Time series on a date x-axis with crosshair tooltip. One y-axis only. */
export function LineChart(props: {
  series: Series[];
  markers?: Marker[];
  height?: number;
  format(v: number): string;
  zeroLabel?: string;
  empty?: ReactNode;
}) {
  const { series, markers = [], height = 220, format } = props;
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<string | null>(null);
  const all = series.flatMap((s) => s.points);
  if (all.length < 2) return <div className="chart-empty">{props.empty ?? 'Not enough data yet.'}</div>;

  const dates = [...new Set([...all.map((p) => p.x), ...markers.map((m) => m.x)])].sort();
  const x0 = dates[0];
  const span = Math.max(1, diffDays(x0, dates[dates.length - 1]));
  const ys = all.map((p) => p.y);
  const ticks = niceTicks(Math.min(0, ...ys), Math.max(0, ...ys));
  const yMin = ticks[0];
  const yMax = ticks[ticks.length - 1];
  const iw = Math.max(10, width - M.left - M.right);
  const ih = height - M.top - M.bottom;
  const tx = (d: string) => M.left + (diffDays(x0, d) / span) * iw;
  const ty = (v: number) => M.top + ih - ((v - yMin) / (yMax - yMin)) * ih;

  // ~5 date ticks, snapped to day boundaries.
  const xTicks = Array.from({ length: 5 }, (_, i) => {
    const d = parseISO(x0);
    d.setDate(d.getDate() + Math.round((span * i) / 4));
    return d;
  }).map((d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);

  const pointDates = [...new Set(all.map((p) => p.x))].sort();
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left;
    let best = pointDates[0];
    let bestD = Infinity;
    for (const d of pointDates) {
      const dist = Math.abs(tx(d) - px);
      if (dist < bestD) {
        bestD = dist;
        best = d;
      }
    }
    setHover(best);
  };
  const valueAt = (s: Series, d: string) => s.points.find((p) => p.x === d)?.y;
  const hoverX = hover ? tx(hover) : 0;

  return (
    <div className="chart" ref={ref}>
      <Legend series={series} />
      {width > 0 && (
        <div className="chart-plot" style={{ height }}>
          <svg width={width} height={height} onPointerMove={onMove} onPointerLeave={() => setHover(null)} role="img" aria-label={series.map((s) => s.label).join(', ')}>
            {ticks.map((t) => (
              <g key={t}>
                <line x1={M.left} x2={M.left + iw} y1={ty(t)} y2={ty(t)} className={t === 0 ? 'axis-zero' : 'grid'} />
                <text x={M.left - 8} y={ty(t)} dy="0.32em" textAnchor="end" className="tick">
                  {format(t)}
                </text>
              </g>
            ))}
            {props.zeroLabel && yMin < 0 && (
              <text x={M.left + iw} y={ty(0) - 6} textAnchor="end" className="tick">
                {props.zeroLabel}
              </text>
            )}
            {xTicks.map((d, i) => (
              <text key={d + i} x={tx(d)} y={height - 8} textAnchor={i === 0 ? 'start' : i === 4 ? 'end' : 'middle'} className="tick">
                {fmtShort(d)}
              </text>
            ))}
            {markers.map((m) => (
              <g key={m.label + m.x}>
                <line x1={tx(m.x)} x2={tx(m.x)} y1={M.top} y2={M.top + ih} className="marker-line" />
                <text x={tx(m.x) + 4} y={M.top + 10} className="tick strong">
                  {m.label}
                </text>
              </g>
            ))}
            {series.map((s) => {
              if (!s.points.length) return null;
              const d = s.points.map((p, i) => `${i ? 'L' : 'M'}${tx(p.x).toFixed(1)},${ty(p.y).toFixed(1)}`).join('');
              const last = s.points[s.points.length - 1];
              return (
                <g key={s.id}>
                  {s.area && (
                    <path d={`${d}L${tx(last.x)},${ty(Math.max(0, yMin))}L${tx(s.points[0].x)},${ty(Math.max(0, yMin))}Z`} fill={s.color} opacity={0.1} />
                  )}
                  <path d={d} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" opacity={s.muted ? 0.5 : 1} />
                  <circle cx={tx(last.x)} cy={ty(last.y)} r={4} fill={s.color} className="end-dot" opacity={s.muted ? 0.6 : 1} />
                </g>
              );
            })}
            {hover && (
              <g>
                <line x1={hoverX} x2={hoverX} y1={M.top} y2={M.top + ih} className="crosshair" />
                {series.map((s) => {
                  const v = valueAt(s, hover);
                  return v == null ? null : <circle key={s.id} cx={hoverX} cy={ty(v)} r={4.5} fill={s.color} className="end-dot" />;
                })}
              </g>
            )}
          </svg>
          {hover && (
            <div className="chart-tip" style={{ left: Math.min(Math.max(hoverX, 80), width - 80), top: 4 }}>
              <div className="tip-date">{fmtShort(hover)}</div>
              {series.map((s) => {
                const v = valueAt(s, hover);
                return v == null ? null : (
                  <div key={s.id} className="tip-row">
                    <i style={{ background: s.color, opacity: s.muted ? 0.5 : 1 }} />
                    <strong>{format(v)}</strong>
                    <span>{s.label}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      <DataTable
        head={['Date', ...series.map((s) => s.label)]}
        rows={pointDates.map((d) => [fmtShort(d), ...series.map((s) => {
          const v = valueAt(s, d);
          return v == null ? '' : format(v);
        })])}
      />
    </div>
  );
}

/** Single-series columns with per-bar tooltip; only the latest bar is labelled directly. */
export function ColumnChart(props: { bars: { key: string; label: string; value: number; detail?: string }[]; height?: number; format(v: number): string; color?: string }) {
  const { bars, height = 200, format, color = 'var(--series-1)' } = props;
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const ticks = niceTicks(0, Math.max(1, ...bars.map((b) => b.value)));
  const yMax = ticks[ticks.length - 1];
  const iw = Math.max(10, width - M.left - M.right);
  const ih = height - M.top - M.bottom;
  const band = iw / Math.max(1, bars.length);
  const bw = Math.min(24, band * 0.6);
  const ty = (v: number) => M.top + ih - (v / yMax) * ih;
  const base = ty(0);

  const colPath = (x: number, v: number) => {
    const y = ty(v);
    const h = base - y;
    if (h <= 0.5) return '';
    const r = Math.min(4, h, bw / 2);
    return `M${x},${base}V${y + r}Q${x},${y} ${x + r},${y}H${x + bw - r}Q${x + bw},${y} ${x + bw},${y + r}V${base}Z`;
  };

  return (
    <div className="chart" ref={ref}>
      {width > 0 && (
        <div className="chart-plot" style={{ height }}>
          <svg width={width} height={height} role="img" aria-label="Column chart" onPointerLeave={() => setHover(null)}>
            {ticks.map((t) => (
              <g key={t}>
                <line x1={M.left} x2={M.left + iw} y1={ty(t)} y2={ty(t)} className={t === 0 ? 'axis-zero' : 'grid'} />
                <text x={M.left - 8} y={ty(t)} dy="0.32em" textAnchor="end" className="tick">
                  {format(t)}
                </text>
              </g>
            ))}
            {bars.map((b, i) => {
              const x = M.left + band * i + (band - bw) / 2;
              const isLast = i === bars.length - 1;
              return (
                <g key={b.key} onPointerEnter={() => setHover(i)} tabIndex={0} onFocus={() => setHover(i)} onBlur={() => setHover(null)}>
                  <rect x={M.left + band * i} y={M.top} width={band} height={ih + M.bottom} fill="transparent" />
                  <path d={colPath(x, b.value)} fill={color} opacity={hover == null || hover === i ? 1 : 0.55} />
                  {isLast && b.value > 0 && (
                    <text x={x + bw / 2} y={ty(b.value) - 6} textAnchor="middle" className="tick strong">
                      {format(b.value)}
                    </text>
                  )}
                  {/* ~56px per label; thin out from the right so the latest period is always labelled. */}
                  {(bars.length - 1 - i) % Math.max(1, Math.ceil(56 / band)) === 0 && (
                    <text x={x + bw / 2} y={height - 8} textAnchor="middle" className="tick">
                      {b.label}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
          {hover != null && (
            <div className="chart-tip" style={{ left: Math.min(Math.max(M.left + band * hover + band / 2, 80), width - 80), top: 4 }}>
              <div className="tip-date">{bars[hover].label}</div>
              <div className="tip-row">
                <i style={{ background: color }} />
                <strong>{format(bars[hover].value)}</strong>
                <span>{bars[hover].detail}</span>
              </div>
            </div>
          )}
        </div>
      )}
      <DataTable head={['Period', 'Value', '']} rows={bars.map((b) => [b.label, format(b.value), b.detail ?? ''])} />
    </div>
  );
}
