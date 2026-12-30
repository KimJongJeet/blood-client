// What is done and what comes next, in the order in which it is built. Every step is a lantern along the road of /roadmap
// and of the front page, and it burns only once the thing itself is online.

export type Step = {
  name: string;
  /** Twelve words at most, for somebody who trades and does not write programs. */
  says: string;
  done?: boolean;
  /** Being built: its lantern has half a flame. */
  building?: boolean;
  /** Where one can see it. */
  href?: string;
  /** A number of ours that shows it: the route that gives it, its name there, and what it counts. */
  shows?: readonly [route: "/api/explorer/overview" | "/api/bank" | "/api/replay", field: string, counts: string];
};

export const STEPS: readonly Step[] = [
  { name: "Every block", says: "Our node reads each block of Solana and checks it.", done: true, href: "/verify", shows: ["/api/explorer/overview", "passedBlocks", "blocks since its last start"] },
  { name: "Swap", says: "Trade coins here, straight from your own wallet.", done: true, href: "/" },
  { name: "Fast lane", says: "Your swap goes straight to whoever makes the next block.", done: true, href: "/docs/quic" },
  { name: "Screener", says: "New coins, prices and charts, read out of the blocks.", done: true, href: "/screener", shows: ["/api/explorer/overview", "svmTrades", "trades read"] },
  { name: "Blood bank", says: "Every fee of $BLOOD buys $BLOOD back, all by itself.", done: true, href: "/bank", shows: ["/api/bank", "bought", "$BLOOD bought back"] },
  { name: "Explorer", says: "Look up any wallet or coin, and every new transaction.", done: true, href: "/explorer" },
  { name: "Shield", says: "Through Jito, past the bots that trade around your swap.", done: true, href: "/docs/jito-mev" },
  { name: "Every account", says: "All balances of Solana lie on our own server.", done: true, href: "/docs/svm-state", shows: ["/api/explorer/overview", "accounts", "accounts"] },
  { name: "Own RPC", says: "71 methods for wallets and bots, answered by our own server.", done: true, href: "/rpc" },
  { name: "Proofs", says: "Ask our node for a proof, and your browser checks it.", done: true, href: "/verify-rpc" },
  { name: "Every transaction", says: "Being built: we run each one, votes too, and need nobody's result.", building: true, href: "/replay", shows: ["/api/replay", "ran", "run so far"] },
  { name: "Voting", says: "Later our node votes on every block, as Solana's validators do." },
  { name: "Closer to you", says: "More servers, one of them near you, so everything loads faster." },
  { name: "Limit orders", says: "Will buy or sell by itself once your price is there." },
  { name: "Copy trading", says: "Will follow a wallet and trade whenever it trades." },
  { name: "Launchpad", says: "Here you will start a coin of your own, paired with $BLOOD or any coin you like.", building: true, href: "/launchpad" },
];

/** Where we are: the first lantern that does not burn yet. */
export const HERE = STEPS.findIndex((step) => !step.done);
