import { ArrowRight } from "@phosphor-icons/react/dist/ssr";
import { PICTURES } from "@/lib/art";
import { ButtonLink } from "./Button";
import { Pixels } from "./Pixels";
import { RackView } from "./RackView";

/** The wide card under the scene: every block of the chain as it is verified. */
export function Verified() {
  return (
    <section id="verified" className="card mt-6 scroll-mt-24 overflow-hidden bg-[radial-gradient(ellipse_760px_420px_at_12%_0%,#3a0b14,transparent)]">
      <div className="flex flex-wrap items-center gap-x-9 gap-y-6 p-5 sm:px-10 sm:py-9">
        <Pixels art={PICTURES.verify} className="h-[88px] w-24 lg:h-[132px] lg:w-36" />
        <div className="min-w-[min(100%,300px)] flex-1">
          <h2 className="font-display text-[34px] leading-[1.13]">Every block, verified</h2>
          <p className="mt-2 max-w-[56ch] text-[17px] leading-[1.55] text-white/75">A tube for every slot of Solana. It fills with the shreds that strangers send. Once every signature in the block holds, plasma rises to the top.</p>
        </div>
        <div className="pair w-full sm:w-auto">
          <ButtonLink href="/verify" after={ArrowRight}>Look inside</ButtonLink>
          <ButtonLink href="/source" look="quiet">Read the source</ButtonLink>
        </div>
      </div>
      <RackView />
    </section>
  );
}
