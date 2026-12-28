"use client";

import { useMemo, useState } from "react";
import { type Tone, TONES } from "@/lib/docs/tone";
import { useWidth } from "@/lib/docs/use-width";

export type Field = {
  name: string;
  /** Offset of its first byte. */
  at: number;
  size: number;
  tone: Tone;
  note: React.ReactNode;
  /** What these bytes say in the example, where that is worth reading. */
  value?: string;
};

type Props = {
  label: string;
  size: number;
  /** In order, without holes. */
  fields: readonly Field[];
  /** The example's bytes in hex. "--" stands for a byte that is not shown. */
  bytes?: string;
  /** Bytes in a row, on wide screens and on phones. */
  columns?: readonly [wide: number, phone: number];
  caption?: React.ReactNode;
};

const GAP = 3;

/** One bar of a field: round where the field begins and where it ends. */
function bar(x: number, y: number, w: number, h: number, begins: boolean, ends: boolean) {
  const r = Math.min(6, w / 2, h / 2);
  const [a, b] = [begins ? r : 0, ends ? r : 0];
  return `M${x + a} ${y}H${x + w - b}q${b} 0 ${b} ${b}V${y + h - b}q0 ${b} ${-b} ${b}H${x + a}q${-a} 0 ${-a} ${-a}V${y + a}q0 ${-a} ${a} ${-a}z`;
}

/** A run of bytes drawn to scale: every byte takes the same room, every field has its colour. Pointing at a field, in
 *  the map or in the list, brings it out. Digits are printed where a byte has room for them; elsewhere it is a cell, the
 *  larger the higher its value. */
