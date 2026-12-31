import amm from "@/lib/docs/amm.json";
import { amount, SOL, USDC, whole } from "@/lib/docs/pool";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { BestPrice } from "../figures/amm/BestPrice";
import { Curve } from "../figures/amm/Curve";
import { Impact } from "../figures/amm/Impact";
import { Rounding } from "../figures/amm/Rounding";
import { Split } from "../figures/amm/Split";
import { Table } from "../Table";
import { C, Callout, P } from "../Text";

const Part = partsOf("amm-fees");
const { before, after, swap } = amm.pool;
const [paid, fee, out] = [BigInt(swap.amount), BigInt(swap.fee), BigInt(swap.out)];
const house = fee / 4n;
const mono = (text: React.ReactNode) => <span className="font-mono text-[16px] text-[#ffc9a8] [overflow-wrap:anywhere]">{text}</span>;

export function SwapsAndFees() {
  return (
    <Chapter slug="amm-fees">
      <Part id="curve">
        <Curve />
      </Part>

      <Part id="split">
        <Split />
        <P>
          The fee is always taken in the token you pay with. The house is this project. What it is owed stays in the vault until somebody sends <C>collect</C>. It can only go to one address, and that stands in the program itself.
        </P>
        <Callout title="A swap outside of our pools">
          A coin of pump.fun is swapped on its curve, or in its pool once the curve is sold out. Any other coin is swapped in its pool at Raydium, Meteora or Orca. The card writes that transaction itself and nobody stands in between, except Jito with the MEV Shield. This site takes nothing on top of it. What the pool and the coin's creator take is already in the price you see.
        </Callout>
      </Part>

      <Part id="integers">
        <Table
          label="A swap of 10 SOL, step by step"
          head={["Step", "In the program", "In our swap"]}
          widths="190px minmax(0,1fr) 184px"
          rows={[
            ["The fee, up", mono("amount · 100 / 10,000"), mono(whole(fee))],
            ["What is left", mono("amount − fee"), mono(whole(paid - fee))],
            ["What comes out, down", mono(`${whole(before.b)} · left / (${whole(before.a)} + left)`), mono(whole(out))],
            ["The house's part, down", mono("fee / 4"), mono(whole(house))],
            ["Has A, after", mono("has A + amount − house"), mono(whole(after.a))],
            ["Has B, after", mono("has B − out"), mono(whole(after.b))],
          ]}
        />
        <P>
          In plain amounts: {amount(paid, SOL.decimals)} SOL go in, {amount(out, USDC.decimals)} USDC come out. The program knows no fractions and no floating point. It multiplies two numbers of 64 bits into one of 128, and divides that.
        </P>
        <Source name="trade" />
      </Part>

      <Part id="rounding">
        <Rounding />
      </Part>

      <Part id="size">
        <Impact />
      </Part>

      <Part id="quote">
        <BestPrice />
        <P>
          The formula of the program exists a second time, in the browser. The ones of pump.fun, Raydium, Meteora and Orca are there as well. So the card can price them all at once, and what it shows is what the program pays, to the last unit, as long as nobody trades in between.
        </P>
        <P>
          Slippage is how far the price may move until your swap runs. The card turns it into the least you get and puts that into the instruction. Below it, the program refuses with number 11 and the tokens stay where they were.
        </P>
      </Part>
    </Chapter>
  );
}
