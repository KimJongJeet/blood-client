import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHighlighter } from "shiki";
import grammar from "@/content/blood.tmLanguage.json";
import { count } from "@/lib/format";
import type { Book } from "@/lib/library";
import { OURS } from "@/lib/pages";
import { ButtonLink } from "./Button";
import { Figures } from "./Figures";
import { Books } from "./source/Books";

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

/** The folders with our Blood in them. */
const FOLDERS = ["node", "svm", "amm"];

/** The first sentence that a file says about itself. */
function sentence(source: string): string {
  const said = source.replaceAll("\r\n", "\n").match(/^(?:\/\/\/[^\n]*\n)+/)?.[0] ?? "";
  const text = said.replace(/^\/\/\/ ?/gm, "").replace(/\s+/g, " ").replaceAll("`", "").trim();
  const first = text.match(/^.*?(?:\.(?= [A-Z]|$)|:(?= [-A-Z]|$))/)?.[0] ?? text;
  return first.length > 170 ? `${first.slice(0, 167).replace(/\s+\S*$/, "")}…` : first.replace(/:$/, ".");
}

/** Every file of ours without its tests, folder by folder. A folder that is not here is left out. */
async function files(): Promise<Book[]> {
  const shelves = await Promise.all(
    FOLDERS.map(async (folder) => {
      const place = join(process.cwd(), "..", folder);
      const names = (await readdir(place).catch(() => [])).filter((name) => name.endsWith(".blood") && !/^package\.|_tests\./.test(name)).sort();
      return Promise.all(
        names.map(async (name) => {
          const source = await readFile(join(place, name), "utf8");
          return { folder, name: name.slice(0, -6), lines: source.split("\n").length - 1, says: sentence(source) };
        }),
      );
    }),
  );
  return shelves.flat();
}

/** All of our code as a library, and one page out of it. */
export async function Source() {
  const highlighter = await createHighlighter({ themes: [theme], langs: [{ ...grammar, name: "blood" } as never] });
  const html = highlighter.codeToHtml(await pieces(), { lang: "blood", theme: "smear" });
  const books = await files();

  return (
    <main className="wrap pt-6 sm:pt-7">
      <Books books={books} />
      <Figures items={[[count(books.reduce((sum, { lines }) => sum + lines, 0)), "lines of Blood"], [count(books.length), "files"], ["0", "outside libraries"]]} />
      <section className="card mt-5 overflow-hidden">
        <div
          className="overflow-x-auto p-5 font-mono text-[17px] leading-[1.7] sm:p-9 [&_code]:font-mono [&_pre]:!bg-transparent"
          // Built from the repository's own file at build time.
          dangerouslySetInnerHTML={{ __html: html }}
        />
        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/10 p-5 sm:px-9 sm:py-7">
          <a href={`${OURS}/blob/main/node/packet.blood`} target="_blank" rel="noreferrer" className="font-mono text-[17px] text-white/75 transition-colors hover:text-accent">node/packet.blood</a>
          <ButtonLink href={OURS}>Read every line</ButtonLink>
        </div>
      </section>
    </main>
  );
}
