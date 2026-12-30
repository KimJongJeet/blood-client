import "server-only";

/** The coin's address. The site shows the coin as soon as it is launched there. */
export const COIN = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
/** The wallet that launches the coin, collects its creator fees and buys it back. */
export const HEART = "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE";
/** Every pool of our AMM that the full snapshot of slot 487,751,120 has. Nobody can close one, so only newer ones have to be looked for. */
export const OLD_POOLS = ["ETUo18KxnYkKD9anNfgvF7fP2SjydhmHYGu2yQVsf4Yg"];
/** Where coins of the bank are locked: the token accounts that hold them, and the page where everybody can look at every lock of the coin. */
export const LOCKS: { accounts: string[]; page: string } | null = {
  accounts: ["8uKzq9nHjHtuvGxMTRybhtrx9pqs4nXxpFyLhwDhduuK", "GkwTTBUxnYA6V9pGwmpd1RzyLQ6RVjLd9jGT16y3CDE5"],
  page: "https://app.streamflow.finance/token-dashboard/solana/mainnet/SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump",
};
