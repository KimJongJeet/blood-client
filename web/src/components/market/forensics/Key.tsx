import type { Picture } from "@/lib/forensics/judge";

const Sign = ({ children, says }: { children: React.ReactNode; says: string }) => (
  <li className="flex items-center gap-1.5 whitespace-nowrap">
    <svg viewBox="0 0 18 18" className="size-[16px] shrink-0" aria-hidden>{children}</svg>
    {says}
  </li>
);
const LINE = "#c9c9d1";

/** What the signs on the map mean, drawn as they are there. Only those that this map has. */
export function Key({ picture: { groups, links, bubbles } }: { picture: Picture }) {
  const has = (tie: string) => links.some((link) => link.tie === tie);
  const maker = bubbles.some(({ maker }) => maker);
  if (!groups.length && !maker) return null;
  return (
    <ul className="flex shrink-0 flex-wrap items-center gap-x-3.5 gap-y-0.5 px-3 pb-1.5 pt-1 text-[12px] leading-[18px] text-white/65 [@container_(height<200px)]:hidden">
      {groups.length > 0 && <Sign says="most it ever had"><circle cx="9" cy="9" r="7.5" fill="none" stroke={LINE} strokeWidth="1.5" /></Sign>}
      {groups.length > 0 && <Sign says="has now"><circle cx="9" cy="9" r="7.5" fill="none" stroke={LINE} strokeWidth="1" opacity="0.45" /><circle cx="9" cy="9" r="4.5" fill={LINE} /></Sign>}
      {has("tx") && <Sign says="one transaction"><rect x="3.5" y="3.5" width="11" height="11" fill="none" stroke={LINE} strokeWidth="1.75" /><rect x="7" y="7" width="4" height="4" fill={LINE} /></Sign>}
      {has("bundle") && <Sign says="one bundle"><rect x="1.5" y="1.5" width="15" height="15" fill="none" stroke={LINE} strokeWidth="1.75" />{[4, 10].flatMap((x) => [4, 10].map((y) => <rect key={`${x}${y}`} x={x} y={y} width="4" height="4" fill={LINE} />))}</Sign>}
      {has("side") && <Sign says="side by side"><rect x="2.5" y="2.5" width="13" height="13" fill="none" stroke={LINE} strokeWidth="1.75" /><rect x="5" y="5" width="3" height="8" fill={LINE} /><rect x="10" y="5" width="3" height="8" fill={LINE} /></Sign>}
      {has("coins") && <Sign says="coins sent"><path d="M1 9h11" stroke={LINE} strokeWidth="1.75" /><path d="M17 9l-7-4v8z" fill={LINE} /></Sign>}
      {has("spread") && <Sign says="handed on"><path d="M0 9h12" stroke={LINE} strokeWidth="1.75" strokeDasharray="5 2" /><path d="M17 9l-7-4v8z" fill={LINE} /></Sign>}
      {has("size") && <Sign says="one size"><rect x="2.5" y="2.5" width="13" height="13" fill="none" stroke={LINE} strokeWidth="1.75" /><rect x="5" y="5.5" width="8" height="2.5" fill={LINE} /><rect x="5" y="10" width="8" height="2.5" fill={LINE} /></Sign>}
      {has("money") && <Sign says="money collected"><path d="M9 1.5L16.5 9 9 16.5 1.5 9z" fill="none" stroke={LINE} strokeWidth="1.75" /><rect x="7" y="7" width="4" height="4" fill={LINE} /></Sign>}
      {has("funder") && <Sign says="first SOL"><path d="M1 9h11" stroke={LINE} strokeWidth="1.75" strokeDasharray="2.5 2.5" /><path d="M17 9l-7-4v8z" fill={LINE} /></Sign>}
      {maker && <Sign says="creator"><path d="M9 1.5l2.3 5 5.4.6-4 3.7 1.1 5.4L9 13.5l-4.8 2.7 1.1-5.4-4-3.7 5.4-.6z" fill={LINE} /></Sign>}
    </ul>
  );
}
