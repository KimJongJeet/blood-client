/** The frame around a drawing. `label` says in one sentence what it shows, for readers who cannot see it. */
export function Figure({ label, caption, scroll, className = "", children }: { label: string; caption?: React.ReactNode; scroll?: boolean; className?: string; children: React.ReactNode }) {
  return (
    <figure aria-label={label} className="card overflow-hidden">
      <div className={`p-4 sm:p-6 ${scroll ? "overflow-x-auto" : ""} ${className}`}>{children}</div>
      {caption && <figcaption className="border-t border-white/10 px-4 py-4 text-[16px] leading-relaxed text-white/65 sm:px-6">{caption}</figcaption>}
    </figure>
  );
}
