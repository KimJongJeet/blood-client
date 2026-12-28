import { DROP, PICTURES } from "@/lib/art";
import { INK } from "@/lib/pixels";
import { Pixels } from "../Pixels";

/** Cells on their way through a vein. React puts this in the head once. */
const FLOW = "@keyframes bank-flow{to{stroke-dashoffset:-24}}.bank-flow{animation:bank-flow 1s steps(6) infinite}";

/** How the money goes round, as a picture: a trade, its fee, the heart, and what it buys. */
export function Round() {
  return (
    <div className="grid lg:grid-cols-4">
      <style href="bank-flow" precedence="default">{FLOW}</style>
      {/* From the middle of the first stop to the middle of the last. */}
      <svg className="col-span-4 col-start-1 row-start-1 ml-[12.5%] mt-[50px] h-4 w-3/4 max-lg:hidden" fill="none" aria-hidden>
        <Vein y={8} />
      </svg>
      <Stop art={PICTURES.swap} name="Somebody trades" className="lg:col-start-1">On pump.fun, in or out.</Stop>
      <Down />
      <Stop art={DROP} slim name="A fee drops" className="lg:col-start-2">It waits there for the heart.</Stop>
      <Down />
      <Stop art={PICTURES.pulse} name="The heart collects" beats className="lg:col-start-3">It looks every ten seconds.</Stop>
      <Down />
      <Stop art={PICTURES.bank} name="All of it buys the coin" className="lg:col-start-4">The coins stay in the bank.</Stop>
    </div>
  );
}

function Stop({ art, name, slim = false, beats = false, className = "", children }: { art: string; name: string; slim?: boolean; beats?: boolean; className?: string; children: React.ReactNode }) {
  return (
    <div className={`relative flex items-center gap-5 lg:row-start-1 lg:flex-col lg:text-center ${className}`}>
      <span className="grid h-[92px] w-[100px] shrink-0 place-items-center bg-panel lg:h-[116px] lg:w-[116px]" aria-hidden>
        <Pixels art={art} className={`${slim ? "h-[68px] w-[52px] lg:h-[85px] lg:w-[65px]" : "h-[66px] w-[72px] lg:h-[88px] lg:w-24"} ${beats ? "animate-throb" : ""}`} />
      </span>
      <div>
        <h3 className="font-display text-[22px] leading-tight">{name}</h3>
        <p className="mt-1 text-balance text-[17px] leading-snug text-white/70">{children}</p>
      </div>
    </div>
  );
}

/** On a phone the stops stand under each other. */
function Down() {
  return (
    <svg viewBox="0 0 100 36" className="h-9 w-[100px] lg:hidden" fill="none" aria-hidden>
      <Vein path="M50 0V36" />
    </svg>
  );
}

const COATS = [
  { stroke: INK[6], strokeWidth: 16 },
  { stroke: INK[4], strokeWidth: 8 },
  { stroke: INK[9], strokeWidth: 8, strokeDasharray: "8 16", className: "bank-flow" },
] as const;

/** A vein along `path`, or straight across at height `y`. */
function Vein({ path, y }: { path?: string; y?: number }) {
  return COATS.map((coat) => (path ? <path key={coat.stroke} d={path} {...coat} /> : <line key={coat.stroke} x1="0" x2="100%" y1={y} y2={y} {...coat} />));
}
