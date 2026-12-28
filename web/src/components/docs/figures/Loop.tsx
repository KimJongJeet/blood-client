import styles from "../docs.module.css";

const R = 112;
const CIRCLE = `M150 ${150 - R}a${R} ${R} 0 1 1 -0.01 0`;

/** The steps of something that goes round and round. */
export function Loop({ label, middle, under, steps }: { label: string; middle: string; under: string; steps: readonly (readonly [name: string, text: string])[] }) {
  return (
    <figure aria-label={label} className="card grid items-center gap-x-10 gap-y-6 p-4 sm:p-6 md:grid-cols-[280px_minmax(0,1fr)]">
      <svg aria-hidden viewBox="0 0 300 300" className="mx-auto w-full max-w-[280px]">
        <circle cx={150} cy={150} r={R} fill="none" stroke="#5c0f17" strokeWidth={12} />
        <circle r={8} fill="#ff3f47" className={styles.drop} style={{ offsetPath: `path("${CIRCLE}")`, "--time": "5s" } as React.CSSProperties} />
        <text x={150} y={158} textAnchor="middle" fill="#ffffff" className="font-display text-[44px]">{middle}</text>
        <text x={150} y={184} textAnchor="middle" fill="rgb(255 255 255 / 0.65)" className="text-[17px]">{under}</text>
        {steps.map(([name], i) => {
          const angle = (i / steps.length) * 2 * Math.PI - Math.PI / 2;
          const [x, y] = [150 + Math.cos(angle) * R, 150 + Math.sin(angle) * R];
          return (
            <g key={name}>
              <circle cx={x.toFixed(2)} cy={y.toFixed(2)} r={21} fill="#d3202b" stroke="#0b0b0c" strokeWidth={5} />
              <text x={x.toFixed(2)} y={(y + 7).toFixed(2)} textAnchor="middle" fill="#ffffff" className="font-display text-[20px]">{i + 1}</text>
            </g>
          );
        })}
      </svg>
      <ol className="grid gap-3.5">
        {steps.map(([name, text], i) => (
          <li key={name} className="grid grid-cols-[32px_minmax(0,1fr)] items-baseline gap-x-1">
            <span className="figures text-[20px] text-accent">{i + 1}</span>
            <p className="text-[17px] leading-[1.5] text-white/70"><b className="font-semibold text-white">{name}</b> {text}</p>
          </li>
        ))}
      </ol>
    </figure>
  );
}
