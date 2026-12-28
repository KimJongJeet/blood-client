import { PublicKey } from "@solana/web3.js";
import { PROGRAM } from "@/lib/amm";
import { elsewhere } from "@/lib/block";
import { FEE_MAX, LOCKED } from "@/lib/curve";
import amm from "@/lib/docs/amm.json";
import { fromBase64, hex, little } from "@/lib/docs/bytes";
import { amount, SOL, USDC, whole } from "@/lib/docs/pool";
import { short } from "@/lib/format";
import { percent } from "@/lib/token";
import { ByteMap, type Field } from "../ByteMap";
import { Chapter, partsOf } from "../Chapter";
import { Source } from "../Code";
import { Offer } from "../figures/amm/Offer";
import { PoolMap } from "../figures/amm/PoolMap";
import { Square } from "../figures/amm/Square";
import { Strips } from "../Strips";
import { Table } from "../Table";
import { A, C, Callout, P } from "../Text";

const Part = partsOf("amm");
const bytes = fromBase64(amm.pool.bytes);
const key = (at: number) => short(new PublicKey(bytes.subarray(at, at + 32)).toBase58(), 8);
const number = (at: number, size = 8) => little(bytes.subarray(at, at + size));

const STATE: Field[] = [
  { name: "Mark", at: 0, size: 8, tone: "still", note: "Says that this is a pool.", value: "50 4c 41 53 4d 41 4d 4d" },
  { name: "Fee", at: 8, size: 2, tone: "seal", note: "In hundredths of a percent. Written once, when the pool opens.", value: `${number(8, 2)}, which is ${percent(Number(number(8, 2)) / 10_000)}` },
  { name: "Bump", at: 10, size: 1, tone: "time", note: "Leads from the pool's address to its authority.", value: String(bytes[10]) },
  { name: "Empty", at: 11, size: 5, tone: "still", note: "So that the rest begins on a multiple of eight." },
  { name: "Mint A", at: 16, size: 32, tone: "key", note: "The first token. Here it is SOL.", value: key(16) },
  { name: "Mint B", at: 48, size: 32, tone: "hash", note: "The second one. Here it is USDC.", value: key(48) },
  { name: "Vault A", at: 80, size: 32, tone: "key", note: "The account that holds the SOL.", value: key(80) },
  { name: "Vault B", at: 112, size: 32, tone: "hash", note: "The account that holds the USDC.", value: key(112) },
  { name: "Shares mint", at: 144, size: 32, tone: "number", note: "The token that stands for a part of the pool.", value: key(144) },
  { name: "Has A", at: 176, size: 8, tone: "key", note: "What belongs to the shares, in the smallest unit.", value: `${whole(number(176))} = ${amount(number(176), SOL.decimals)} SOL` },
  { name: "Has B", at: 184, size: 8, tone: "hash", note: "The same for the second token.", value: `${whole(number(184))} = ${amount(number(184), USDC.decimals)} USDC` },
  { name: "Owes A", at: 192, size: 8, tone: "time", note: "What belongs to the house and has not been collected.", value: `${whole(number(192))} = ${amount(number(192), SOL.decimals)} SOL` },
  { name: "Owes B", at: 200, size: 8, tone: "time", note: "Nobody has paid in USDC yet.", value: String(number(200)) },
  { name: "Shares", at: 208, size: 8, tone: "number", note: "All of them, the locked ones as well.", value: whole(number(208)) },
];

export function PoolsAndShares() {
  return (
    <Chapter slug="amm">
      <Part id="accounts">
        <PoolMap />
        <P>
          The authority is an address that Solana derives from the pool&apos;s own. No private key belongs to it, so nobody can sign for it but the program. It owns both vaults and is the only one who can print shares.
        </P>
        <P>
          The program itself is at <A href={elsewhere("address", PROGRAM.toBase58())}>{short(PROGRAM.toBase58(), 8)}</A>. Every pool is an account that it owns, so nothing else can write into one.
        </P>
      </Part>

      <Part id="state">
        <ByteMap
          label="The account of a pool, 216 bytes"
          size={216}
          fields={STATE}
          bytes={hex(bytes)}
          caption="A pool of SOL and USDC with a fee of 1%, right after one swap of 10 SOL. All numbers are little-endian."
        />
        <P>
          There is no field for an owner, a pause or a new fee, because there is nothing that could change them. A fee is a whole number from 1 to {whole(FEE_MAX)}, so from 0.01% to 10%.
        </P>
      </Part>

      <Part id="first">
        <Square />
        <P>
          Whoever deposits first also sets the price: 900 SOL next to 24,000 USDC means 26.67 USDC for one SOL. If that is off, the first trader takes the difference.
        </P>
      </Part>

      <Part id="later">
        <Offer />
        <Source name="stake" />
      </Part>

      <Part id="books">
        <Strips
          label="What lies in a vault"
          unit="SOL"
          strips={[{ name: "Vault A", note: "549.975 + 0.025 SOL", pieces: [["In the books, for the shares", 509.975, "seal"], ["In the books, for the house", 0.025, "time"], ["Sent past the program", 40, "still"]] }]}
          caption="Somebody sends 40 SOL straight to the vault. The books do not know them, so no price moves."
        />
        <P>
          A pool that looks at the balance of its vault can be fooled by sending tokens there. This one keeps its own numbers and checks after every change that the vault covers them.
        </P>
        <Source name="books" />
      </Part>

      <Part id="five">
        <Table
          label="The five instructions"
          head={["Instruction", "What it does", "Data", "Accounts"]}
          named={[2, 3]}
          widths="124px minmax(0,1fr) 84px 84px"
          rows={[
            [<><span className="mr-3 font-mono text-[#ffc9a8]">0</span>Open</>, "Checks seven fresh accounts and writes them down, with the fee.", "3 bytes", "7"],
            [<><span className="mr-3 font-mono text-[#ffc9a8]">1</span>Deposit</>, "Takes both tokens at the pool's price and prints shares.", "25 bytes", "13"],
            [<><span className="mr-3 font-mono text-[#ffc9a8]">2</span>Withdraw</>, "Burns shares and pays out their part of both tokens.", "25 bytes", "13"],
            [<><span className="mr-3 font-mono text-[#ffc9a8]">3</span>Swap</>, "Takes one token and pays the other. The vaults say which way it goes.", "17 bytes", "11"],
            [<><span className="mr-3 font-mono text-[#ffc9a8]">4</span>Collect</>, "Sends the house what the pool owes it. Anybody can ask for it.", "1 byte", "10"],
          ]}
        />
        <Callout look="rule" title="Every number comes with a limit">
          A deposit names the most it gives and the fewest shares it takes, a withdrawal the least it is paid, a swap the least it gets. If the pool has moved past that, the program refuses, and nothing has happened.
        </Callout>
        <P>
          Open one yourself or fill one on <A href="/pools">Pools</A>. The first <C>{whole(LOCKED)}</C> shares stay in it for good. In the pool on this page they are worth a twentieth of a cent.
        </P>
      </Part>
    </Chapter>
  );
}
