import { useEffect, useRef, useState } from "react";

export interface Series { name: string; color: string; values: (number | null)[] }
interface Props { title: string; note: string; times: number[]; series: Series[]; format: (v: number) => string; max?: number }

const H = 200, L = 64, R = 12, T = 10, B = 24;
const clock = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Rounds up to 1, 2, 4 or 5 times a power of ten, so the axis gets clean ticks. */
function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 4, 5, 10].find((m) => m * p >= v)! * p;
}

export function LineChart({ title, note, times, series, format, max }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setW(e!.contentRect.width));
    ro.observe(box.current!);
    return () => ro.disconnect();
  }, []);

  const top = max ?? niceMax(Math.max(0, ...series.flatMap((s) => s.values.map((v) => v ?? 0))));
  const x = (i: number) => L + (i / Math.max(1, times.length - 1)) * (w - L - R);
  const y = (v: number) => T + (1 - v / top) * (H - T - B);
  const empty = series.every((s) => s.values.every((v) => v === null));
  const at = hover !== null && hover < times.length ? hover : null;
  const labelEvery = Math.max(1, Math.ceil(times.length / Math.max(2, Math.floor(w / 110))));

  const paths = (values: (number | null)[]) => {
    // Minutes without traffic are gaps, not zeros. A lone minute between gaps becomes a dot.
    let d = "";
    const dots: number[] = [];
    values.forEach((v, i) => {
      if (v === null) return;
      const joined = values[i - 1] != null;
      d += `${joined ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      if (!joined && values[i + 1] == null) dots.push(i);
    });
    return { d, dots };
  };

  return (
    <section className="card">
      <h2>{title}</h2>
      <p className="note">{note}</p>
      <ul className="legend">{series.map((s) => <li key={s.name}><i style={{ background: s.color }} />{s.name}</li>)}</ul>
      <div ref={box} className="plot" onPointerLeave={() => setHover(null)}
        onPointerMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const i = Math.round(((e.clientX - r.left - L) / (w - L - R)) * (times.length - 1));
          setHover(Math.min(times.length - 1, Math.max(0, i)));
        }}>
        <svg width={w} height={H} role="img" aria-label={title}>
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <g key={f}>
              <line x1={L} x2={w - R} y1={y(f * top)} y2={y(f * top)} className="grid" />
              <text x={L - 8} y={y(f * top) + 4} textAnchor="end">{format(f * top)}</text>
            </g>
          ))}
          {times.map((t, i) => i % labelEvery === 0 && x(i) < w - 30 && <text key={t} x={x(i)} y={H - 4} textAnchor={i === 0 ? "start" : "middle"}>{clock(t)}</text>)}
          {at !== null && <line x1={x(at)} x2={x(at)} y1={T} y2={H - B} className="cross" />}
          {series.map((s) => {
            const { d, dots } = paths(s.values);
            const v = at === null ? null : s.values[at];
            return (
              <g key={s.name}>
                <path d={d} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                {dots.map((i) => <circle key={i} cx={x(i)} cy={y(s.values[i]!)} r={4} fill={s.color} className="ring" />)}
                {v != null && <circle cx={x(at!)} cy={y(v)} r={5} fill={s.color} className="ring" />}
              </g>
            );
          })}
        </svg>
        {empty && <p className="empty">No traffic in this window</p>}
        {at !== null && !empty && (
          <div className="tip" style={x(at) > w / 2 ? { right: w - x(at) + 12 } : { left: x(at) + 12 }}>
            <b>{clock(times[at]!)}</b>
            {series.map((s) => <div key={s.name}><i style={{ background: s.color }} /><span>{s.name}</span><strong>{s.values[at] == null ? "none" : format(s.values[at]!)}</strong></div>)}
          </div>
        )}
      </div>
    </section>
  );
}