export function ByteMap({ label, size, fields, bytes, columns = size > 256 ? [64, 32] : [32, 16], caption }: Props) {
  const [box, width] = useWidth<HTMLDivElement>();
  const [over, setOver] = useState<number | null>(null);
  const [kept, setKept] = useState<number | null>(null);
  const on = over ?? kept;

  const heights = columns.map((count) => {
    const rows = Math.ceil(size / count);
    return rows * (size > 256 ? (count > 32 ? 24 : 17) : 38) - GAP;
  });
  const [broad, narrow] = columns;
  const drawing = useMemo(() => (width ? draw(fields, size, bytes, width, width >= 560 ? broad : narrow) : null), [fields, size, bytes, width, broad, narrow]);

  return (
    <figure aria-label={label} className="card overflow-hidden">
      <div className="p-4 sm:p-6">
        <div ref={box} onPointerLeave={() => setOver(null)} className="h-(--phone) md:h-(--wide)" style={{ "--wide": `${heights[0]}px`, "--phone": `${heights[1]}px` } as React.CSSProperties}>
          {drawing && (
            <svg aria-hidden width={width} height={drawing.height} viewBox={`0 0 ${width} ${drawing.height}`} className="block">
              {drawing.fields.map((piece, i) => (
                <g
                  key={fields[i].at}
                  onPointerEnter={() => setOver(i)}
                  onClick={() => setKept(kept === i ? null : i)}
                  className="cursor-pointer transition-opacity duration-200"
                  opacity={on === null || on === i ? 1 : 0.22}
                >
                  <path d={piece.shape} fill={TONES[fields[i].tone].fill} />
                  <path d={piece.cells} fill={TONES[fields[i].tone].ink} opacity={0.36} />
                  {piece.name && (
                    <>
                      <rect {...piece.name.plate} rx={4} fill={TONES[fields[i].tone].fill} />
                      <text x={piece.name.x} y={piece.name.y} fill={TONES[fields[i].tone].ink} className="text-[15px] font-semibold">{fields[i].name}</text>
                    </>
                  )}
                  {piece.digits.map(([x, y, text], k) => (
                    <text key={k} x={x} y={y} textAnchor="middle" fill={TONES[fields[i].tone].ink} opacity={text === "00" ? 0.55 : 1} className="font-mono text-[15px]">{text}</text>
                  ))}
                </g>
              ))}
            </svg>
          )}
        </div>
      </div>
      <div className="border-t border-white/10">
        <div aria-hidden className="grid grid-cols-[172px_64px_52px_minmax(0,1fr)] gap-x-4 border-b border-white/[0.07] bg-white/[0.03] px-6 py-3 text-[15px] text-white/60 max-md:hidden">
          <span>Field</span>
          <span className="text-right">Offset</span>
          <span className="text-right">Bytes</span>
          <span className="pl-3">What it says</span>
        </div>
        <ul onPointerLeave={() => setOver(null)}>
          {fields.map((field, i) => (
            <li key={field.at} className="border-b border-white/[0.07] last:border-0">
              <button
                type="button"
                aria-pressed={kept === i}
                onPointerEnter={(event) => event.pointerType === "mouse" && setOver(i)}
                onFocus={(event) => event.currentTarget.matches(":focus-visible") && setOver(i)}
                onBlur={() => setOver(null)}
                onClick={() => setKept(kept === i ? null : i)}
                className={`grid w-full gap-x-4 gap-y-1 px-4 py-3 text-left outline-offset-[-3px] transition-colors sm:px-6 md:grid-cols-[172px_64px_52px_minmax(0,1fr)] md:items-baseline ${on === i ? "bg-white/[0.07]" : ""}`}
              >
                <span className="flex items-baseline gap-2.5 text-[17px] font-semibold leading-snug">
                  <span className="size-3 shrink-0 translate-y-px rounded-[4px]" style={{ background: TONES[field.tone].fill }} />
                  {field.name}
                </span>
                <span className="text-right font-mono text-[16px] text-white/70 max-md:hidden">{field.at}</span>
                <span className="text-right font-mono text-[16px] text-white/70 max-md:hidden">{field.size}</span>
                <span className="text-[16px] text-white/60 md:hidden">
                  At {field.at}, {field.size} {field.size === 1 ? "byte" : "bytes"}
                </span>
                <span className="text-[17px] leading-[1.5] text-white/75 md:pl-3">
                  {field.note}
                  {field.value && <span className="mt-0.5 block font-mono text-[15px] text-[#ffc9a8] [overflow-wrap:anywhere]">{field.value}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
      {caption && <figcaption className="border-t border-white/10 px-4 py-4 text-[16px] leading-relaxed text-white/65 sm:px-6">{caption}</figcaption>}
    </figure>
  );
}

function draw(fields: readonly Field[], size: number, bytes: string | undefined, width: number, columns: number) {
  const cell = width / columns;
  const rows = Math.ceil(size / columns);
  const pitch = size > 256 ? (columns > 32 ? 24 : 17) : 38;
  const tall = pitch - GAP;
  const digits = cell >= 19 && tall > 24;
  return {
    height: rows * pitch - GAP,
    fields: fields.map((field) => {
      const end = field.at + field.size;
      let shape = "";
      let widest = { x: 0, y: 0, w: 0 };
      for (let from = field.at; from < end; ) {
        const row = Math.floor(from / columns);
        const to = Math.min(end, (row + 1) * columns);
        const [begins, ends] = [from === field.at, to === end];
        const x = (from - row * columns) * cell + (begins ? 1 : 0);
        const w = (to - from) * cell - (begins ? 1 : 0) - (ends ? 1 : 0);
        shape += bar(x, row * pitch, w, tall, begins, ends);
        if (w > widest.w + 1) widest = { x, y: row * pitch, w };
        from = to;
      }
      let cells = "";
      const text: [number, number, string][] = [];
      if (bytes) {
        for (let i = field.at; i < end; i++) {
          const byte = bytes.slice(i * 2, i * 2 + 2);
          const [cx, cy] = [((i % columns) + 0.5) * cell, Math.floor(i / columns) * pitch + tall / 2];
          if (digits) text.push([cx, cy + 5, byte]);
          else if (byte !== "00" && byte !== "--") {
            const r = 0.8 + (Number.parseInt(byte, 16) / 255) * (Math.min(cell, tall) / 2 - 1.8);
            cells += `M${(cx - r).toFixed(1)} ${cy.toFixed(1)}a${r.toFixed(1)} ${r.toFixed(1)} 0 1 0 ${(2 * r).toFixed(1)} 0a${r.toFixed(1)} ${r.toFixed(1)} 0 1 0 ${(-2 * r).toFixed(1)} 0`;
          }
        }
      }
      const long = field.name.length * 7.9;
      const named = !digits && tall >= 18 && long + 20 <= widest.w;
      const name = named ? { x: widest.x + 9, y: widest.y + tall / 2 + 5, plate: { x: widest.x + 3, y: widest.y + 1, width: long + 14, height: tall - 2 } } : null;
      return { shape, cells, digits: text, name };
    }),
  };
}
