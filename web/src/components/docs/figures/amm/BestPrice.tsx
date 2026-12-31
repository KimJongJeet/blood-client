import { Flow } from "../../Flow";

/** From an amount to a signed swap: three offers, and the best one goes to the wallet. */
export function BestPrice() {
  return (
    <Flow
      label="Your amount is priced by our own pools, by the coin's place on pump.fun, and by its pools at Raydium, Meteora and Orca. The best offer goes to your wallet, and from there to Solana."
      wide={{
        size: [696, 346],
        boxes: [
          { at: [0, 131], size: [120, 84], title: "Amount", lines: ["and slippage"] },
          { at: [184, 4], size: [172, 104], title: "Our pools", lines: ["the same formula,", "in your browser"] },
          { at: [184, 121], size: [172, 104], title: "pump.fun", lines: ["the coin's curve", "or its pool"] },
          { at: [184, 238], size: [172, 104], title: "Raydium", lines: ["Meteora and Orca,", "the deepest pools"] },
          { at: [420, 121], size: [118, 104], title: "The best", lines: ["what brings", "you most"], look: "heart" },
          { at: [592, 131], size: [102, 84], title: "Wallet", lines: ["signs"] },
        ],
        veins: [
          { through: [[120, 153], [152, 153], [152, 56], [182, 56]], drops: 1, time: 1.8 },
          { through: [[120, 173], [182, 173]], drops: 1, time: 1.8 },
          { through: [[120, 193], [152, 193], [152, 290], [182, 290]], drops: 1, time: 1.8 },
          { through: [[356, 56], [388, 56], [388, 153], [420, 153]], drops: 1, time: 1.8 },
          { through: [[356, 173], [420, 173]], drops: 1, time: 1.8 },
          { through: [[356, 290], [388, 290], [388, 193], [420, 193]], drops: 1, time: 1.8 },
          { through: [[538, 173], [590, 173]] },
        ],
      }}
      tall={{
        size: [343, 470],
        boxes: [
          { at: [92, 2], size: [160, 74], title: "Amount", lines: ["and slippage"] },
          { at: [0, 124], size: [107, 98], title: "Our pools", lines: ["the same", "formula"] },
          { at: [118, 124], size: [107, 98], title: "pump.fun", lines: ["the curve", "or the pool"] },
          { at: [236, 124], size: [107, 98], title: "Raydium", lines: ["Meteora", "and Orca"] },
          { at: [92, 270], size: [160, 82], title: "The best", lines: ["brings you most"], look: "heart" },
          { at: [92, 392], size: [160, 74], title: "Wallet", lines: ["signs"] },
        ],
        veins: [
          { through: [[130, 76], [130, 100], [54, 100], [54, 124]], drops: 1, time: 1.6 },
          { through: [[172, 76], [172, 124]], drops: 1, time: 1.6 },
          { through: [[214, 76], [214, 100], [290, 100], [290, 124]], drops: 1, time: 1.6 },
          { through: [[54, 222], [54, 246], [130, 246], [130, 270]], drops: 1, time: 1.6 },
          { through: [[172, 222], [172, 270]], drops: 1, time: 1.6 },
          { through: [[290, 222], [290, 246], [214, 246], [214, 270]], drops: 1, time: 1.6 },
          { through: [[172, 352], [172, 390]] },
        ],
      }}
    />
  );
}
