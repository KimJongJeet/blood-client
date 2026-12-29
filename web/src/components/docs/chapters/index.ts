import type { ReactNode } from "react";
import type { Slug } from "@/lib/docs/chapters";
import { BlockId } from "./BlockId";
import { BloodRpcApi } from "./BloodRpcApi";
import { BloodToSbpf } from "./BloodToSbpf";
import { EntriesAndTransactions } from "./EntriesAndTransactions";
import { ForensicsEngine } from "./ForensicsEngine";
import { Gossip } from "./Gossip";
import { JitoMevShield } from "./JitoMevShield";
import { Joining } from "./Joining";
import { Leader } from "./Leader";
import { Limits } from "./Limits";
import { Merkle } from "./Merkle";
import { Overview } from "./Overview";
import { PoolsAndShares } from "./PoolsAndShares";
import { QuicWritePath } from "./QuicWritePath";
import { Refusals } from "./Refusals";
import { Repair } from "./Repair";
import { Shreds } from "./Shreds";
import { SvmAndState } from "./SvmAndState";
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
  quic: QuicWritePath,
  "svm-state": SvmAndState,
  "rpc-api": BloodRpcApi,
  "jito-mev": JitoMevShield,
  forensics: ForensicsEngine,
  amm: PoolsAndShares,
  "amm-fees": SwapsAndFees,
  "amm-safety": Refusals,
  sbpf: BloodToSbpf,
  limits: Limits,
};
