import { Flow } from "../../Flow";

/** From an amount to a signed swap: two offers, and the better one goes to the wallet. */
export function BestPrice() {
  return (
    <Flow
      label="Your amount is priced by our own pools and by the coin's place on pump.fun. The better offer goes to your wallet, and from there to Solana."
      wide={{
        size: [696, 254],
        boxes: [
          { at: [0, 84], size: [120, 84], title: "Amount", lines: ["and slippage"] },
          { at: [184, 4], size: [172, 104], title: "Our pools", lines: ["the same formula,", "in your browser"] },
          { at: [184, 146], size: [172, 104], title: "pump.fun", lines: ["the coin's curve", "or its pool"] },
          { at: [420, 74], size: [118, 104], title: "The better", lines: ["what brings", "you more"], look: "heart" },
          { at: [592, 84], size: [102, 84], title: "Wallet", lines: ["signs"] },
        ],
        veins: [
          { through: [[120, 110], [152, 110], [152, 56], [182, 56]], drops: 1, time: 1.8 },
          { through: [[120, 142], [152, 142], [152, 198], [182, 198]], drops: 1, time: 1.8 },
          { through: [[356, 56], [388, 56], [388, 110], [420, 110]], drops: 1, time: 1.8 },
          { through: [[356, 198], [388, 198], [388, 142], [420, 142]], drops: 1, time: 1.8 },
          { through: [[538, 126], [590, 126]] },
        ],
      }}
      tall={{
        size: [343, 470],
        boxes: [
          { at: [92, 2], size: [160, 74], title: "Amount", lines: ["and slippage"] },
          { at: [0, 124], size: [162, 98], title: "Our pools", lines: ["the same formula,", "in your browser"] },
          { at: [181, 124], size: [162, 98], title: "pump.fun", lines: ["the coin's curve", "or its pool"] },
          { at: [92, 270], size: [160, 82], title: "The better", lines: ["brings you more"], look: "heart" },
          { at: [92, 392], size: [160, 74], title: "Wallet", lines: ["signs"] },
        ],
        veins: [
          { through: [[140, 76], [140, 100], [81, 100], [81, 124]], drops: 1, time: 1.6 },
          { through: [[204, 76], [204, 100], [262, 100], [262, 124]], drops: 1, time: 1.6 },
          { through: [[81, 222], [81, 246], [140, 246], [140, 270]], drops: 1, time: 1.6 },
          { through: [[262, 222], [262, 246], [204, 246], [204, 270]], drops: 1, time: 1.6 },
          { through: [[172, 352], [172, 390]] },
        ],
      }}
    />
  );
}
