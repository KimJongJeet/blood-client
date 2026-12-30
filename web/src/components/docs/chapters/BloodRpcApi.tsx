import { Chapter, partsOf } from "../Chapter";
import { Code } from "../Code";
import { Table } from "../Table";
import { A, C, Callout, P } from "../Text";

const Part = partsOf("rpc-api");

/** A method, what goes into `params`, and what comes back. */
type Method = readonly [name: string, params: string, says: string];

// `test/docs-claims.test.ts` compares the names below with the methods that `state/src/rpc.rs` answers.
const CHAIN: readonly Method[] = [
  ["getHealth", "", "`ok` as long as the server answers."],
  ["getVersion", "", "The version of the client."],
  ["getIdentity", "", "The key our node carries in gossip."],
  ["getGenesisHash", "", "The genesis hash of mainnet."],
  ["getSlot", "{ commitment? }", "The newest slot."],
  ["getBlockHeight", "{ commitment? }", "The height of a recent block. It can lag a minute behind `getSlot`."],
  ["getEpochInfo", "{ commitment? }", "The epoch, how far it has come, the height and the number of transactions. It can lag in the same way."],
  ["getEpochSchedule", "", "How slots are divided into epochs."],
  ["getTransactionCount", "{ commitment? }", "All transactions since genesis, or `null` while the total is not known."],
  ["getLatestBlockhash", "{ commitment? }", "The newest blockhash and the last height at which it is good."],
  ["isBlockhashValid", "blockhash, { commitment? }", "Whether a transaction with this blockhash can still land."],
  ["getSlotLeader", "{ commitment? }", "Whose turn it is."],
  ["getSlotLeaders", "startSlot, limit", "The leaders of up to 5,000 slots in a row."],
  ["getLeaderSchedule", "slot?, { identity? }", "The turns of an epoch, of everybody or of one validator."],
  ["getVoteAccounts", "{ votePubkey? }", "The validators of the epoch with their stake, commission, credits and last vote, as the newest snapshot has them."],
  ["getClusterNodes", "", "The nodes that gossip knows, with addresses and versions."],
  ["getRecentPerformanceSamples", "limit?", "Slots and transactions of each of the last minutes, up to 720."],
  ["getMaxRetransmitSlot", "", "The newest slot of our node."],
  ["getMaxShredInsertSlot", "", "The newest slot of our node."],
  ["getMinimumBalanceForRentExemption", "size", "The lamports an account of this size has to hold."],
  ["getInflationGovernor", "", "The rules of inflation."],
  ["getInflationRate", "", "Inflation in this epoch."],
  ["getSupply", "", "`total`, as it was at `context.slot`. How much of it circulates is not known here, so those fields are `null`."],
  ["getStakeMinimumDelegation", "", "The least that can be staked."],
  ["getStakeActivation", "stakeAccount, { epoch? }", "How much of a stake is active."],
];

const ACCOUNTS: readonly Method[] = [
  ["getAccountInfo", "address, { encoding?, dataSlice?, commitment?, minContextSlot? }", "The account, or `null` if there is none."],
  ["getMultipleAccounts", "addresses, { encoding?, dataSlice?, commitment?, minContextSlot? }", "Up to 100 accounts, all as they were at the same slot."],
  ["getBalance", "address, { commitment?, minContextSlot? }", "Its lamports."],
  ["getProgramAccounts", "program, { filters?, encoding?, dataSlice?, withContext? }", "All accounts of a program that pass the filters `dataSize`, `memcmp` and `tokenAccountState`."],
  ["getProgramAccountsV2", "program, { limit?, paginationKey?, changedSinceSlot?, filters?, encoding?, dataSlice? }", "The same in pages of up to 10,000 accounts."],
  ["getTokenAccountsByOwner", "owner, { mint } or { programId }, { encoding? }", "The token accounts of a wallet, those of Token-2022 too."],
  ["getTokenAccountsByDelegate", "delegate, { mint } or { programId }, { encoding? }", "The token accounts this address may spend from."],
  ["getTokenAccountBalance", "tokenAccount", "What one token account holds."],
  ["getTokenSupply", "mint", "The supply of a mint and its decimals."],
  ["getTokenLargestAccounts", "mint", "The 20 largest token accounts of a mint."],
  ["getSignaturesForAddress", "address, { limit?, before?, until?, includeUnverified? }", "Up to 1,000 recorded transactions that name the address, the newest first."],
];

