import { Chapter, partsOf } from "../Chapter";
import { Code } from "../Code";
import { Table } from "../Table";
import { A, C, P } from "../Text";

const Part = partsOf("rpc-api");

// `test/docs-claims.test.ts` compares the names below with the methods that `state/app/rpc_router.blood` answers.
const OF_SOLANA: readonly (readonly [about: string, names: string])[] = [
  ["Accounts", "getAccountInfo getMultipleAccounts getBalance getProgramAccounts getMinimumBalanceForRentExemption"],
  ["Tokens", "getTokenAccountsByOwner getTokenAccountsByDelegate getTokenAccountBalance getTokenSupply getTokenLargestAccounts"],
  ["Transactions", "sendTransaction simulateTransaction getTransaction getSignatureStatuses getSignaturesForAddress getFeeForMessage getRecentPrioritizationFees"],
  ["Blocks", "getSlot getBlockHeight getLatestBlockhash isBlockhashValid getBlock getBlockTime getBlocks getBlocksWithLimit getBlockProduction getBlockCommitment getFirstAvailableBlock minimumLedgerSlot getHighestSnapshotSlot getMaxRetransmitSlot getMaxShredInsertSlot"],
  ["Validators", "getSlotLeader getSlotLeaders getLeaderSchedule getVoteAccounts getClusterNodes getStakeActivation getStakeMinimumDelegation"],
  ["Chain", "getHealth getVersion getIdentity getGenesisHash getEpochInfo getEpochSchedule getTransactionCount getRecentPerformanceSamples getSupply getInflationGovernor getInflationRate"],
];

/** A method that Solana does not have, what goes into it, and what comes back. */
const OTHERS: readonly (readonly [name: string, params: string, says: string])[] = [
  ["getProgramAccountsV2", "program, { limit, paginationKey, changedSinceSlot, filters }", "The accounts of a program, page by page, 10,000 at most."],
  ["getPriorityFeeEstimate", "{ accountKeys, priorityLevel }", "The levels below."],
  ["blood_getPriorityFees", "address", "The same, with the price in SOL."],
  ["getAsset", "{ id }", "Name, supply, authorities and price of a token."],
  ["getAssetsByOwner", "{ ownerAddress, page, limit }", "The tokens of a wallet, 1,000 on a page."],
  ["sendBundle", "transactions", "Hands one to five to Jito."],
  ["simulateBundle", "{ encodedTransactions }, { skipSigVerify }", "Runs them here, one after the other."],
  ["sendJitoTransaction", "transaction", "Hands one to Jito."],
  ["getBundleStatuses", "bundleIds", "Whether they have landed."],
  ["getInflightBundleStatuses", "bundleIds", "The same for the last minutes."],
  ["getTipAccounts", "", "The eight accounts Jito takes tips on."],
  ["getTipFloor", "", "Tips of the last 30 slots."],
  ["blood_getProof", "slot, signature or address", "A proof that `packages/verify` checks on your side."],
  ["blood_getFundingAncestry", "address", "Who paid the first SOL into a wallet."],
  ["blood_getTerminalSpoofs", "address", "Trades with the mark of a foreign terminal."],
  ["blood_getEpochValidators", "{ epoch, limit }", "Validators by stake."],
  ["blood_getSchedule", "", "The epoch of our leader schedule."],
  ["blood_getLive", "", "Slot, peers and blocks of our node."],
  ["blood_getExplorerOverview", "", "The newest blocks and transactions."],
  ["getCompressedAccount", "{ hash } or { address }", "A compressed account of Light, if it was made since our node reads them."],
  ["getCompressedAccountProof", "{ hash } or { address }", "Its way to a root of its tree, or its place in the queue."],
  ["blood_verifyGroth16", "{ proof, publicInputs, verifyingKey }", "Whether a proof over BN254 holds."],
];

/** Text whose words between backticks are set as code. */
function Words({ children }: { children: string }) {
  return children.split("`").map((part, i) => (i % 2 ? <C key={i}>{part}</C> : part));
}

/** Names of methods, one beside the other. */
function Names({ children }: { children: string }) {
  return (
    <span className="flex flex-wrap gap-x-4 gap-y-1">
      {children.split(" ").map((name) => <C key={name}>{name}</C>)}
    </span>
  );
}

const rows = (list: readonly (readonly [string, string])[]) => list.map(([what, says]) => [<Words key="w">{what}</Words>, <Words key="s">{says}</Words>]);

