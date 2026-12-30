import type { Stage } from "../../lib/carry.ts";
import { inWords } from "../../lib/journey.ts";

// What a one-click buy tells about itself: in the notice below on the right, and on the button of its row.

export type RowStatus = "idle" | "quoting" | "signing" | "sending" | "unknown" | "done" | "error";

export interface QuickBuyNotice {
  id: number;
  mint: string;
  symbol: string;
  status: Exclude<RowStatus, "idle">;
  text: string;
  meta?: string;
  signature?: string;
  action?: "fund";
}

/** What is bought, in the words of the notice. */
export interface Deal {
  /** The coin, and about how much of it there is for so much SOL. */
  symbol: string;
  out: string;
  sol: string;
  /** The venues it goes through, and what they take. */
  way: string;
  fees: string;
  /** The tip of a private bundle in SOL, if it is one. */
  tip: string | null;
  /** Signed here, without a window of a wallet. */
  instant: boolean;
}

const NEEDS_FUNDING = /enough|insufficient|lamports|balance|funds/i;

/** The notice at this stage. To be in a block is no end: until somebody knows how it went there, it is still on its way. */
export function noticeOf(stage: Stage, { symbol, out, sol, way, fees, tip, instant }: Deal): Omit<QuickBuyNotice, "id" | "mint" | "symbol"> {
  if (stage.at === "signing") {
    return { status: "signing", text: instant ? `Instant signing ${sol} SOL -> ~${out} ${symbol}…` : `Approve ${sol} SOL -> ~${out} ${symbol}` };
  }
  if (stage.at === "failed") {
    return { status: "error", text: stage.why, action: instant && NEEDS_FUNDING.test(stage.why) ? "fund" : undefined };
  }
  const { signature, leaders, helped, slot, ms } = stage.journey;
  const to = `${leaders} leader${leaders === 1 ? "" : "s"}`;
  if (stage.at === "unknown") return { status: "unknown", text: inWords(stage.journey, "unknown"), signature };
  if (stage.at === "sending") {
    return {
      status: "sending",
      text: slot !== undefined ? `In block ${slot.toLocaleString("en-US")}, waiting for the result…` : tip ? `Sending private Jito bundle (${way})…` : leaders > 0 ? `Sent to ${to} via QUIC…` : `Sending to leader (${way})…`,
      signature,
      meta: tip ? `${fees} · ${tip} SOL tip` : leaders > 0 ? `${fees} · ${way}` : undefined,
    };
  }
  const secs = ms && ms > 0 ? (ms / 1000).toFixed(1) : null;
  const landed = secs ? `landed in ${secs}s` : "landed";
  const how = tip ? `${landed} via Jito MEV Shield` : leaders > 0 ? `${landed} via ${to}` : secs ? landed : `${sol} SOL${helped ? " · RPC assist" : ""}`;
  return {
    status: "done",
    text: `Bought ~${out} ${symbol}${secs ? ` in ${secs}s` : ""}${tip ? " · Jito" : leaders > 0 ? ` · ${leaders}L QUIC` : ""}`,
    signature,
    meta: `${fees} · ${how}`,
  };
}
