import { type BloodAccountInfo, bloodGetAccountInfo } from "@/lib/blood-chain";
import {
  type ExplorerAddressData,
  parseStateAddressSignatures,
  asHeld,
  parseStateAddressTokens,
  parseSvmAddress,
  programLabel,
} from "@/lib/explorer-read";
import { KNOWN_FUNDERS } from "@/lib/forensics-read";
import { readPage } from "@/lib/holders-page";
import { FIRST_VIEW } from "@/lib/holders-read";
import { readMarket, readState } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse, shared } from "@/lib/rpc";
import { costsOf, facts } from "@/lib/token-facts";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const MOST_REQUESTS = 120;
const LAMPORTS_PER_SOL = 1_000_000_000;

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const accountOf = ({ lamports, owner, executable, data: [bytes, encoding] }: BloodAccountInfo): ExplorerAddressData["account"] => ({
  lamports,
  owner,
  ownerName: programLabel(owner),
  executable,
  dataLen: Buffer.byteLength(bytes, encoding),
});

/** A coin that Blood SVM does not follow, such as USDC, as its own account tells it. Null if the account is no coin. */
async function coinOf(mint: string, { owner, data: [bytes, encoding] }: BloodAccountInfo): Promise<ExplorerAddressData["mintInfo"]> {
  const token = programLabel(owner)?.includes("Token") ? (await facts([mint]).catch(() => null))?.get(mint) : null;
  if (!token) return null;
  const { name, symbol, price, decimals } = token;
  const supply = Number(Buffer.from(bytes, encoding).readBigUInt64LE(36)) / 10 ** decimals;
  return { mint, name, symbol, maker: null, made: null, slot: null, priceUsd: price, supply, mcapUsd: price && supply ? price * supply : null, holders: null, whole: false, bonded: null, pool: null, safety: null };
}

/** What the page of an address says as long as Blood SVM has not told anything about it. */
const untold = (address: string): ExplorerAddressData => ({
  address,
  kind: programLabel(address) ? "program" : "wallet",
  source: "blood",
  label: KNOWN_FUNDERS.get(address)?.label ?? programLabel(address) ?? null,
  labelKind: KNOWN_FUNDERS.get(address)?.kind ?? null,
  solPrice: null,
  solBalance: null,
  account: null,
  fundingChain: [],
  fundedChildren: [],
  mintInfo: null,
  maker: null,
  stats: {
    coinsTraded: 0,
    holdingsCount: 0,
    buys: 0,
    sells: 0,
    boughtUsd: 0,
    soldUsd: 0,
    holdingsUsd: 0,
    pnlUsd: null,
    earlyCount: 0,
    hiddenSplitCount: 0,
  },
  terminals: [],
  maskEvents: [],
  positions: [],
  trades: [],
  rpcTokens: [],
});

/**
 * Wallet X-Ray address inspection endpoint (wallet, mint, pool, or program). Blood SVM knows the trades, the positions and
 * who has funded whom, Blood State the tokens and signatures. The account itself comes from the one of the two that has it
 * exactly right, the newest first. What nobody could read is left out, so the page can tell it from what is not there.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ address: string }> },
) {
  if (isTooMuch(request, "explorer-address", MOST_REQUESTS)) {
    return refuse("Too much at once. Wait a minute.", 429);
  }

  const { address } = await params;
  if (!ADDRESS.test(address)) {
    return refuse("Invalid Solana address.", 400);
  }

  const [svmText, tokensText, signaturesText, read] = await Promise.all([
    readMarket(`/market/explorer/address/${address}`, 5),
    readState(`/state/tokens/${address}?limit=1000`, 5),
    readState(`/state/signatures/${address}?limit=50`, 5),
    bloodGetAccountInfo(address).catch(() => null),
  ]);

  const svm = parseSvmAddress(address, parseJson(svmText));
  const [listed, positions] = [parseJson(tokensText), svm?.positions ?? []];
  // The most valuable ones first: more than a hundred are not asked about.
  const mints = [...positions].sort((a, b) => (b.worthUsd ?? 0) - (a.worthUsd ?? 0)).map(({ mint }) => mint);
  const held = new Set(parseStateAddressTokens(listed)?.tokens.map(({ mint }) => mint));
  const tokens = parseStateAddressTokens(listed, positions, svm?.solPrice ?? null, await costsOf([...mints.filter((mint) => held.has(mint)), ...held]));
  const signatures = parseStateAddressSignatures(parseJson(signaturesText));
  if (!svm && !tokens && !signatures && !read) {
    return refuse("This address cannot be read right now.", 502);
  }

  const account = read?.value ? accountOf(read.value) : null;
  const byState = tokens !== null || signatures !== null || read?.source === "blood-state";
  const dataSource = !byState ? "blood-svm" : svm ? "mixed" : "blood-state";
  const about = svm ?? untold(address);
  // Our books know the holders of a coin only if they saw it from its first trade on. Of any other its accounts are counted.
  const coin = about.mintInfo ?? (read?.value ? await coinOf(address, read.value) : null);
  const mintInfo = coin && !coin.whole ? { ...coin, holders: await readPage(address, FIRST_VIEW.holders, 0).then((page) => page?.count ?? null, () => null) } : coin;
  const payload: ExplorerAddressData = {
    ...about,
    ...(svm ? asHeld(svm, tokens) : {}),
    mintInfo,
    kind: account?.executable ? "program" : mintInfo ? "mint" : about.kind,
    account,
    solBalance: read ? (account?.lamports ?? 0) / LAMPORTS_PER_SOL : null,
    ...(svm || svmText === null ? {} : { traced: false }),
    ...(tokens ? { nvmeTokens: tokens.tokens, nvmeTokensComplete: tokens.complete } : {}),
    ...(signatures ? { nvmeSignatures: signatures.signatures } : {}),
    dataSource,
    rpcCalls: 0,
  };

  const response = shared(payload, 5);
  response.headers.set("X-Blood-Source", dataSource);
  response.headers.set("X-Blood-Rpc-Calls", "0");
  return response;
}
