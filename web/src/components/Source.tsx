import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHighlighter } from "shiki";
import grammar from "@/content/blood.tmLanguage.json";
import { OURS } from "@/lib/pages";
import { ButtonLink } from "./Button";

/** The lines shown: from the doc comment of the first function to the end of the second. */
const PIECES = ["pong_hash", "push_pong"];

const theme = {
  name: "smear",
  type: "dark" as const,
  colors: { "editor.background": "#0b0b0c", "editor.foreground": "#f1f1f1" },
  tokenColors: [
    { scope: ["comment"], settings: { foreground: "#8d8d8d" } },
    { scope: ["keyword", "storage"], settings: { foreground: "#ff5a55" } },
    { scope: ["entity.name.function", "support.function"], settings: { foreground: "#ffffff", fontStyle: "bold" } },
    { scope: ["entity.name.type", "support.type", "storage.type"], settings: { foreground: "#f3a9a4" } },
    { scope: ["string", "constant"], settings: { foreground: "#ffc9a8" } },
  ],
};

/** Cuts functions out of the node's own source, each with its doc comment. */
async function pieces(): Promise<string> {
  const source = await readFile(join(process.cwd(), "..", "node", "packet.blood"), "utf8");
  return PIECES.map((name) => {
    const found = source.replaceAll("\r\n", "\n").match(new RegExp(`(?:///[^\\n]*\\n)+pub fn ${name}\\([\\s\\S]*?\\n}`));
    if (!found) throw new Error(`packet.blood has no function ${name}`);
    return found[0];
  }).join("\n\n");
}

/** Files and lines of the node, without its tests. */
async function size(): Promise<[files: number, lines: number]> {
  const folder = join(process.cwd(), "..", "node");
  const files = (await readdir(folder)).filter((name) => name.endsWith(".blood") && !name.endsWith("_tests.blood"));
  const lines = await Promise.all(files.map(async (name) => (await readFile(join(folder, name), "utf8")).split("\n").length - 1));
  return [files.length, lines.reduce((sum, n) => sum + n, 0)];
}

export async function Source() {
  const highlighter = await createHighlighter({ themes: [theme], langs: [{ ...grammar, name: "blood" } as never] });
  const html = highlighter.codeToHtml(await pieces(), { lang: "blood", theme: "smear" });
  const [files, lines] = await size();
  const facts = [
    [lines.toLocaleString("en-US"), "lines of Blood"],
    [String(files), "files"],
    ["0", "outside libraries"],
  ];

  return (
    <section className="card grid gap-px overflow-hidden bg-white/10 lg:grid-cols-[2.35fr_1fr]">
      <div
        className="overflow-x-auto bg-panel p-5 font-mono text-[17px] leading-[1.7] sm:p-9 [&_code]:font-mono [&_pre]:!bg-transparent"
        // Built from the repository's own file at build time.
        dangerouslySetInnerHTML={{ __html: html }}
      />
      <dl className="grid gap-px bg-white/10">
        {facts.map(([value, label]) => (
          <div key={label} className="flex flex-col justify-between gap-6 bg-panel p-5 sm:p-8">
            <dt className="order-2 text-[18px] text-white/75">{label}</dt>
            <dd className="figures text-[clamp(3rem,5vw,4.4rem)]">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap items-center justify-between gap-4 bg-panel p-5 sm:px-9 sm:py-7 lg:col-span-2">
        <a href={`${OURS}/blob/main/node/packet.blood`} target="_blank" rel="noreferrer" className="font-mono text-[17px] text-white/75 transition-colors hover:text-accent">node/packet.blood</a>
        <ButtonLink href={`${OURS}/tree/main/node`}>Read every line</ButtonLink>
      </div>
    </section>
  );
}