const FEE_ESTIMATE = `{ "method": "getPriorityFeeEstimate", "params": [{ "options": { "priorityLevel": "High" } }] }

{
  "priorityFeeEstimate": 51923,
  "priorityFeeLevels": {
    "min": 1,
    "low": 500,
    "medium": 15151,
    "high": 51923,
    "veryHigh": 255732,
    "unsafeMax": 4440041955
  },
  "slot": 487795137,
  "samples": 2209
}`;

const QUICKSTART_TS = `import { Connection, PublicKey } from "@solana/web3.js";

const connection = new Connection("https://node.bloodclient.app/state/rpc", {
  commitment: "confirmed",
  wsEndpoint: "wss://node.bloodclient.app/state/ws",
});
const wallet = new PublicKey("86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY");

const { context, value } = await connection.getBalanceAndContext(wallet);
console.log(value, "lamports, exact at slot", context.slot);

connection.onAccountChange(wallet, (account, { slot }) => {
  console.log(account.lamports, "lamports, exact at slot", slot);
});`;

const QUICKSTART_CURL = `curl https://node.bloodclient.app/state/rpc \\
  -H "Content-Type: application/json" \\
  -d '{ "jsonrpc": "2.0", "id": 1, "method": "getLatestBlockhash" }'

curl https://node.bloodclient.app/state/v1/blockhash`;