const LEDGER: readonly Method[] = [
  ["getBlock", "slot, { encoding?, transactionDetails?, commitment?, maxSupportedTransactionVersion? }", "A recorded block with `full`, `accounts`, `signatures` or no transactions."],
  ["getBlockTime", "slot", "When the block was made."],
  ["getBlocks", "startSlot, endSlot?, { commitment? }", "The slots that have a block, over at most 500,000 slots."],
  ["getBlocksWithLimit", "startSlot, limit, { commitment? }", "The next slots that have a block."],
  ["getBlockProduction", "{ identity?, range?, commitment? }", "How many turns each leader had, and how many blocks came of them."],
  ["getBlockCommitment", "slot", "The stake of the epoch. Who voted for the block is not counted here, so `commitment` is `null`."],
  ["getFirstAvailableBlock", "", "The first block recorded here."],
  ["minimumLedgerSlot", "", "The same slot."],
  ["getHighestSnapshotSlot", "", "The slot of the full snapshot the accounts were loaded from."],
  ["getTransaction", "signature, { encoding?, commitment?, maxSupportedTransactionVersion? }", "A recorded transaction, or `null` if it is not here."],
  ["getSignatureStatuses", "signatures, { includeUnverified? }", "How up to 256 transactions ended."],
  ["getFeeForMessage", "message, { commitment? }", "5,000 lamports for each signature and the priority fee, or `null` if the blockhash is too old."],
  ["simulateTransaction", "transaction, { encoding?, innerInstructions? }", "Runs the transaction in our engine and sends nothing."],
  ["sendTransaction", "transaction, { encoding?, skipPreflight?, jito?, bundleOnly? }", "Sends it over QUIC to the leaders whose turn is next. `jito`, or a tip to Jito in the transaction, takes the way through Jito as well. `bundleOnly` takes that one alone."],
];

const FEES: readonly Method[] = [
  ["getPriorityFeeEstimate", "{ accountKeys?, priorityLevel? }", "One price for each of the six levels below."],
  ["getRecentPrioritizationFees", "addresses?", "What was paid in each of the last slots."],
];

const ASSETS: readonly Method[] = [
  ["getAsset", "{ id }", "A token with its name, supply, authorities and, if our engine follows it, its price."],
  ["getAssetsByOwner", "{ ownerAddress, page?, limit? }", "The tokens of a wallet, up to 1,000 on a page."],
];

const JITO: readonly Method[] = [
  ["sendBundle", "transactions, { encoding? }", "Hands one to five signed transactions to Jito as a bundle."],
  ["sendJitoTransaction", "transaction, { encoding?, bundleOnly? }", "Hands one transaction to Jito."],
  ["simulateBundle", "{ encodedTransactions }", "Runs one to five transactions one after the other in our engine."],
  ["getBundleStatuses", "bundleIds", "Whether up to five bundles have landed."],
  ["getInflightBundleStatuses", "bundleIds", "The same for bundles sent in the last minutes."],
  ["getTipAccounts", "", "The eight accounts Jito takes tips on."],
  ["getTipFloor", "", "What was tipped to them in the last 30 slots, read from the blocks."],
];

const BLOOD: readonly Method[] = [
  ["blood_getPriorityFees", "address?", "The levels below with their price in SOL, and the slots they were made from."],
  ["blood_getSchedule", "", "The epoch our leader schedule was built for, and how many turns it got right."],
  ["blood_getLive", "", "The state of our node: slot, peers, blocks, sent transactions."],
  ["blood_getExplorerOverview", "", "The newest blocks and transactions."],
  ["blood_getFundingAncestry", "address", "Which wallet paid the first SOL into this one, and who paid into that one."],
  ["blood_getTerminalSpoofs", "address", "Trades of a wallet that carry the mark of a terminal they did not come from."],
  ["blood_getProof", "slot, signature or address", "A proof you can check yourself with `packages/verify` from our repository. For a transaction it shows that it is in the block, not that it succeeded."],
  ["blood_getEpochValidators", "{ epoch?, limit? }", "The validators of an epoch, in the order of their stake."],
  ["getCompressedAccount", "{ hash } or { address }", "A compressed account, if a transaction that ran here has written it. `null` otherwise."],
  ["getCompressedAccountProof", "{ hash } or { address }", "The Merkle path of such an account."],
  ["blood_verifyGroth16", "{ proof, publicInputs, verifyingKey }", "Whether a Groth16 proof over BN254 holds."],
];

