import { INK } from "@/lib/pixels";

/** A picture drawn by hand, a character for every pixel: the number of its ink in hexadecimal, or a point for none. */
export function Pixels({ art, className }: { art: string; className?: string }) {
  const rows = art.trim().split("\n").map((row) => row.trim());
  const paths = new Map<string, string>();
  rows.forEach((row, y) => {
    for (const { 0: run, index } of row.matchAll(/([0-9a-d])\1*/g)) paths.set(run[0], `${paths.get(run[0]) ?? ""}M${index} ${y}h${run.length}v1h-${run.length}z`);
  });
  return (
    <svg viewBox={`0 0 ${Math.max(...rows.map((row) => row.length))} ${rows.length}`} className={className} shapeRendering="crispEdges" aria-hidden>
      {[...paths].map(([ink, path]) => <path key={ink} d={path} fill={INK[parseInt(ink, 16)]} />)}
    </svg>
  );
}
