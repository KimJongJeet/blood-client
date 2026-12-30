import assert from "node:assert/strict";
import { test } from "node:test";
import { joined } from "../src/lib/joined.ts";

const names = (letter: string, count: number) => Array.from({ length: count }, (_, i) => `${letter}${i}`).join("\n");
/** A server that writes down what it is asked, and says of every account what it is called. */
function server(says: (line: string, lines: string[]) => unknown = (line) => ({ is: line })) {
  const asked: string[][] = [];
  const door = joined(async (addresses) => {
    const lines = addresses.split("\n");
    asked.push(lines);
    return { slot: 7, tip: 9, accounts: lines.map((line) => says(line, lines)) };
  });
  return { asked, door };
}
const isOf = (body: unknown) => (body as { accounts: { is: string }[] }).accounts.map(({ is }) => is);

test("who asks at the same moment is served with one question, and everybody gets their own accounts in their own order", async () => {
  const { asked, door } = server();
  const [one, two, three] = await Promise.all([door("a\nb", 900), door("c\nb", 900), door("a", 900)]);
  assert.deepEqual(asked, [["a", "b", "c"]]);
  assert.deepEqual([one, two, three].map(isOf), [["a", "b"], ["c", "b"], ["a"]]);
  assert.deepEqual(one, { slot: 7, tip: 9, accounts: [{ is: "a" }, { is: "b" }] });
  // Whoever comes later asks anew: nothing is kept.
  await door("a", 900);
  assert.deepEqual(asked.length, 2);
});

test("a hundred go out at once, and nobody's question is torn apart", async () => {
  const { asked, door } = server();
  const lists = [names("a", 60), names("b", 60), names("c", 40), names("d", 100), names("e", 1)];
  const said = await Promise.all(lists.map((list) => door(list, 900)));
  assert.deepEqual(asked.map(({ length }) => length), [100, 61, 100]);
  assert.deepEqual(said.map(isOf), lists.map((list) => list.split("\n")));
});

test("what has no room in an answer beside the accounts of others is asked for alone", async () => {
  const { asked, door } = server((line, lines) => (line === "long" && lines.length > 1 ? { truncated: true } : { is: line }));
  const [one, two] = await Promise.all([door("a", 900), door("long", 900)]);
  assert.deepEqual([isOf(one), isOf(two)], [["a"], ["long"]]);
  assert.deepEqual(asked, [["a", "long"], ["long"]]);
});

test("without an answer nobody gets one, and the next question goes out as ever", async () => {
  const says: (() => unknown)[] = [() => Promise.reject(new Error("away")), () => null, () => ({ slot: 7, accounts: [{ is: "a" }] }), () => ({ slot: 7, accounts: [{ is: "a" }, { is: "b" }] })];
  const door = joined(async () => says.shift()!());
  for (let i = 0; i < 3; i++) assert.deepEqual(await Promise.all([door("a", 900), door("b", 900)]), [null, null]);
  assert.deepEqual((await Promise.all([door("a", 900), door("b", 900)])).map(isOf), [["a"], ["b"]]);
});

test("the longest patience counts, and who asks alone gets what the server says, word by word", async () => {
  const [times, words]: [number[], string[]] = [[], []];
  const door = joined(async (addresses, timeoutMs) => (times.push(timeoutMs), words.push(addresses), "no list"));
  await Promise.all([door("a", 300), door("b", 1_200)]);
  assert.equal(await door("a\na", 500), "no list");
  assert.deepEqual([times, words], [[1_200, 500], ["a\nb", "a\na"]]);
});
