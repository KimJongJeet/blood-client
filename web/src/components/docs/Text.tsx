import { ArrowUpRight, Drop, Info, Warning } from "@phosphor-icons/react/dist/ssr";
import Link from "next/link";

/** A paragraph. */
export function P({ children }: { children: React.ReactNode }) {
  return <p className="max-w-[68ch] text-pretty text-[18px] leading-[1.65] text-white/75">{children}</p>;
}

/** Bytes and code inside a sentence. */
export function C({ children }: { children: React.ReactNode }) {
  return <code className="break-words [overflow-wrap:anywhere] font-mono text-[0.94em] text-[#ffc9a8]">{children}</code>;
}

/** A link inside a sentence. */
export function A({ href, children }: { href: string; children: React.ReactNode }) {
  const look = "text-accent underline decoration-accent/40 underline-offset-4 transition-colors hover:text-white hover:decoration-white";
  if (!href.startsWith("http")) return <Link href={href} className={look}>{children}</Link>;
  return <a href={href} target="_blank" rel="noreferrer" className={look}>{children}<ArrowUpRight size={15} className="ml-0.5 inline" /></a>;
}

const LOOKS = {
  /** Good to know. */
  note: { icon: Info, box: "border-white/15 bg-white/[0.04]", mark: "text-white/80" },
  /** Holds everywhere in the node. */
  rule: { icon: Drop, box: "border-blood/50 bg-blood/10", mark: "text-[#ff5a55]" },
  /** What is missing or not proven. */
  open: { icon: Warning, box: "border-dashed border-[#ffc9a8]/50 bg-[#ffc9a8]/[0.05]", mark: "text-[#ffc9a8]" },
};

export function Callout({ look = "note", title, children }: { look?: keyof typeof LOOKS; title?: string; children: React.ReactNode }) {
  const { icon: Sign, box, mark } = LOOKS[look];
  return (
    <aside className={`flex gap-4 rounded-[16px] border p-5 ${box}`}>
      <Sign size={26} weight={look === "rule" ? "fill" : "bold"} className={`mt-px shrink-0 ${mark}`} />
      <div className="min-w-0 flex-1 max-w-[66ch] text-pretty text-[17px] leading-[1.6] text-white/80">
        {title && <p className="font-semibold text-white">{title}</p>}
        {children}
      </div>
    </aside>
  );
}

/** Large figures in a row, `[value, what it is]`. */
export function Figures({ items }: { items: readonly (readonly [value: string, label: string])[] }) {
  const fourUp = items.length === 4;
  return (
    <dl
      className={
        fourUp
          ? "grid grid-cols-2 gap-x-6 gap-y-6 sm:grid-cols-4 sm:gap-x-5"
          : "grid grid-cols-2 gap-x-6 gap-y-7 sm:flex sm:flex-wrap sm:gap-x-10"
      }
    >
      {items.map(([value, label]) => (
        <div key={label} className="flex min-w-0 flex-col gap-1.5">
          <dt className="order-2 text-[15px] leading-snug text-white/65">{label}</dt>
          <dd className="figures text-[32px] xl:text-[36px]">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
