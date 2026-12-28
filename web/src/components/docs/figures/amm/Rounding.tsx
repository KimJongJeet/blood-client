import { Figure } from "../../Figure";

/** What is rounded, where the exact value lies between two whole numbers, and which way it goes. */
const ROWS: [what: string, exact: number, up: boolean, why: string][] = [
  ["The fee of a swap", 0.3, true, "The trader pays the rest of the unit."],
  ["What a swap pays out", 0.62, false, "The broken unit stays in the vault."],
  ["The shares for a deposit", 0.78, false, "Nobody gets more shares than they paid for."],
  ["What those shares cost", 0.24, true, "And they pay for all of them."],
  ["What shares are paid out as", 0.55, false, "The others keep the broken unit."],
  ["The quarter for the house", 0.75, false, "Here the shares come first as well."],
];

export function Rounding() {
  return (
    <Figure
      label="Six numbers the program rounds. Two go up, four go down, and each time the pool is better off."
      caption="A unit is a billionth of a SOL or a millionth of a USDC. Small, but an attacker can swap ten thousand times: here each of those swaps costs, none pays."
    >
      <ul className="grid gap-x-10 gap-y-7 sm:grid-cols-2">
        {ROWS.map(([what, exact, up, why]) => {
          const [from, to] = [28 + exact * 244, up ? 272 : 28];
          const [middle, tip] = [(from + to) / 2, to + (up ? -4 : 4)];
          const angle = (Math.atan2(24, tip - middle) * 180) / Math.PI;
          return (
            <li key={what}>
              <p className="text-[18px] font-semibold leading-snug">{what}</p>
              <svg aria-hidden viewBox="0 0 300 52" className="mt-1.5 block w-full max-w-[340px]">
                <path d="M4 34H296" stroke="rgba(255,255,255,0.25)" strokeWidth={2} />
                {[28, 272].map((x) => <path key={x} d={`M${x} 22V46`} stroke={x === to ? "#ff5a55" : "rgba(255,255,255,0.45)"} strokeWidth={x === to ? 4 : 2} strokeLinecap="round" />)}
                <path d={`M${from} 34Q${middle} -8 ${tip} 21`} fill="none" stroke="#d3202b" strokeWidth={3} strokeLinecap="round" />
                <path d="M-11 -6L0 0L-11 6" transform={`translate(${tip} 21) rotate(${angle.toFixed(1)})`} fill="none" stroke="#d3202b" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" />
                <circle cx={from} cy={34} r={6.5} fill="#ffc9a8" />
              </svg>
              <p className="mt-1 text-[16.5px] leading-[1.5] text-white/70">
                {up ? "Up." : "Down."} {why}
              </p>
            </li>
          );
        })}
      </ul>
    </Figure>
  );
}
