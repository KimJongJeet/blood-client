/**
 * Where coins of ours are locked: the token accounts that hold them, those of them that the bank has filled with what it bought, and
 * the page where everybody can look at every lock of the coin. All of them are Streamflow's, and nobody can cancel one.
 */
export const LOCKS: { accounts: string[]; bank: string[]; page: string } | null = {
  accounts: [
    "8Powm9KNp8mpiY1mRWXLyu4pNPGL45VcuPLr6kT3gKxA", // until 2027-03-28
    "HHpDNGbFATeWgHpBngENRQrkdekcBnmfFV1y4CfRkUbw", // until 2027-03-29
    "8uKzq9nHjHtuvGxMTRybhtrx9pqs4nXxpFyLhwDhduuK", // until 2027-02-12
    "GkwTTBUxnYA6V9pGwmpd1RzyLQ6RVjLd9jGT16y3CDE5", // until 2027-02-28
  ],
  bank: ["8uKzq9nHjHtuvGxMTRybhtrx9pqs4nXxpFyLhwDhduuK", "GkwTTBUxnYA6V9pGwmpd1RzyLQ6RVjLd9jGT16y3CDE5"],
  page: "https://app.streamflow.finance/token-dashboard/solana/mainnet/SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump",
};