/** Text whose words between backticks are set as code. */
function Words({ children }: { children: string }) {
  return children.split("`").map((part, i) => (i % 2 ? <C key={i}>{part}</C> : part));
}

function Methods({ label, rows }: { label: string; rows: readonly Method[] }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3.5">
      <h3 className="mt-2 font-display text-[1.28rem] leading-snug text-white">{label}</h3>
      <Table
        label={label}
        head={["Method", "Parameters and answer"]}
        widths="minmax(0,0.8fr) minmax(0,1.2fr)"
        dense
        rows={rows.map(([name, params, says]) => [
          <C key="name">{name}</C>,
          <>
            {params && <span className="mb-1 block"><C>{params}</C></span>}
            <Words>{says}</Words>
          </>,
        ])}
      />
    </div>
  );
}

const FEE_ESTIMATE_REQ = `{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "getPriorityFeeEstimate",
  "params": [{ "options": { "priorityLevel": "High" } }]
}`;

const FEE_ESTIMATE_RES = `{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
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
    "samples": 2209,
    "source": "blood-state"
  }
}`;

const PROGRAM_SUBSCRIBE = `{
  "jsonrpc": "2.0",
  "id": 42,
  "method": "programSubscribe",
  "params": [
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    {
      "encoding": "base64",
      "filters": [
        { "dataSize": 165 },
        { "memcmp": { "offset": 32, "bytes": "86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY" } }
      ]
    }
  ]
}`;

const QUICKSTART_TS = `import { Connection, PublicKey } from "@solana/web3.js";

const connection = new Connection("https://node.bloodclient.app/state/rpc", {
  commitment: "confirmed",
  wsEndpoint: "wss://node.bloodclient.app/state/ws",
});

const wallet = new PublicKey("86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY");

// The balance, and the slot at which it is exact.
const { context, value: lamports } = await connection.getBalanceAndContext(wallet);
console.log(lamports, "lamports at slot", context.slot);

// Called when a new snapshot has another value, about a minute after the change.
const id = connection.onAccountChange(wallet, (account, { slot }) => {
  console.log(account.lamports, "lamports at slot", slot);
});

await connection.removeAccountChangeListener(id);`;

const QUICKSTART_CURL = `# Two questions in one request. With text/plain a browser asks for no permission first.
curl -i https://node.bloodclient.app/state/rpc \\
  -H "Content-Type: text/plain" \\
  -d '[
    { "jsonrpc": "2.0", "id": 1, "method": "getSlot" },
    { "jsonrpc": "2.0", "id": 2, "method": "getLatestBlockhash" }
  ]'

# The same without JSON.
curl https://node.bloodclient.app/state/v1/slot
curl https://node.bloodclient.app/state/v1/blockhash`;

