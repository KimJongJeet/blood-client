import { Chapter, partsOf } from "../Chapter";
import { Code, Source } from "../Code";
import { Table } from "../Table";
import { A, C, Callout, P } from "../Text";

const Part = partsOf("forensics");

const SPOOFS = `{
  "address": "<wallet>",
  "terminals": [{ "code": 19, "id": "custom-bot", "name": "Custom Bot", "count": 14 }],
  "spoofs": [
    {
      "real": { "code": 19, "id": "custom-bot", "name": "Custom Bot" },
      "decoy": { "code": 2, "id": "axiom", "name": "Axiom" },
      "maskKind": 5,
      "count": 14,
      "proof": "Private bot router wrapped swap spoofing Axiom"
    }
  ],
  "totalMaskedTrades": 14,
  "caughtSpoofing": true
}`;

export async function ForensicsEngine() {
  return (
    <Chapter slug="forensics">
      <Part id="ancestry">
        <P>
          A new wallet is empty. Somebody has to send it the first SOL, and that says a lot: whoever makes twenty wallets
          to buy a coin with has to pay all twenty.
        </P>
        <P>
          Our engine reads these payments from the blocks. A transfer of at least 0.001 SOL counts, and only the first one
          into a wallet. What comes out of a swap is left out, and so are tips to Jito and the fees of pump.fun, because
          they say nothing about who belongs to whom.
        </P>
        <P>
          The page of a wallet shows up to three steps back, and the other wallets that the same one has paid. Exchanges,
          bridges and other well-known payers have their names there. Programs get the same from{" "}
          <C>blood_getFundingAncestry</C>.
        </P>
        <Callout look="open" title="What it has not seen">
          <p>
            It knows the payments from the blocks it has read. If a wallet got its first SOL before that, nothing is shown.
            The list has an end too: when it is full, the oldest payments go.
          </p>
        </Callout>
      </Part>

      <Part id="clusters">
        <P>
          The bubble map draws up to 48 of the largest holders of a coin and joins those that seem to belong together. Up to
          ten wallets are added that hold nothing any more but have paid the others.
        </P>
        <Table
          label="What joins two wallets"
          head={["Sign", "What was seen"]}
          widths="210px minmax(0,1fr)"
          rows={[
            ["Coins were handed on", "One sent the coin to the other, and that one never bought any."],
            ["The first slot", "Both bought in the very slot in which the coin was made."],
            ["The same payer", "The same private wallet paid both."],
            ["The same payer behind it", "Their payers were paid by the same wallet, or by the coin's creator."],
            ["The same exchange", "Both were paid by the same exchange or bridge within 15 minutes, in the day before the launch."],
            ["The same moment", "Both bought in one of the eight slots after the first, or together with others in the same later slot."],
          ]}
        />
        <Callout look="open" title="A sign is no proof">
          <p>
            Two strangers can use the same exchange in the same quarter of an hour. And somebody who pays every wallet from
            another exchange, days before, is not found this way.
          </p>
        </Callout>
        <P>
          The same page reads the accounts of the coin itself: who may still make new coins or freeze them, whether a
          transfer costs a tax, and whether the shares of its pool are burned.
        </P>
      </Part>

      <Part id="spoofs">
        <P>
          Terminals like Axiom or Photon take a fee from every trade. By that fee one can tell where a trade came from. Bots
          make use of it: they name a terminal&apos;s fee wallet in their transaction, or send it next to nothing, and look
          like a person at a terminal.
        </P>
        <P>
          The engine does not go by names. It runs the swap and sees which programs were called and what every wallet got. A
          payment counts as a fee only if it is at least 0.15% of the trade. These amounts are known decoys:
        </P>
        <Source name="decoy" />
        <Table
          label="The five marks of a decoy"
          head={["Mark", "What the trade did"]}
          named={[]}
          widths="90px minmax(0,1fr)"
          rows={[
            [<C key="m">1</C>, "It sent a terminal an amount that is too small for a fee."],
            [<C key="m">2</C>, "It named a terminal's wallet or program and did nothing with it."],
            [<C key="m">3</C>, "It ran through one terminal and paid or named another one."],
            [<C key="m">4</C>, "It paid two terminals at once."],
            [<C key="m">5</C>, "A private program made the swap, with the traces of a terminal added to it."],
          ]}
        />
        <Code code={SPOOFS} file="blood_getTerminalSpoofs" lang="json" />
      </Part>

      <Part id="xray">
        <P>
          Click a wallet in the screener, among the holders or in the explorer, and it opens at the side of the page: what it
          holds, its last swaps, what it has won and lost, and who paid it. From there you can go on to its payer, and to
          the payer of that one.
        </P>
        <P>
          Balances and token accounts come from our database, swaps and profit from the engine. So the profit counts the
          trades that ran here. What a wallet did before that, or with coins the engine does not follow, is not in it.
        </P>
        <P>
          The tracker in the header follows up to 25 wallets that you choose. Your browser asks our server every few seconds, so
          a transaction shows up a moment after its block. That it failed is known later, up to a minute or so. The list stays in
          your browser.
        </P>
      </Part>

      <Part id="screener">
        <P>
          Prices and candles are made here. The engine runs every transaction, and each swap of a coin it follows leaves a price.
          Out of these it builds candles of 1 and 15 seconds, of 1, 5 and 15 minutes, of 1 and 4 hours, and of a day.
        </P>
        <Table
          label="How the search finds a coin"
          head={["You type", "Where it looks"]}
          widths="210px minmax(0,1fr)"
          rows={[
            ["An address", "The engine, and the coin's own account in our database."],
            ["A name or a symbol", "The coins the engine follows, and a short list of well-known ones. The exact symbol comes first."],
          ]}
        />
        <P>
          A coin&apos;s picture lies where its creator has put it. Our server fetches it once, keeps it, and hands it to your
          browser. No price, no name and no candle comes from another site.
        </P>
        <P>
          See it on the <A href="/screener">Screener</A> and in the <A href="/explorer">Explorer</A>. The methods for programs
          are in <A href="/docs/rpc-api#methods">Blood RPC</A>.
        </P>
      </Part>
    </Chapter>
  );
}
