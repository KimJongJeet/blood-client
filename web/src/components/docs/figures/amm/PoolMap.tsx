import amm from "@/lib/docs/amm.json";
import { amount, SOL, USDC } from "@/lib/docs/pool";
import { Flow, type FlowBox, type FlowVein } from "../../Flow";

const holds = (has: string, owes: string, decimals: number) => amount(BigInt(has) + BigInt(owes), decimals);

/** The accounts a pool is made of, and who may move what. */
export function PoolMap() {
  const { a, owesA, b, owesB } = amm.pool.after;
  /** Both ways between what is yours and what is the pool's. */
  const roads = (tops: readonly number[], high: number, from: number, to: number): FlowVein[] =>
    tops.flatMap((top, i): FlowVein[] => [
      { through: [[from, top + high * 0.3], [to, top + high * 0.3]], drops: 2, time: 1.7 + i * 0.3 },
      { through: [[to, top + high * 0.7], [from, top + high * 0.7]], drops: 2, time: 2 + i * 0.2 },
    ]);
  const rows = (tops: readonly number[], high: number, yours: [number, number], theirs: [number, number], long: boolean): FlowBox[] => [
    { at: [yours[0], tops[0]], size: [yours[1], high], title: "Your SOL" },
    { at: [yours[0], tops[1]], size: [yours[1], high], title: "Your USDC" },
    { at: [yours[0], tops[2]], size: [yours[1], high], title: "Your shares" },
    { at: [theirs[0], tops[0]], size: [theirs[1], high], title: "Vault A", lines: [`${holds(a, owesA, SOL.decimals)} SOL`] },
    { at: [theirs[0], tops[1]], size: [theirs[1], high], title: "Vault B", lines: [long ? `${holds(b, owesB, USDC.decimals)} USDC` : "29,417.5 USDC"] },
    { at: [theirs[0], tops[2]], size: [theirs[1], high], title: "Shares mint", lines: [long ? "made and burned here" : "made here"] },
  ];
  const [tops, small] = [[58, 170, 282], [54, 146, 238]];
  return (
    <Flow
      label="A pool: two vaults and a mint for its shares, all held by an address that only the program can sign for, and one account with the books. Tokens and shares go to and from your wallet."
      wide={{
        size: [696, 384],
        boxes: [
          { at: [242, 4], size: [236, 376], title: "Held by the authority", look: "frame" },
          ...rows(tops, 80, [0, 144], [262, 196], true),
          { at: [552, 58], size: [142, 192], title: "Pool", lines: ["216 bytes", "what it has,", "what it owes,", "its fee"], look: "heart" },
          { at: [552, 282], size: [142, 80], title: "Authority", lines: ["has no key"] },
        ],
        veins: [
          ...roads(tops, 80, 144, 262),
          { through: [[552, 154], [480, 154]], label: "keeps", labelAt: [516, 142] },
          { through: [[552, 322], [480, 322]], label: "signs", labelAt: [516, 310] },
        ],
      }}
      tall={{
        size: [343, 500],
        boxes: [
          { at: [146, 2], size: [196, 328], title: "The authority's", look: "frame" },
          ...rows(small, 74, [0, 112], [158, 172], false),
          { at: [0, 386], size: [160, 110], title: "Pool", lines: ["216 bytes,", "the books"], look: "heart" },
          { at: [182, 386], size: [160, 110], title: "Authority", lines: ["has no key"] },
        ],
        veins: [
          ...roads(small, 74, 112, 158),
          { through: [[80, 386], [80, 358], [200, 358], [200, 334]], label: "keeps", labelAt: [110, 350] },
          { through: [[290, 386], [290, 334]], label: "signs", labelAt: [262, 364] },
        ],
      }}
      caption="Red veins are tokens. They only move when you sign, and when the books say so."
    />
  );
}
