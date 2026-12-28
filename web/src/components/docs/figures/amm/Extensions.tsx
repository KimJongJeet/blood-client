import { Check, X } from "@phosphor-icons/react/dist/ssr";
import { Figure } from "../../Figure";

/** What a Token-2022 mint can carry, by the number it has there. */
const ALL: [number: number, name: string, why: string][] = [
  [1, "Fee on transfers", "The vault would get less than it was sent."],
  [3, "Close authority", "The mint could go and come back as another."],
  [4, "Confidential transfers", "Amounts nobody can read."],
  [6, "Default state", "New accounts can start out frozen."],
  [9, "Not transferable", "Could never leave the pool."],
  [10, "Interest", "Shows other amounts than it holds."],
  [12, "Permanent delegate", "One key could empty the vault."],
  [14, "Transfer hook", "Foreign code runs in every transfer."],
  [16, "Confidential fee", "A fee nobody can read."],
  [18, "Metadata pointer", "Where its name is written."],
  [19, "Metadata", "Name, symbol and picture."],
  [20, "Group pointer", "Where its group is written."],
  [21, "Group", "A collection of mints."],
  [22, "Member pointer", "Where its membership is written."],
  [23, "Member", "Belongs to a collection."],
  [24, "Confidential mint", "A supply nobody can read."],
  [25, "Scaled amounts", "Shows other amounts than it holds."],
  [26, "Pause", "One key stops every transfer."],
  [28, "Permissioned burn", "Burning needs somebody's leave."],
];
const fits = (number: number) => number >= 18 && number <= 23;

export function Extensions() {
  return (
    <Figure
      label="Nineteen extensions a mint can carry. Six of them, all about names and groups, fit into a pool."
      caption="The list names what is let in, not what is kept out. An extension that does not exist yet is refused as well. Coins of pump.fun carry 18 and 19."
    >
      <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {ALL.map(([number, name, why]) => {
          const good = fits(number);
          const Sign = good ? Check : X;
          return (
            <li key={number} className={`flex gap-3.5 rounded-[12px] border p-3.5 ${good ? "border-blood bg-blood/25" : "border-white/12 bg-white/[0.025]"}`}>
              <span className={`grid size-9 shrink-0 place-items-center rounded-full ${good ? "bg-blood text-white" : "border-2 border-white/25 text-white/60"}`}><Sign size={19} weight="bold" /></span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline justify-between gap-2 text-[17px] font-semibold leading-snug">
                  <span className={good ? "" : "text-white/85"}>{name}</span>
                  <span className="font-mono text-[15px] font-normal text-white/55">{number}</span>
                </span>
                <span className="mt-0.5 block text-[16px] leading-[1.45] text-white/70">{why}</span>
              </span>
            </li>
          );
        })}
      </ul>
    </Figure>
  );
}
