import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Extensions } from "../figures/amm/Extensions";
import { Vouchers } from "../figures/amm/Vouchers";
import { Ladder } from "../Ladder";
import { Table } from "../Table";
import { C, Callout, P } from "../Text";

const Part = partsOf("amm-safety");
const no = (n: number) => <span className="font-mono text-[#ffc9a8]">{n}</span>;

export function Refusals() {
  return (
    <Chapter slug="amm-safety">
      <Part id="accounts">
        <Vouchers />
        <P>
          What the program does not check itself, the token program does, inside the call. If that one refuses, everything the program has done so far is undone as well.
        </P>
      </Part>

      <Part id="mints">
        <Extensions />
        <Source name="extensions" />
      </Part>

      <Part id="last">
        <P>
          Two checks come after all the others. They repeat what the formulas already promise, and stop a swap even if a formula were wrong.
        </P>
        <Source name="formula" />
        <Source name="books" />
      </Part>

      <Part id="faults">
        <Table
          label="The numbers a refusal comes with"
          head={["Number", "Name", "When"]}
          widths="70px 172px minmax(0,1fr)"
          rows={[
            [no(1), "BadInstruction", "Another tag, another length, or more than 32 accounts."],
            [no(2), "MissingAccount", "The list of accounts ends too early."],
            [no(3), "MissingSignature", "You, or a new pool, have not signed."],
            [no(4), "BadPool", "Not an account of this program, or not a pool."],
            [no(5), "BadMint", "A mint with something on it that a pool does not take."],
            [no(6), "BadVault", "A vault that answers to anybody but the authority."],
            [no(7), "BadShares", "Shares that somebody else could print or freeze, or that exist already."],
            [no(8), "BadFee", "Nothing, or more than 10%."],
            [no(9), "WrongAccount", "Not the account the books name."],
            [no(10), "NothingToDo", "An amount of nothing, or a pool with nothing in it."],
            [no(11), "TooLittle", "Less than you said you would take."],
            [no(12), "TooMuch", "A number would no longer fit into 64 bits."],
            [no(13), "NotCovered", "One of the two last checks. It has never been seen."],
            [no(14), "CallFailed", "A call of ours came back with an error."],
          ]}
        />
        <P>
          Solana shows them as <C>custom program error</C>, in hex: number 11 is <C>0xb</C>. The site turns them into sentences.
        </P>
      </Part>

      <Part id="checked">
        <Ladder
          label="What has been checked about the program, and what has not"
          done={[
            ["The formulas", "Run in Blood itself, against numbers drawn at random."],
            ["Every exchanged account", "1,856 calls with one account swapped for a wrong one. None took anything from anybody."],
            ["2,000 moves in a row", "Three users do what they like. After each move the vaults match the books, and no share is worth less."],
            ["Two copies, one answer", "The formula in the browser gives the program's number, digit for digit, in all of those moves."],
            ["A chain of its own", "Deployed to a Solana of our own and used there from this site, wallet and all."],
            ["A copy of mainnet", "The deployed program with the real SOL and USDC: opened, filled, swapped both ways, taken out, collected."],
          ]}
          between="This is still open"
          open={[
            ["An audit", "No outside firm has gone through the code."],
            ["The compiler", "Blood is at 0.0.28, and our own script finishes its output for Solana."],
            ["The upgrade key", "Whoever holds it can put other code in the program's place."],
            ["Frozen tokens", "The maker of some tokens can freeze any account, a vault as well. USDC is one of them."],
          ]}
        />
        <Callout look="open" title="Put in what you can afford to lose">
          The checks above found nothing. That is not the same as nothing being there.
        </Callout>
      </Part>
    </Chapter>
  );
}
