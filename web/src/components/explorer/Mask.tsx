import { SpoofMaskMark, TerminalGlyph } from "@/components/icons/TerminalIcons";
import { describeTradeOrigin } from "@/lib/trade-origin";

export const Glyph = ({ code }: { code: number }) => <TerminalGlyph code={code} size={22} className="inline-block align-[-4px]" />;

/** A trade, or several of one wallet, that somebody made look as if another app had sent them. */
export function Mask({ real, decoy, maskKind, times }: { real: number; decoy: number; maskKind: number; times?: number }) {
  const told = describeTradeOrigin(real, decoy, maskKind);
  if (!told?.isMasked || !told.masked) return null;
  const { masked, real: maker } = told;
  return (
    <section className="card mt-5 flex items-center gap-5 p-5 text-[18px] leading-[1.45] sm:gap-7 sm:p-8 sm:text-[21px]">
      <SpoofMaskMark size={56} className="shrink-0" />
      <p>
        {times ? `${times === 1 ? "One trade pretends" : `${times} trades pretend`} to come from` : "It pretends to come from"} <Glyph code={masked.code} /> <b>{masked.name}</b>, but {maker.id === "custom-bot" ? <b>a private bot</b> : <><Glyph code={maker.code} /> <b>{maker.name}</b></>} made {times && times > 1 ? "them" : "it"}.
      </p>
    </section>
  );
}
