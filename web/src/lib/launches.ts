"use client";

import { useEffect } from "react";
import { bringFaces } from "./faces";
import { joinList, type List, type ListPage } from "./list";
import { type Frame, learnList } from "./market";
import { polled } from "./polled";
import { wire } from "./wire";

// The coins of the screener with their market, out of `/api/list`: all of them once, and then what is new, in one question together with
// everything else that the page wants to know again.

const EVERY = 1_500;
/** So long the page waits at most while nobody answers, and so long until it asks for all of the list once more because something was missing. */
const [LONGEST, WHOLE_EVERY] = [10_000, 20_000];

/** The stretch of time that somebody looks at, and the one that the rows were told of last. */
let [wanted, told]: Frame[] = ["1h", "1h"];
/** Whether he sees the new coins come. */
let pictured = false;
let whole = -Infinity;

/** The next answer, and what it makes of the coins that are there. */
export async function nextLaunches(had: List | null): Promise<() => List> {
  const [start, frame] = [performance.now(), wanted];
  const all = !had || (had.lacks && start - whole > WHOLE_EVERY);
  if (all) whole = start;
  const answer = await (had ? wire(all ? "/api/list" : `/api/list?next=${had.next}&time=${frame}${frame === told ? "" : "&rows"}${pictured ? "&faces" : ""}`, 0) : wire("/api/list"));
  if (!answer.ok) throw new Error(`/api/list says ${answer.status}`);
  const page = (await answer.json()) as ListPage;
  const { list, rows } = joinList(had, page, frame, performance.now());
  told = frame;
  learnList({ ...page, at: page.told, rows });
  bringFaces(page.faces ?? {}, pictured && !page.all ? page.coins.map((coin) => coin[3]) : []);
  return () => list;
}

const reader = polled<List | null>(EVERY, null, (_, had) => nextLaunches(had), LONGEST);

/** The coins, for as long as somebody looks at them, and the market of all of them in this stretch of time. Whoever does not show them says that
 *  they need not be new so often. */
export function useLaunches(frame: Frame, every?: number): List | null {
  useEffect(() => {
    pictured = every === undefined;
    if (wanted === frame) return;
    wanted = frame;
    reader.hurry("coins");
  }, [frame, every]);
  return reader.use("coins", every);
}
