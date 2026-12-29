"use client";

import { Banner } from "@/components/Banner";

/**
 * 24x22 large-pixel Blood RPC infrastructure relay artwork in Blood Client's 14-ink palette.
 * Three bone-framed obsidian node blades feeding a crimson QUIC/WebSocket distribution hub.
 */
export const RPC_HERO_ART = `
........................
..cccccccccccccccccccc..
..c111111111111111111c..
..c1d9111888888111111c..
..c11111111111111aa81c..
..cbbbbbbbbbbbbbbbbbbc..
..c111111111111111111c..
..c1d81119999111dd111c..
..c111111111111188111c..
..cbbbbbbbbbbbbbbbbbbc..
..c111111111111111111c..
..c1da111777777711911c..
..c111111111111111111c..
..bbbbbbbbbbbbbbbbbbbb..
.........689986.........
........68a..a86........
.....cc68a.dd.a86cc.....
....c8889..dd..9888c....
....c886...99...688c....
.....cc...7887...cc.....
..........7777..........
........................`;

/** Hero band for `/rpc` using Blood Client's large-pixel night-sky canvas banner. */
export function RpcHeroArt() {
  return (
    <Banner
      title="Blood RPC"
      lead="JSON-RPC 2.0, direct QUIC writes, live priority fees, Token DAS, and native WebSocket."
      art={RPC_HERO_ART}
    />
  );
}
