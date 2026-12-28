import styles from "./docs.module.css";

export type Point = readonly [x: number, y: number];

export type FlowBox = {
  at: Point;
  size: Point;
  title: string;
  /** Lines under the title. Anything that fits into SVG text. */
  lines?: readonly React.ReactNode[];
  /** `frame` holds other boxes, `heart` is the one everything turns around, `end` is a small round one. */
  look?: "plain" | "heart" | "frame" | "end";
};

export type FlowVein = {
  /** Corners it runs through. They are rounded off. */
  through: readonly Point[];
  /** Drops under way, and the seconds one of them takes. */
  drops?: number;
  time?: number;
  dashed?: boolean;
  /** An arrowhead at its end. On unless it carries drops. */
  arrow?: boolean;
  label?: string;
  /** Where the label stands, and how it is aligned. */
  labelAt?: Point;
  anchor?: "start" | "middle" | "end";
};

export type Layout = { size: Point; boxes: readonly FlowBox[]; veins: readonly FlowVein[] };

const LOOK = {
  plain: { fill: "#141416", stroke: "rgb(255 255 255 / 0.18)", round: 14, line: "rgb(255 255 255 / 0.68)" },
  heart: { fill: "#9c1520", stroke: "#ff5a55", round: 14, line: "rgb(255 255 255 / 0.86)" },
  frame: { fill: "rgb(211 32 43 / 0.07)", stroke: "rgb(211 32 43 / 0.65)", round: 20, line: "rgb(255 255 255 / 0.68)" },
  end: { fill: "#f5f5f5", stroke: "#f5f5f5", round: 99, line: "#0b0b0c" },
};

/** A path through `points` with round corners. */
export function round(points: readonly Point[], radius = 16): string {
  let path = `M${points[0][0]} ${points[0][1]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [[px, py], [x, y], [nx, ny]] = [points[i - 1], points[i], points[i + 1]];
    const [inward, outward] = [Math.hypot(x - px, y - py), Math.hypot(nx - x, ny - y)];
    const r = Math.min(radius, inward / 2, outward / 2);
    path += `L${x - ((x - px) / inward) * r} ${y - ((y - py) / inward) * r}Q${x} ${y} ${x + ((nx - x) / outward) * r} ${y + ((ny - y) / outward) * r}`;
  }
  const [x, y] = points[points.length - 1];
  return `${path}L${x} ${y}`;
}

function Head({ points }: { points: readonly Point[] }) {
  const [[px, py], [x, y]] = points.slice(-2) as [Point, Point];
  const angle = (Math.atan2(y - py, x - px) * 180) / Math.PI;
  return <path d="M-9 -6L0 0L-9 6" transform={`translate(${x} ${y}) rotate(${angle})`} fill="none" stroke="#d3202b" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />;
}

function Picture({ layout: { size, boxes, veins }, className }: { layout: Layout; className: string }) {
  const frames = boxes.filter((box) => box.look === "frame");
  return (
    <svg aria-hidden viewBox={`0 0 ${size[0]} ${size[1]}`} className={`block w-full ${className}`}>
      {frames.map((box) => <Box key={box.title} box={box} />)}
      {veins.map((vein, i) => {
        const path = round(vein.through);
        const drops = vein.drops ?? 0;
        const time = vein.time ?? 2.6;
        return (
          <g key={i}>
            <path d={path} fill="none" stroke={drops ? "#5c0f17" : "#d3202b"} strokeWidth={drops ? 7 : 2.5} strokeLinecap="round" strokeDasharray={vein.dashed ? "2 9" : undefined} />
            {(vein.arrow ?? !drops) && <Head points={vein.through} />}
            {Array.from({ length: drops }, (_, k) => (
              <circle key={k} r={5} fill="#ff3f47" className={styles.drop} style={{ offsetPath: `path("${path}")`, "--time": `${time}s`, "--wait": `${(-time * k) / drops}s` } as React.CSSProperties} />
            ))}
            {vein.label && vein.labelAt && (
              <text x={vein.labelAt[0]} y={vein.labelAt[1]} textAnchor={vein.anchor ?? "middle"} fill="#ffb9b4" className="text-[15px]">{vein.label}</text>
            )}
          </g>
        );
      })}
      {boxes.filter((box) => box.look !== "frame").map((box) => <Box key={box.title} box={box} />)}
    </svg>
  );
}

function Box({ box: { at: [x, y], size: [w, h], title, lines = [], look = "plain" } }: { box: FlowBox }) {
  const { fill, stroke, round: corner, line } = LOOK[look];
  const frame = look === "frame";
  const top = frame ? y + 32 : y + h / 2 + 7 - lines.length * 11;
  const middle = x + w / 2;
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} rx={Math.min(corner, h / 2)} fill={fill} stroke={stroke} strokeWidth={1.5} />
      <text x={middle} y={top} textAnchor="middle" fill={look === "end" ? "#0b0b0c" : "#ffffff"} className="font-display text-[20px]">{title}</text>
      {lines.map((text, i) => (
        <text key={i} x={middle} y={top + 23 + i * 21} textAnchor="middle" fill={line} className="text-[15.5px]">{text}</text>
      ))}
    </g>
  );
}

/** Boxes and the veins between them, drawn twice: `wide` for screens from 768 pixels on, `tall` for phones. Drops show
 *  what keeps flowing. */
export function Flow({ label, wide, tall, caption }: { label: string; wide: Layout; tall: Layout; caption?: React.ReactNode }) {
  return (
    <figure aria-label={label} className="card overflow-hidden">
      <div className="p-4 sm:p-6">
        <Picture layout={wide} className="max-md:hidden" />
        <Picture layout={tall} className="mx-auto max-w-[440px] md:hidden" />
      </div>
      {caption && <figcaption className="border-t border-white/10 px-4 py-4 text-[16px] leading-relaxed text-white/65 sm:px-6">{caption}</figcaption>}
    </figure>
  );
}
