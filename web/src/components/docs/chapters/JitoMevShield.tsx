import { JITO_TIP_ACCOUNTS } from "@/lib/jito";
import { Chapter, partsOf } from "../Chapter";
import { Code, Source } from "../Code";
import { Table } from "../Table";
import { A, C, Callout, P } from "../Text";

const Part = partsOf("jito-mev");

const SIMULATE_BUNDLE_REQUEST = `{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "simulateBundle",
  "params": [
    { "encodedTransactions": ["<open an account and swap>", "<sell what came out>"] },
    { "encoding": "base64", "skipSigVerify": true }
  ]
}`;

const SIMULATE_BUNDLE_RESPONSE = `{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "context": { "apiVersion": "blood-svm", "slot": 487834189 },
    "value": {
      "summary": {
        "failed": {
          "error": { "TransactionFailure": [1, { "InstructionError": [2, { "Custom": 6001 }] }] },
          "txSignature": "<signature of the second one>"
        }
      },
      "transactionResults": [
        { "err": null, "logs": ["…"], "unitsConsumed": 94120, "returnData": null, "innerInstructions": null },
        { "err": { "InstructionError": [2, { "Custom": 6001 }] }, "logs": ["…"], "unitsConsumed": 41877, "returnData": null, "innerInstructions": null }
      ],
      "totalUnitsConsumed": 135997
    }
  }
}`;

export async function JitoMevShield() {
  return (
    <Chapter slug="jito-mev">
      <Part id="relay">
        <P>
          A bundle is one to five transactions that land together and in their order, or not at all. Solana itself knows
          no such thing. Jito offers it: leaders that run its software take bundles from it, and get a tip for that.
          Everything else on this site works without Jito.
        </P>
        <Table
          label="How a bundle gets to Jito"
          head={["Step", "What happens"]}
          widths="170px minmax(0,1fr)"
          rows={[
            ["Where to", "Jito takes bundles in Amsterdam, London, Frankfurt, New York and Tokyo. Our server asks the two nearest at once, or the one that is nearest to the next leader. The first yes counts."],
            ["No answer", "A question is given up after 1.8 seconds."],
            ["Too many questions", "That place gets a rest of 20 seconds, or as long as it says itself, up to 30. Until then only one place is asked at a time."],
            ["Another error", "It gets a rest of 10 seconds."],
          ]}
        />
        <P>
          The methods <C>sendBundle</C>, <C>simulateBundle</C>, <C>getBundleStatuses</C> and the others are listed in{" "}
          <A href="/docs/rpc-api#methods">Blood RPC</A>. The code is in <C>state/pkg/send/jito.blood</C>.
        </P>
      </Part>

      <Part id="simulate">
        <P>
          The transactions of a bundle build on each other. The second one sells tokens that only the first one brings.
          Tried out alone, with <C>simulateTransaction</C>, it would fail.
        </P>
        <P>
          <C>simulateBundle</C> runs them in our engine one after the other, each on what the one before has left
          behind. It sends nothing, and it stops at the first one that fails. The answer names its place in the bundle,
          counted from zero. If the engine lacks an account for it, the answer is the error <C>-32000</C> and no guess.
        </P>
        <Code code={SIMULATE_BUNDLE_REQUEST} file="simulateBundle" lang="json" />
        <Code code={SIMULATE_BUNDLE_RESPONSE} file="The second transaction fails" lang="json" />
      </Part>

      <Part id="shield">
        <P>
          A bot that sees your swap before it is in a block can buy in front of you and sell right behind you. You pay
          more, and it keeps the difference. MEV Shield is a switch against that. It is on the swap card, in the trade box
          of a coin and at the quick buy, and it is off until you turn it on.
        </P>
        <P>
          With the shield your swap goes to Jito as a bundle of its own, with a tip in it. If Jito takes it, it lands in
          the block of a leader that runs Jito&apos;s software.
        </P>
        <Callout look="rule" title="With the shield there is no other way">
          <p>
            A swap with the shield never goes over our QUIC lines and to no RPC. If Jito refuses it, you get an error, and
            the swap ends there. Trying it again goes to Jito again.
          </p>
        </Callout>
        <Callout look="open" title="What it does not do">
          <p>
            Jito and the leader still see the swap before it lands. The shield keeps it away from everybody else. What
            holds in every case is the least you accept: a swap that would bring less fails.
          </p>
        </Callout>
      </Part>

      <Part id="dryrun">
        <P>
          Before a swap goes out, our engine runs it once. It has 2.5 seconds for that. If it lacks accounts, it gets them
          from our database and tries once more. A swap that fails there is not sent, and you read why. If the engine cannot
          tell in time, the swap goes out without the test. You can turn the test off next to the shield.
        </P>
        <Table
          label="What POST /api/send answers"
          head={["Status", "Meaning"]}
          widths="90px minmax(0,1fr)"
          rows={[
            [<C key="s">200</C>, <>It is on its way. <C>by</C> says how: <C>node</C>, <C>rpc</C> or <C>jito</C>.</>],
            [<C key="s">400</C>, "It has more than 1,232 bytes, is not signed, or calls a program that this site does not use."],
            [<C key="s">422</C>, "It would fail. It was not sent."],
            [<C key="s">429</C>, "More than 60 in a minute from one visitor, or Jito has too much to do."],
            [<C key="s">502</C>, "Jito did not take it, or our server does not answer."],
          ]}
        />
        <P>
          The header <C>X-Blood-Dry-Run</C> says how the test went: <C>passed</C>, <C>failed</C>, or <C>skipped</C>.
        </P>
      </Part>

      <Part id="tips">
        <P>
          The tip is a plain transfer inside your transaction. You pay it only if the transaction lands. You choose 0.0005,
          0.001, 0.005 or 0.01 SOL. If you swap all your SOL, the tip stays in your wallet too, on top of 0.01 SOL for fees.
        </P>
        <P>
          A transaction has at most 1,232 bytes. If the tip does not fit, the memo with our name goes. It is the one part
          that a swap can do without.
        </P>
        <Source name="tip" />
        <Table
          label="The eight accounts Jito takes tips on"
          head={["Account"]}
          widths="minmax(0,1fr)"
          dense
          rows={JITO_TIP_ACCOUNTS.map((account) => [<C key={account}>{account}</C>])}
        />
        <P>
          One of them is picked by chance for every tip. All transactions that write to the same account have to wait for
          each other, so it helps to spread them.
        </P>
      </Part>
    </Chapter>
  );
}
