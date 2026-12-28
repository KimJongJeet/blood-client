import type { Icon } from "@phosphor-icons/react";
import Link from "next/link";

const SHAPE = "group/button relative isolate inline-flex h-[46px] shrink-0 items-center justify-center gap-2.5 whitespace-nowrap rounded-[11px] px-[18px] text-base font-[650] transition-colors active:translate-y-px";
const LOOK = {
  blood: "bg-blood text-white",
  bone: "bg-bone text-[#a90f1b] hover:bg-white",
  quiet: "border border-white/25 bg-black/45 text-white hover:border-accent hover:bg-[#2b070c]",
};

type Look = keyof typeof LOOK;
type Props = { look?: Look; icon?: Icon; after?: Icon; className?: string; children: React.ReactNode };

/** Blood that runs out under a red button once the pointer is on it. */
const Runs = () => <span aria-hidden className="runs absolute inset-x-[9px] top-full -z-10 -translate-y-full transition-transform duration-300 ease-out group-hover/button:translate-y-0 group-focus-visible/button:translate-y-0" />;

export function ButtonLink({ href, look = "blood", icon: Before, after: After, className = "", children }: Props & { href: string }) {
  const inside = (
    <>
      {look === "blood" && <Runs />}
      {Before && <Before size={19} weight="bold" />}
      {children}
      {After && <After size={18} weight="bold" className="ml-0.5 transition-transform duration-200 group-hover/button:translate-x-1" />}
    </>
  );
  const look_ = `${SHAPE} ${LOOK[look]} ${className}`;
  if (href.startsWith("http")) return <a href={href} target="_blank" rel="noreferrer" className={look_}>{inside}</a>;
  return <Link href={href} className={look_}>{inside}</Link>;
}

export function Button({ onClick, look = "blood", icon: Before, className = "", children, label }: Props & { onClick: () => void; label?: string }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} className={`${SHAPE} ${LOOK[look]} ${className}`}>
      {look === "blood" && <Runs />}
      {Before && <Before size={19} weight="bold" />}
      {children}
    </button>
  );
}
