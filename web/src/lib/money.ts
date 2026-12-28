// Dollars, coins and percent the way traders read them.

const UNITS = ["", "K", "M", "B", "T"];

/** Three digits and a unit: 1.58K, 23.4M. Rounds first, so that 999.95 is 1.00K and 999,950 is 1.00M. */
function digits(n: number): string {
  const round = Number(n.toPrecision(3));
  let step = 0;
  while (step < UNITS.length - 1 && round >= 1000 ** (step + 1)) step++;
  const m = round / 1000 ** step;
  return `${m.toFixed(m >= 100 ? 0 : m >= 10 ? 1 : 2)}${UNITS[step]}`;
}

/** `$1.58K`, `$23.4M`, `<$0.01`. */
export function dollars(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "-";
  if (n === 0) return "$0";
  const [sign, size] = [n < 0 ? "-" : "", Math.abs(n)];
  return size < 0.01 ? `${sign}<$0.01` : `${sign}$${digits(size)}`;
}

/** Coins, or any other count that may be large: `1.58K`. Whole numbers stay whole below a thousand. */
export function amount(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "-";
  const [sign, size] = [n < 0 ? "-" : "", Math.abs(n)];
  if (Number.isInteger(size) && size < 1000) return `${size ? sign : ""}${size}`;
  if (size < 0.0001) return `${sign}<0.0001`;
  // `Number` takes off the zeros at the end: 0.0050 is 0.005.
  return `${sign}${size < 0.01 ? Number(size.toPrecision(2)) : digits(size)}`;
}

const SMALL = "₀₁₂₃₄₅₆₇₈₉";

/** A price with four digits that count. From four zeros on they are written as a number: `$0.0₅1584`. */
export function price(n: number | null | undefined, sign = "$"): string {
  if (n == null || !Number.isFinite(n)) return "-";
  if (n === 0) return `${sign}0`;
  const front = `${n < 0 ? "-" : ""}${sign}`;
  const round = Number(Math.abs(n).toPrecision(4));
  if (round >= 1e7) return `${front}${digits(round)}`;
  if (round >= 1000) return `${front}${Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  if (round >= 1) return `${front}${Math.abs(n).toFixed(round >= 10 ? 2 : 3)}`;
  const [figures, power] = round.toExponential(3).split("e");
  const zeros = -Number(power) - 1;
  const rest = figures.replace(".", "").replace(/0+$/, "");
  return zeros < 4 ? `${front}0.${"0".repeat(zeros)}${rest}` : `${front}0.0${[...String(zeros)].map((d) => SMALL[+d]).join("")}${rest}`;
}

/** `+12.3%`, `-4.05%`, `+1.20K%`. */
export function percent(n: number | null | undefined, sign = true): string {
  if (n == null || !Number.isFinite(n)) return "-";
  const size = digits(Math.abs(n));
  // What is too small to be seen went neither up nor down.
  const moved = Number.parseFloat(size) > 0;
  return `${!moved ? "" : n < 0 ? "-" : sign ? "+" : ""}${size}%`;
}

/** A length of time in its largest unit: `41s`, `3m`, `5h`, `12d`, `7mo`, `2y`. */
export function age(seconds: number): string {
  if (!Number.isFinite(seconds)) return "-";
  const s = Math.max(Math.floor(seconds), 0);
  const days = Math.floor(s / 86400);
  if (days >= 365) return `${Math.floor(days / 365)}y`;
  if (days >= 60) return `${Math.floor(days / 30.44)}mo`;
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${days}d`;
}
