import type { Keypair, VersionedTransaction } from "@solana/web3.js";
import { close, open } from "../src/lib/pad/message.ts";

// A browser with a wallet in it that a test makes up. The wallet is there twice, as real ones are: put into the page, and announced
// to it. Only the announced one says which versions of a transaction it signs.

export interface Phantom {
  user: Keypair;
  /** The versions that the wallet says it signs. */
  versions: (number | "legacy")[];
  /** What the wallet does with a transaction instead of only signing it. */
  signs?: (transaction: VersionedTransaction) => VersionedTransaction;
}

/** Does something in that browser. `asked` has a number for each question to the wallet: of how many transactions it was. */
export async function withPhantom<T>({ user, versions, signs = (one) => (one.sign([user]), one) }: Phantom, work: (asked: number[]) => Promise<T>): Promise<T> {
  const asked: number[] = [];
  const account = { address: user.publicKey.toBase58(), chains: ["solana:mainnet"] };
  const signer = {
    name: "Phantom",
    chains: ["solana:mainnet"],
    accounts: [account],
    features: {
      "standard:connect": { connect: async () => ({ accounts: [account] }) },
      "solana:signTransaction": {
        supportedTransactionVersions: versions,
        signTransaction: async (...inputs: { transaction: Uint8Array }[]) => (asked.push(inputs.length), inputs.map(({ transaction }) => ({ signedTransaction: close(signs(open(transaction))) }))),
      },
    },
  };
  const provider = {
    publicKey: user.publicKey,
    connect: async () => ({ publicKey: user.publicKey }),
    disconnect: async () => undefined,
    signTransaction: async (one: VersionedTransaction) => (asked.push(1), signs(one)),
    signAllTransactions: async (all: VersionedTransaction[]) => (asked.push(all.length), all.map(signs)),
  };
  const page = {
    location: { hostname: "bloodclient.app", href: "https://bloodclient.app/launchpad", origin: "https://bloodclient.app" },
    phantom: { solana: provider },
    addEventListener: () => undefined,
    dispatchEvent: (event: CustomEvent) => (event.type === "wallet-standard:app-ready" && event.detail.register(signer), true),
  };
  const before = { window: Object.getOwnPropertyDescriptor(globalThis, "window"), WebSocket: globalThis.WebSocket };
  Object.defineProperty(globalThis, "window", { value: page, configurable: true });
  Reflect.deleteProperty(globalThis, "WebSocket");
  try {
    return await work(asked);
  } finally {
    if (before.window) Object.defineProperty(globalThis, "window", before.window);
    else Reflect.deleteProperty(globalThis, "window");
    globalThis.WebSocket = before.WebSocket;
  }
}
