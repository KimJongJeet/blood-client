import { CoinBand } from "@/components/Coin";
import { Explore } from "@/components/Explore";
import { Nodes } from "@/components/Nodes";
import { RoadStrip } from "@/components/road/Strip";
import { Scene } from "@/components/Scene";
import { Verified } from "@/components/Verified";

export default function Home() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <Scene />
      <CoinBand />
      <Verified />
      <Nodes />
      <RoadStrip />
      <Explore />
    </main>
  );
}
