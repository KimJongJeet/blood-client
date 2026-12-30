/** What the programs wrote, word for word, each line as far in as its call lies deep: the `whole` of it, or as much as there is
 *  room for beside the calls. */
export function Log({ lines, whole }: { lines: string[]; whole?: boolean }) {
  let deep = 0;
  return (
    <section className={`card flex min-w-0 flex-col overflow-hidden ${whole ? "lg:col-span-2" : "min-h-[380px] flex-1"}`}>
      <h2 className="p-5 pb-3 font-display text-[28px] leading-[1.13] sm:px-7">Log</h2>
      <ol className={`${whole ? "" : "h-0 flex-1"} overflow-auto overscroll-x-contain pb-5 font-mono text-[15px] leading-[1.75] [scrollbar-color:#6e1021_transparent]`}>
        {lines.map((line, i) => {
          const [, begins] = /^Program \w{32,44} invoke \[(\d+)\]$/.exec(line) ?? [];
          if (begins) deep = Number(begins) - 1;
          const [, ends] = /^Program \w{32,44} (success|failed)/.exec(line) ?? [];
          const at = deep;
          if (ends) deep = Math.max(deep - 1, 0);
          const ink = ends === "failed" ? "text-accent" : /^Program (log|data|return):/.test(line) ? "text-[#ffdac8]" : "text-white/55";
          return <li key={i} className={`w-max whitespace-pre pr-6 ${ink}`} style={{ paddingLeft: 28 + at * 22 }}>{line}</li>;
        })}
      </ol>
    </section>
  );
}
