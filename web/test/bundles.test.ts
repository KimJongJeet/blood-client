import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Picture } from "../src/lib/forensics/judge.ts";
import type { Page } from "../src/lib/holders-read.ts";
import { type Page as Said, site } from "./site.ts";

// SOCKS on December 31: its creator and two more wallets bought 92 % of it in one bundle with a tip for Jito. These are the real answers of our
// engine, `after` it looked for such bundles in every coin and `before`, and those of our state server.

const { mint, state, of, before, after } = JSON.parse(readFileSync(new URL("./fixtures/bundle.json", import.meta.url), "utf8"));
const nothing: Said = () => new Response("", { status: 404 });
const own: Record<string, Said> = {
  [`/state/holders/${mint}`]: () => state,
  "/state/accounts": (body) => ({ slot: 5, exactSlot: 5, accounts: body.split("\n").filter(Boolean).map(() => ({ account: null, known: true, sure: true, slot: 5, stale: false })) }),
  [`/market/of/${mint}`]: () => of,
};
const older: Record<string, Said> = { [`/market/forensics/${mint}`]: () => before.forensics, [`/market/holders/${mint}`]: () => before.holders, [`/market/traders/${mint}`]: () => before.traders, [`/market/trades/${mint}/100`]: () => before.trades, [`/market/trades/${mint}/*`]: () => ({ ...before.trades, trades: [] }) };
const doors = [`/market/bundles/${mint}`, `/market/wallets/${mint}/*`, `/market/marks/${mint}`, `/market/line/${mint}`];
const newer: Record<string, Said> = Object.fromEntries(doors.map((door, i) => [door, () => [after.bundles, after.wallets, after.marks, after.line][i]]));
const closed: Record<string, Said> = Object.fromEntries(doors.map((door) => [door, nothing]));

async function look(pages: Record<string, Said>) {
  const { get } = site({ ...own, ...pages });
  const [map, list, early, risk] = [await get("forensics/[mint]", { mint }), await get("holders/[mint]", { mint }), await get("holders/[mint]", { mint }, "?who=early"), await get("safety/[mint]", { mint })];
  assert.deepEqual([map, list, early, risk].map(({ status }) => status), [200, 200, 200, 200]);
  return { map: map.body as unknown as Picture, list: list.body as unknown as Page, early: early.body as unknown as Page, risk: risk.body as { score: number | null; risks: { name: string }[] } };
}

test("who bought a coin in one bundle is said by the map, the list, the first buyers and the risk alike", async () => {
  const { map, list, early, risk } = await look({ ...older, ...newer });
  assert.deepEqual([map.watched, map.searched, map.groups.length], [true, true, 1]);
  const [group] = map.groups;
  assert.deepEqual([group.proven, group.launch, group.wallets.length, group.took.toFixed(1), group.held.toFixed(1)], [true, true, 3, "92.1", "55.2"]);
  assert.deepEqual([map.verdict?.wallets, map.links.map(({ tie }) => tie)], [3, ["bundle", "bundle", "bundle"]]);

  const [first, second] = list.rows;
  assert.deepEqual([first, second].map(({ marks, tied }) => [marks.includes("bundled"), marks.includes("sniper"), tied?.kind, tied?.name]), Array(2).fill([true, true, "bundle", group.name]));
  assert.deepEqual([list.marks.bundled?.wallets, list.marks.bundled?.share.toFixed(1)], [2, group.held.toFixed(1)]);
  assert.deepEqual(early.rows.filter(({ marks }) => marks.includes("bundled")).length, 3);
  assert.ok(risk.risks[0].name.startsWith("Bundle still holds 55%"), risk.risks[0].name);
});

test("an engine that has not looked for bundles leaves them open, and nobody says that there are none", async () => {
  for (const pages of [{ ...older, ...closed }, { ...older, ...newer, [`/market/bundles/${mint}`]: nothing }]) {
    const { map, list, risk } = await look(pages);
    assert.deepEqual([map.searched, map.groups.length, map.verdict], [false, 0, null]);
    assert.deepEqual([list.marks.bundled, list.marks.linked], [undefined, undefined]);
    assert.equal(list.rows[0].address, "9pjPuvKf3M7RJyPidnDNe3r78s6gLGmNjfV4dwqd25bQ");
    assert.equal(risk.risks.some(({ name }) => /undl/.test(name)), false);
  }
});
