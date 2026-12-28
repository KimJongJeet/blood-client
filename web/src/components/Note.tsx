/** What stands beside the thing the pointer is on. */
export function Note({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="whitespace-nowrap rounded-[13px] border border-white/15 bg-black/85 px-4 py-3 text-base tabular-nums backdrop-blur-md">
      <p className="text-lg font-semibold">{title}</p>
      {children}
    </div>
  );
}
