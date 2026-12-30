import type { Post } from "./account-read.ts";

// A wallet with fifty old coins asks for the accounts of each of them, all within the same moment. That goes out as one question, and
// everybody gets the part about their own accounts, as if nobody else had asked.

/** So long a question waits for others, and so many addresses go out at once. */
const [WAIT_MS, MOST] = [2, 100];

interface Asker {
  lines: string[];
  timeoutMs: number;
  answer: (body: unknown) => void;
}
type Body = { accounts: unknown[] };

const accountsIn = (body: unknown): unknown[] | null => (body && Array.isArray((body as Body).accounts) ? (body as Body).accounts : null);
const isCut = (account: unknown) => (account as { truncated?: boolean } | null)?.truncated === true;

/** The same door, which is knocked on once for all who come within a moment. */
export function joined(post: Post): Post {
  const alone = ({ lines, timeoutMs, answer }: Asker) => void post(lines.join("\n"), timeoutMs).then(answer, () => answer(null));

  async function together(askers: Asker[], all: string[]) {
    const body = await post(all.join("\n"), Math.max(...askers.map(({ timeoutMs }) => timeoutMs))).catch(() => null);
    const accounts = accountsIn(body);
    const at = new Map(all.map((line, i) => [line, i]));
    for (const asker of askers) {
      const own = accounts && accounts.length >= all.length ? asker.lines.map((line) => accounts[at.get(line)!]) : null;
      // An answer has room for so much, and here it may have gone to somebody else's accounts.
      if (own?.some(isCut)) alone(asker);
      else asker.answer(own ? { ...(body as Body), accounts: own } : null);
    }
  }

  let waiting: Asker[] = [];
  function send() {
    const parts: { askers: Asker[]; lines: Set<string> }[] = [];
    // Nobody's question is torn apart: all of an answer is of the same moment.
    for (const asker of waiting) {
      const part = parts.find(({ lines }) => new Set([...lines, ...asker.lines]).size <= MOST);
      if (!part) parts.push({ askers: [asker], lines: new Set(asker.lines) });
      else {
        part.askers.push(asker);
        for (const line of asker.lines) part.lines.add(line);
      }
    }
    waiting = [];
    for (const { askers, lines } of parts) void (askers.length > 1 ? together(askers, [...lines]) : alone(askers[0]));
  }

  return (addresses, timeoutMs) =>
    new Promise((answer) => {
      if (!waiting.length) setTimeout(send, WAIT_MS);
      waiting.push({ lines: addresses.split("\n"), timeoutMs, answer });
    });
}
