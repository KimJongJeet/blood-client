import type { ReactNode } from "react";
import type { Slug } from "@/lib/docs/chapters";
import { BlockId } from "./BlockId";
import { BloodToSbpf } from "./BloodToSbpf";
import { EntriesAndTransactions } from "./EntriesAndTransactions";
import { Gossip } from "./Gossip";
import { Joining } from "./Joining";
import { Leader } from "./Leader";
import { Limits } from "./Limits";
import { Merkle } from "./Merkle";
import { Overview } from "./Overview";
import { PoolsAndShares } from "./PoolsAndShares";
import { Refusals } from "./Refusals";
import { Repair } from "./Repair";
import { Shreds } from "./Shreds";
import { SwapsAndFees } from "./SwapsAndFees";

/** What every chapter draws. A chapter in the list without a component here does not compile. */
export const DRAWN: Record<Slug, () => ReactNode> = {
  "": Overview,
  joining: Joining,
  gossip: Gossip,
  repair: Repair,
  shreds: Shreds,
  proof: Merkle,
  "block-id": BlockId,
  entries: EntriesAndTransactions,
  leader: Leader,
  limits: Limits,
  amm: PoolsAndShares,
  "amm-fees": SwapsAndFees,
  "amm-safety": Refusals,
  sbpf: BloodToSbpf,
};
