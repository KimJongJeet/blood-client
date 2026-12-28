import { DRAWN } from "@/components/docs/chapters";
import { about } from "@/lib/docs/about";

export const metadata = about("");

export default function Page() {
  const Drawn = DRAWN[""];
  return <Drawn />;
}