export async function BloodRpcApi() {
  return (
    <Chapter slug="rpc-api">
      <Part id="endpoints">
        <P>
          It speaks Solana&apos;s JSON-RPC, so <C>@solana/web3.js</C> works with it as it is. Every answer comes from
          our own machine, no other RPC is asked. Only bundles go to Jito.
        </P>
        <Table
          label="Addresses"
          head={["For", "Address"]}
          widths="170px minmax(0,1fr)"
          dense
          rows={rows([
            ["JSON-RPC", "`https://node.bloodclient.app/state/rpc`"],
            ["WebSocket", "`wss://node.bloodclient.app/state/ws`"],
            ["GET", "`https://node.bloodclient.app/state/v1/` with `slot`, `blockhash`, `fees`, `tip-floor`, `schedule`, `live`, `tx/…` or `block/…`"],
            ["Yellowstone gRPC", "`https://grpc.bloodclient.app:443`"],
            ["ShredStream", "`https://shreds.bloodclient.app:443`"],
          ])}
        />
        <Table
          label="How new an answer is"
          head={["You ask for", "It is right"]}
          widths="minmax(0,1fr) minmax(0,1.3fr)"
          dense
          rows={rows([
            ["Slots, blocks, a blockhash", "now. With `finalized` the newest block for which our node has checked the votes: one or two back, and never more than 32"],
            ["An account that nobody wrote", "now"],
            ["An account that was just written", "now with `confirmed` or `processed`, out of our own engine. With `finalized` at `context.slot`, up to a minute back"],
            ["Holders, accounts of a wallet or of a program", "at `context.slot`, up to a minute back"],
            ["How a transaction ended", "a fraction of a second after its block, by the word of our engine. About a minute later a validator has told the same, and with `finalized` you wait for that"],
            ["Its balances, calls and logs", "with the result. A minute or two later they are held against the chain, and more than 99 of 100 transactions fit"],
            ["What we do not know exactly", "never guessed: the error `-32016`"],
          ])}
        />
        <Table
          label="Errors"
          head={["Error", "Meaning"]}
          widths="170px minmax(0,1fr)"
          dense
          rows={rows([
            ["`-32001`", "Older than the first block recorded here."],
            ["`-32002`", "It failed in the simulation, or no leader took it."],
            ["`-32004`", "The block is not here."],
            ["`-32005`", "Too many requests, or a list too long for one answer."],
            ["`-32007`", "The slot has no block."],
            ["`-32008`", "No snapshot yet."],
            ["`-32015`", "Ask with `maxSupportedTransactionVersion: 1`."],
            ["`-32016`", "Not known exactly, or `minContextSlot` is ahead of us."],
          ])}
        />
        <Table
          label="Limits"
          head={["Of", "At most"]}
          widths="170px minmax(0,1fr)"
          dense
          rows={rows([
            ["A request", "2 MiB, 100 calls, 100 accounts"],
            ["A list", "50,000 accounts or 64 MB. More is an error, never a part of it."],
            ["A socket", "128 subscriptions, 16 calls at a time, 64 KiB a message. Who does not read loses it."],
          ])}
        />
      </Part>

      <Part id="methods">
        <Table
          label="Methods of Solana"
          head={["About", "Methods"]}
          widths="130px minmax(0,1fr)"
          dense
          rows={OF_SOLANA.map(([about, names]) => [about, <Names key="n">{names}</Names>])}
        />
        <Table
          label="What is different here"
          head={["Method", "Here"]}
          widths="minmax(0,0.8fr) minmax(0,1.2fr)"
          dense
          rows={rows([
            ["`getTransaction`, `getBlock`", "`meta` has the result, fee, balances, calls and logs of our engine as soon as it has run the block. `blood.engine` beside it says whether they are held against the chain yet. With `finalized` you only get what is. `meta` is `null` while our engine is not sure."],
            ["`getSignatureStatuses`", "`processed` is what our own engine says, a fraction of a second behind the block. `confirmed` and `finalized` come when two witnesses agree: two validators, or one and our engine. `null` until one of the three is sure, `-32016` if nobody can tell it any more. `includeUnverified: true` shows it all the same."],
            ["`getSignaturesForAddress`", "One with an unknown result is not in the list. It stands in `blood.unverifiedSignatures`."],
            ["`getBlockHeight`, `getEpochInfo`, `isBlockhashValid`", "Speak for the last block with known results, so that nobody signs twice."],
            ["`getProgramAccounts`", "Takes `dataSize`, `memcmp` and `tokenAccountState`."],
            ["`getTokenLargestAccounts`", "With `blood.emptyAccountsLeftOut`, empty accounts of the coin are missing."],
            ["`sendTransaction`", "Tried here first, and not sent if it must fail. `skipPreflight: true` leaves that out. Goes over QUIC to the next leaders. `jito: true` adds Jito, `bundleOnly: true` takes Jito alone."],
            ["`simulateTransaction`", "Runs in our own engine."],
            ["`getBlockCommitment`", "Only the stake of the epoch."],
            ["`getInflationReward`, `getLargestAccounts`", "Not answered."],
          ])}
        />
        <Table
          label="Methods that Solana does not have"
          head={["Method", "Parameters and answer"]}
          widths="minmax(0,0.8fr) minmax(0,1.2fr)"
          dense
          rows={OTHERS.map(([name, params, says]) => [
            <C key="name">{name}</C>,
            <>
              {params && <span className="mb-1 block"><C>{params}</C></span>}
              <Words>{says}</Words>
            </>,
          ])}
        />
      </Part>

      <Part id="fees">
        <P>
          Read from every block. A level is the median of the last 20 slots. With <C>accountKeys</C> it is the price of
          the one that costs the most to write to.
        </P>
        <Table
          label="Levels of the priority fee"
          head={["Level", "In a slot"]}
          widths="170px minmax(0,1fr)"
          dense
          rows={rows([
            ["`min`", "the least that was paid"],
            ["`low`", "a quarter paid less"],
            ["`medium`", "half paid less"],
            ["`high`", "three quarters paid less"],
            ["`veryHigh`", "nine out of ten paid less"],
            ["`unsafeMax`", "the most that was paid, not a price to use"],
          ])}
        />
        <Code code={FEE_ESTIMATE} file="Micro-lamports for a compute unit" lang="json" />
      </Part>

      <Part id="websocket">
        <P>The same socket takes every method from above.</P>
        <Table
          label="Subscriptions"
          head={["Subscribe", "It sends"]}
          widths="minmax(0,0.7fr) minmax(0,1.3fr)"
          dense
          rows={rows([
            ["`slotSubscribe`, `rootSubscribe`", "Every new slot, every new root."],
            ["`blockSubscribe`", "Every new block, or those that name an address."],
            ["`signatureSubscribe`", "How a transaction ended, once. With `processed` about a second behind the block."],
            ["`accountSubscribe`, `programSubscribe`", "An account as soon as our engine has executed the block that wrote it, a new one too. With `finalized` when a new snapshot has another value for it. Up to eight filters."],
            ["`logsSubscribe`", "What the transactions log, all or those that name an address. With `processed` about a second behind the block, otherwise when two witnesses agree: two validators, or one and our engine."],
            ["`bloodStateSubscribe`", "Slot, blockhash, fees and the state of our node in one message."],
          ])}
        />
      </Part>

      <Part id="quickstart">
        <Code code={QUICKSTART_TS} file="balance.ts" lang="typescript" />
        <Code code={QUICKSTART_CURL} file="Terminal" lang="shellscript" />
        <P>
          Try every method on <A href="/rpc">the RPC page</A>. Where the accounts come from:{" "}
          <A href="/docs/svm-state">SVM &amp; state</A>. How a transaction reaches a leader:{" "}
          <A href="/docs/quic">QUIC write path</A>.
        </P>
      </Part>
    </Chapter>
  );
}
