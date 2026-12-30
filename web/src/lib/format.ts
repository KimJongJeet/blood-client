export const count = (n: number) => n.toLocaleString("en-US");

export const short = (name: string, ends = 6) => `${name.slice(0, ends)}…${name.slice(-ends)}`;

/** A stranger's text without the characters that bend the line they stand in. */
export const plain = (text: string, most: number) => text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, most);

/** Bytes in the largest unit that keeps the number above one. */
export function size(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  const step = Math.min(Math.floor(Math.log10(Math.max(bytes, 1)) / 3), units.length - 1);
  return `${(bytes / 1000 ** step).toFixed(step > 1 ? 1 : 0)} ${units[step]}`;
}

/** A short time as a number and its unit: whole milliseconds under a second, seconds from there on. */
export const took = (ms: number): [value: number, unit: string] => (ms < 999.5 ? [Math.round(ms), " ms"] : [Math.round(ms / 100) / 10, " s"]);

/** A length of time in its two largest units. */
export function span(seconds: number): string {
  const s = Math.max(Math.floor(seconds), 0);
  const [d, h, m] = [Math.floor(s / 86400), Math.floor(s / 3600) % 24, Math.floor(s / 60) % 60];
  if (d) return `${d} d ${h} h`;
  if (h) return `${h} h ${m} min`;
  return m ? `${m} min` : `${s} s`;
}
