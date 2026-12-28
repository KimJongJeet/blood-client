import "server-only";

/** The coin's address. The site shows the coin as soon as it is launched there. */
export const COIN = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
/** The wallet that launches the coin, collects its creator fees and buys it back. */
export const HEART = "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE";
/** Where coins of the bank are locked: the token accounts that hold them, and the page where everybody can look at the lock. */
export const LOCKS: { accounts: string[]; page: string } | null = {
  accounts: ["8uKzq9nHjHtuvGxMTRybhtrx9pqs4nXxpFyLhwDhduuK"],
  page: "https://app.streamflow.finance/contract/solana/mainnet/G6rKYvykoaq2DvAPSABpZxeoWmUeB7PD5NfcV6ZGwLUz",
};