export async function BloodRpcApi() {
  return (
    <Chapter slug="rpc-api">
      <Part id="endpoints">
        <P>
          The server speaks the JSON-RPC of Solana, so <C>@solana/web3.js</C> and other clients work with it as they
          are. Every answer comes from our own machine: from the blocks of our node, from the accounts in our database,
          or from our engine. It asks no other RPC.
        </P>

        <Table
          label="Addresses"
          head={["For", "Address", "Good to know"]}
          widths="150px minmax(0,1.2fr) minmax(0,1fr)"
          dense
          rows={[
            ["JSON-RPC", <C key="a">https://node.bloodclient.app/state/rpc</C>, <>One request or a batch, by <C>POST</C>.</>],
            ["WebSocket", <C key="a">wss://node.bloodclient.app/state/ws</C>, <><A href="#websocket">Subscriptions</A> and every method.</>],
            ["GET", <C key="a">https://node.bloodclient.app/state/v1/slot</C>, <><C>slot</C>, <C>blockhash</C>, <C>fees</C>, <C>tip-floor</C>, <C>schedule</C>, <C>live</C>, <C>tx/…</C>, <C>block/…</C></>],
            ["Yellowstone gRPC", <C key="a">https://grpc.bloodclient.app:443</C>, <><C>geyser.Geyser</C>, for clients of that interface.</>],
            ["ShredStream", <C key="a">https://shreds.bloodclient.app:443</C>, "Entries of a block while it still comes in, before anything ran."],
            ["This site", <C key="a">https://bloodclient.app/api/rpc</C>, "30 of the methods, ten in a batch."],
          ]}
        />

        <Callout look="rule" title="The slot at which an account is exact">
          <p>
            Accounts come from validators&apos; own snapshots. A new one is taken in about every minute, and the blocks
            we receive tell which accounts have changed since. <C>context.slot</C> is the slot at which the answer is
            exact: a recent block if nothing has touched the account, otherwise the slot of the snapshot. If a value is
            not known exactly, the answer is the error <C>-32016</C>. It is never a guess.
          </p>
        </Callout>

        <Callout look="rule" title="How a transaction ended">
          <p>
            A block brings transactions, but not how they ended. The snapshots of the validators tell that about a
            minute later, and it counts once two of them say the same. Until then <C>getTransaction</C> and{" "}
            <C>getBlock</C> answer with <C>meta: null</C>, and <C>getSignatureStatuses</C> names no result. With{" "}
            <C>includeUnverified: true</C> it says that the transaction is in a block, and <C>execVerified: false</C>.
          </p>
          <p>
            <C>meta</C> then has the error and the fee. Balances and logs are not recorded, so they stay empty.
          </p>
        </Callout>

        <Table
          label="Errors"
          head={["Error", "Meaning"]}
          widths="150px minmax(0,1fr)"
          dense
          rows={[
            [<C key="c">-32001</C>, "The block is older than the first one recorded here."],
            [<C key="c">-32002</C>, "The transaction failed in the simulation, or nobody took it."],
            [<C key="c">-32004</C>, "The block is not here."],
            [<C key="c">-32005</C>, "Too many requests, or a list that does not fit into one answer."],
            [<C key="c">-32007</C>, "The slot was skipped, it has no block."],
            [<C key="c">-32008</C>, "There is no snapshot yet."],
            [<C key="c">-32015</C>, <>The transaction is of version 1, as many are today. Ask with <C>maxSupportedTransactionVersion: 1</C>.</>],
            [<C key="c">-32016</C>, <>Not known exactly, or <C>minContextSlot</C> is not reached.</>],
            [<><C>-32600</C>, <C>-32601</C>, <C>-32602</C>, <C>-32700</C></>, "The request is too large or malformed, the method does not exist, a parameter is wrong, the body is not JSON."],
            [<><C>-32000</C>, <C>-32603</C></>, "Something is missing or broken on our side."],
          ]}
        />

        <P>
          A request holds at most 2 MiB, 100 calls and 100 accounts. An address that asks too often gets HTTP 429 with{" "}
          <C>-32005</C>. The header <C>X-Blood-Source</C> names the part that answered, <C>X-Blood-Latency-Ms</C> the
          time it took on the server, and <C>X-Blood-Rpc-Calls</C> how many other RPCs were asked: <C>0</C>.
        </P>
      </Part>

      <Part id="methods">
        <P>
          <C>commitment</C> can be <C>processed</C>, <C>confirmed</C> or <C>finalized</C>. For accounts,{" "}
          <C>encoding</C> is <C>base64</C>, <C>base64+zstd</C>, <C>base58</C> or <C>jsonParsed</C>. Transactions are
          sent as <C>base64</C>, bundles as <C>base58</C>, unless <C>encoding</C> says otherwise.
        </P>

        <Methods label="Accounts and tokens" rows={ACCOUNTS} />
        <Callout look="note" title="Long lists">
          <p>
            Up to 50,000 accounts or 64 MB fit into one answer. A longer list is not cut short, it is the error{" "}
            <C>-32005</C>. <C>getProgramAccountsV2</C> gives it page by page: with <C>limit</C>, and with the{" "}
            <C>paginationKey</C> of the last page. A look through a large program can take 30 seconds, and a caller has
            one of them at a time.
          </p>
          <p>
            <C>blood</C> next to <C>result</C> says what is special about a list. With <C>emptyAccountsLeftOut</C> the
            empty token accounts of a mint are missing. With <C>pageBeforeSlot</C> the last page was from an older
            snapshot.
          </p>
        </Callout>
        <Methods label="Blocks and transactions" rows={LEDGER} />
        <Methods label="The chain" rows={CHAIN} />
        <P>
          <C>getInflationReward</C> and <C>getLargestAccounts</C> are not answered. What they ask for is not kept here.
        </P>
        <Methods label="Priority fees" rows={FEES} />
        <Methods label="Assets" rows={ASSETS} />
        <Methods label="Bundles" rows={JITO} />
        <Methods label="Only here" rows={BLOOD} />
      </Part>

      <Part id="fees">
        <P>
          Every transaction says what it pays for a compute unit. The oracle reads that from each block. For every slot
          it sorts what was paid, and each level is the median over the last 20 slots, so one slot full of spam does not
          move it. With <C>accountKeys</C> it answers for the one of these accounts that costs the most to
          write to.
        </P>

        <Table
          label="Levels of the priority fee"
          head={["Level", "Paid by a slot's transactions"]}
          widths="170px minmax(0,1fr)"
          dense
          rows={[
            [<C key="l">min</C>, "The least that anybody paid."],
            [<C key="l">low</C>, "A quarter paid less."],
            [<C key="l">medium</C>, <>Half paid less. The answer if no <C>priorityLevel</C> is given.</>],
            [<C key="l">high</C>, "Three quarters paid less."],
            [<C key="l">veryHigh</C>, "Nine out of ten paid less."],
            [<C key="l">unsafeMax</C>, "The most that was paid. Not a price to use."],
          ]}
        />

        <Code code={FEE_ESTIMATE_REQ} file="POST https://node.bloodclient.app/state/rpc" lang="json" />
        <Code code={FEE_ESTIMATE_RES} file="Micro-lamports for a compute unit" lang="json" />
      </Part>

      <Part id="websocket">
        <P>
          Each <C>…Subscribe</C> has its <C>…Unsubscribe</C>. The same socket also takes every method from above, so a
          page needs only one connection.
        </P>

        <Table
          label="Subscriptions"
          head={["Subscribe", "Parameters and what it sends"]}
          widths="minmax(0,0.7fr) minmax(0,1.3fr)"
          dense
          rows={[
            [<C key="s">slotSubscribe</C>, "Every new slot with its parent and the root."],
            [<C key="s">rootSubscribe</C>, "Every new root."],
            [<C key="s">blockSubscribe</C>, <><span className="mb-1 block"><C>{'"all" or { mentionsAccountOrProgram }, { transactionDetails?, encoding? }'}</C></span>Every new block.</>],
            [<C key="s">signatureSubscribe</C>, <><span className="mb-1 block"><C>{"signature, { commitment? }"}</C></span>How a transaction ended, once, as soon as that is known.</>],
            [<C key="s">accountSubscribe</C>, <><span className="mb-1 block"><C>{"address, { encoding?, commitment? }"}</C></span>The account, whenever a new snapshot has another value for it.</>],
            [<C key="s">programSubscribe</C>, <><span className="mb-1 block"><C>{"program, { encoding?, filters? }"}</C></span>The same for all accounts of a program. Up to eight filters.</>],
            [<C key="s">logsSubscribe</C>, <><span className="mb-1 block"><C>{'"all" or { mentions: [address] }, { commitment? }'}</C></span>Nothing yet. Logs are known only once every transaction runs here.</>],
            [<C key="s">bloodStateSubscribe</C>, "Slot, blockhash, fees, schedule and the state of our node in one message."],
          ]}
        />

        <Code code={PROGRAM_SUBSCRIBE} file="All token accounts of one wallet" lang="json" />

        <Callout look="note" title="Limits of a connection">
          <p>
            128 subscriptions, 16 calls at a time, 64 KiB a message. The server sends a ping every 20 seconds and closes
            a connection that does not answer. Up to 512 messages wait for a slow reader. What comes after that is lost,
            so read the state again after a pause.
          </p>
        </Callout>
      </Part>

      <Part id="quickstart">
        <Code code={QUICKSTART_TS} file="balance.ts" lang="typescript" />
        <Code code={QUICKSTART_CURL} file="Terminal" lang="shellscript" />

        <P>
          You can try every method on <A href="/rpc">the RPC page</A>. Where the accounts come from is told in{" "}
          <A href="/docs/svm-state">SVM &amp; state</A>, how a transaction reaches a leader in{" "}
          <A href="/docs/quic">QUIC write path</A>.
        </P>
      </Part>
    </Chapter>
  );
}
