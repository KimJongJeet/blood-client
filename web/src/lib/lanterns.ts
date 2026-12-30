// What is done and what comes next, in the order in which it is built. Every step is a lantern along the road of /roadmap
// and of the front page, and it burns only once the thing itself is online.

export type Step = {
  name: string;
  /** Twelve words at most, for somebody who trades and does not write programs. */
  says: string;
  done?: boolean;
  /** Where one can see it. */
  href?: string;
};

export const STEPS: readonly Step[] = [
  { name: "Every block", says: "Our node reads each block of Solana and checks it.", done: true, href: "/verify" },
  { name: "Swap", says: "Trade coins here, straight from your own wallet.", done: true, href: "/" },
  { name: "Fast lane", says: "Your swap goes straight to whoever makes the next block.", done: true, href: "/docs/quic" },
  { name: "Screener", says: "New coins, prices and charts, read out of the blocks.", done: true, href: "/screener" },
  { name: "Explorer", says: "Look up any wallet, coin or transaction.", done: true, href: "/explorer" },
  { name: "Shield", says: "Takes your swap past the bots that trade around it.", done: true, href: "/docs/jito-mev" },
  { name: "Every account", says: "All balances of Solana lie on our own drives.", done: true, href: "/docs/svm-state" },
  { name: "Own RPC", says: "Wallets and bots can ask our server instead of a company.", done: true, href: "/rpc" },
  { name: "Every transaction", says: "Being built: we run each one ourselves and trust nobody's result.", href: "/replay" },
  { name: "Voting", says: "Later our node votes on every block, as Solana's validators do." },
  { name: "Closer to you", says: "More servers, one of them near you, so everything loads faster." },
  { name: "Limit orders", says: "Will buy or sell by itself once your price is there." },
  { name: "Copy trading", says: "Will follow a wallet and trade whenever it trades." },
];

/** Where we are: the first lantern that does not burn yet. */
export const HERE = STEPS.findIndex((step) => !step.done);
