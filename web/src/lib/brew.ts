// One run of the studio. A program goes through the check, becomes a Solana program and runs in our VM: three questions to
// our server, each with the answer of the one before. Nothing of an older program is ever used.

export type Step = 0 | 1 | 2;
type Action = "check" | "compile" | "run";
type Answer = Record<string, unknown>;
export type Ask = (action: Action, body: Record<string, string>) => Promise<{ status: number; data: Answer }>;

export type Built = { bytes: number; ir: string; asm: string; so: string };
/** `line` is where in the program it is wrong, if the compiler said it. */
export type Refusal = { step: Step; line: number | null; says: string; raw: string };
export type Brew = { built?: Built; units?: number; logs: string[]; refusal?: Refusal; trouble?: string };
export type Inputs = { state: string; data: string };

const BUSY = "Others are building. Try again.";
const AWAY = "It cannot build right now.";
/** What stops a step before the compiler has judged the program. */
const STOPPED: Record<string, string> = { sandbox_timeout: "That took too long.", output_limit_exceeded: "That is too much to build here.", sandbox_io: AWAY, compiler_exec_failed: AWAY };

const text = (value: unknown) => (typeof value === "string" ? value : "");
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/** What the compiler says most, in words that everybody knows. */
const PLAIN: [RegExp, string][] = [
  [/^linear value (`[^`]+`) must be consumed/, "$1 is never handed back."],
  [/struct literal is sealed to its own package and namespace/, "Only its own namespace can make this."],
  [/^this call needs (`[^`]+`), which the enclosing definition does not hold/, "This needs $1, which nobody gave it."],
  [/^the arguments here always break a `requires`/, "These values always break its `requires` rule."],
];

/** The compiler's message plainly: without the place it is about, and without its advice when it gets long. */
export function plainly(message: string): string {
  for (const [said, plain] of PLAIN) if (said.test(message)) return plain.replace("$1", () => said.exec(message)?.[1] ?? "");
  const whole = message.replace(/ \([\w.:]+\)(?= at )/, "").replace(/ at [\w./]+:\d+:\d+( \(expr \d+\))?$/, "").trim();
  const first = whole.split(/; | \u2014 /)[0];
  const short = first.length > 90 ? first.split(": ")[0] : first;
  return short.charAt(0).toUpperCase() + short.slice(1).replace(/\.$/, "") + ".";
}

/** Where a word that is not allowed stands, for refusals that name it and not its line. */
export function lineOf(source: string, message: string): number | null {
  const word = /`([^`]+)`/.exec(message)?.[1];
  const at = word ? source.split("\n").findIndex((line) => line.includes(word)) : -1;
  return at < 0 ? null : at + 1;
}

/** What the program itself wrote. Numbers come in hexadecimal and five at a time; they get the names that they have in the
 * program when it writes at one place only, and those that stand there as mere numbers are left out. */
export function written(source: string, logs: string[]): [name: string, value: string][] {
  const calls = [...source.matchAll(/\.log_64\(([^()]*)\)/g)];
  const names = calls.length === 1 ? calls[0][1].split(",").map((name) => name.trim()) : [];
  return logs.filter((line) => line.startsWith("Program log: ")).flatMap((line): [string, string][] => {
    const said = line.slice(13);
    if (!/^0x[0-9a-f]+(, 0x[0-9a-f]+){4}$/i.test(said)) return [["", said]];
    const numbers = said.split(", ").map((n) => BigInt(n).toLocaleString("en-US"));
    if (names.length !== 5) return [["", numbers.join("  ")]];
    return numbers.flatMap((n, i): [string, string][] => (/^\w*[a-z]\w*$/i.test(names[i]) && !/^\d/.test(names[i]) ? [[names[i].replaceAll("_", " "), n]] : []));
  });
}

/** Why there is no answer to work with, or null when there is one. */
function trouble(status: number, data: Answer): string | null {
  if (status === 429) return BUSY;
  if (status >= 500) return AWAY;
  return STOPPED[text(data.code)] ?? null;
}

function refused(step: Step, source: string, data: Answer): Refusal {
  const [first] = (Array.isArray(data.diagnostics) ? data.diagnostics : []) as Answer[];
  const message = text(first?.message) || text(data.error) || "The compiler gave up on it.";
  return { step, line: number(first?.line) ?? lineOf(source, message), says: plainly(message), raw: text(first?.raw) || message };
}

/** Takes a program through all three steps. `tell` hears when a step begins and how it ended. */
export async function brew(source: string, { state, data }: Inputs, ask: Ask, tell: (step: Step, turn: "works" | "done" | "refused" | "idle") => void): Promise<Brew> {
  const brewed: Brew = { logs: [] };
  const go = async (step: Step, action: Action, body: Record<string, string>): Promise<Answer | null> => {
    tell(step, "works");
    const answer = await ask(action, body);
    brewed.trouble = trouble(answer.status, answer.data) ?? undefined;
    if (brewed.trouble) return tell(step, "idle"), null;
    return answer.data;
  };

  const checked = await go(0, "check", { source });
  if (!checked) return brewed;
  if (checked.ok !== true) return tell(0, "refused"), { ...brewed, refusal: refused(0, source, checked) };
  tell(0, "done");

  const compiled = await go(1, "compile", { source });
  if (!compiled) return brewed;
  if (compiled.ok !== true || !text(compiled.so_base64)) return tell(1, "refused"), { ...brewed, refusal: refused(1, source, compiled) };
  tell(1, "done");
  const asm = text(compiled.annotated_disassembly) || text(compiled.disassembly);
  brewed.built = { bytes: number(compiled.elf_size_bytes) ?? 0, ir: text(compiled.llvm_ir), asm: asm.trim(), so: text(compiled.so_base64) };

  const ran = await go(2, "run", { source, so_base64: brewed.built.so, state_before_hex: state, ix_data_hex: data });
  if (!ran) return brewed;
  brewed.units = number(ran.compute_units);
  brewed.logs = Array.isArray(ran.logs) ? ran.logs.map(text) : [];
  if (ran.ok !== true) {
    const code = number(ran.return_code);
    return tell(2, "refused"), { ...brewed, refusal: { step: 2, line: null, says: code === undefined ? "It did not run." : `It ran and gave back ${code}.`, raw: text(ran.outcome) || text(ran.error) } };
  }
  tell(2, "done");
  return brewed;
}
