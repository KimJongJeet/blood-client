// The single instructions of a run: how our node writes them down, and with which of them each call began.

/** One instruction as our VM ran it. `regs` are r0 to r10 after it, `left` the units that were left then. */
export type Step = { n: number; pc: number; code: string; regs: string[]; left: number; program: string; memory: { way: "read" | "write"; at: string; size: number; value: string } | null };
/** The first instruction of a call, counted over the whole run, and how many it had with those of the calls it made. `before`
 *  are the units that were left when it began. */
export type Start = { n: number; many: number; before: number; program: string };

type Raw = Record<string, unknown>;
const record = (value: unknown): Raw => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Raw) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const whole = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

/** A register holds 64 bits and a number of JavaScript only 53: they are read as text, or their last digits would be made up. */
export const parseRun = (text: string): unknown =>
  JSON.parse(text.replace(/"regs":\[([\d,\s]*)\]/g, (_, regs: string) => `"regs":[${regs.replace(/\d+/g, '"$&"')}]`).replace(/"(addr|value)":(\d+)/g, '"$1":"$2"'));

const hexed = (value: unknown) => (typeof value === "string" && /^\d+$/.test(value) ? `0x${BigInt(value).toString(16)}` : null);

/** The instructions in an answer of `parseRun`. */
export function stepsOf(run: unknown): Step[] {
  return list(record(run).steps).flatMap((raw) => {
    const { step, pc, disasm, regs, cu_left, program, mem_op } = record(raw);
    const [n, at, left, values] = [whole(step), whole(pc), whole(cu_left), list(regs).map(hexed)];
    if (n === null || at === null || left === null || typeof disasm !== "string" || typeof program !== "string" || values.includes(null)) return [];
    const { addr, op, size, value } = record(mem_op);
    const [place, held] = [hexed(addr), hexed(value)];
    return [{ n, pc: at, code: disasm, regs: values as string[], left, program, memory: place && held && (op === "read" || op === "write") ? { way: op, at: place, size: whole(size) ?? 0, value: held } : null }];
  });
}

/** Where each call of a run began. An instruction takes one unit, so what the run had used until then, without what the
 *  functions of Solana took, is their number. A program of Solana itself has none: null. */
export function startsOf(tree: unknown, functions: unknown): (Start | null)[] {
  const calls: { program: unknown; before: number | null }[] = [];
  const walk = (nodes: unknown[]) => {
    for (const { program, cu_before, children } of nodes.map(record)) {
      calls.push({ program, before: whole(cu_before) });
      walk(list(children));
    }
  };
  walk(list(tree));
  const began: { program: unknown; aside: number; many: number }[] = [];
  const open: { depth: number; call: (typeof began)[number] }[] = [];
  let aside = 0;
  for (const { kind, insns, cu_self, depth, program } of list(functions).map(record)) {
    const [own, units, deep] = [whole(insns) ?? 0, whole(cu_self) ?? 0, whole(depth) ?? 0];
    while (open.length && open[open.length - 1].depth >= deep) open.pop();
    if (kind === "entrypoint" || kind === "native") {
      const call = { program, aside, many: 0 };
      began.push(call);
      open.push({ depth: deep, call });
    }
    for (const { call } of open) call.many += own;
    aside += units - own;
  }
  // Both tell of the same calls in the same order. If they do not, neither is believed.
  const agree = calls.length === began.length && calls.every(({ program, before }, i) => program === began[i].program && before !== null);
  return calls.map(({ program, before }, i) => {
    if (!agree || !began[i].many) return null;
    const n = calls[0].before! - before! - began[i].aside;
    return n >= 0 ? { n, many: began[i].many, before: before!, program: program as string } : null;
  });
}

/** Whether these are the first instructions of that call and not of some other place. */
export const startsWith = (steps: readonly Step[], { n, before, program }: Start) => steps.length > 0 && steps[0].n === n && steps[0].left === before - 1 && steps[0].program === program;

/** A run that one can look into: how many instructions it had, where each call began, and those that are read already.
 *  `kept` is whether the node still had the accounts as they were. */
export type Run = { kept: boolean; units: number; total: number; starts: (Start | null)[]; steps: Step[] };

export function runOf(answer: unknown): Run | null {
  const { stateMode, units_consumed, total_steps, cpi_tree, flamegraph } = record(answer);
  const [units, total] = [whole(units_consumed), whole(total_steps)];
  return units === null || total === null ? null : { kept: stateMode === "pre_state", units, total, starts: startsOf(cpi_tree, flamegraph), steps: stepsOf(answer) };
}

/** The call that an instruction belongs to: the last one that had begun and was not over. */
export const callAt = (starts: readonly (Start | null)[], n: number) => starts.findLastIndex((start) => start !== null && start.n <= n && n < start.n + start.many);
