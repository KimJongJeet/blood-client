import { CoinBand } from "@/components/Coin";
import { Explore } from "@/components/Explore";
import { Nodes } from "@/components/Nodes";
import { Roadmap } from "@/components/Roadmap";
import { Scene } from "@/components/Scene";
import { Verified } from "@/components/Verified";

export default function Home() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <Scene />
      <CoinBand />
      <Verified />
      <Nodes />
      <Roadmap />
      <Explore />
    </main>
  );
}
