"use client";

import { polled } from "./polled";
import { wire } from "./wire";

// What a place in Solana's blocks costs right now, for everybody on the page who shows it.

const reader = polled<object | null>(10_000, null, async (_, had) => {
  const answer = await wire("/api/fees", had ? 4_000 : undefined);
  if (!answer.ok) throw new Error(`/api/fees says ${answer.status}`);
  const told = await answer.json();
  return (now) => (typeof told === "object" && told !== null && "tiers" in told ? told : now);
}, 20_000);

/** What `/api/fees` has said last. Null until it has. */
export const useFees = (): object | null => reader.use("fees");
