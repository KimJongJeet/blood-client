import { createHighlighter } from "shiki";
import grammar from "@/content/blood.tmLanguage.json";

// Blood's own grammar in the colours of the site, the same as on /source. Plain text and shell work too.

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

export type Lang = "blood" | "rust" | "text" | "shellscript" | "typescript" | "json" | "llvm" | "asm";

let made: ReturnType<typeof createHighlighter> | undefined;

/** Coloured HTML of `code`, with the indentation that all its lines share taken off. */
export async function highlight(code: string, lang: Lang): Promise<string> {
  made ??= createHighlighter({ themes: [theme], langs: [{ ...grammar, name: "blood" } as never, "rust", "shellscript", "typescript", "json", "llvm", "asm"] });
  const lines = code.replace(/^\n+|\s+$/g, "").split("\n");
  const shared = Math.min(...lines.filter((line) => line.trim()).map((line) => line.search(/\S/)));
  return (await made).codeToHtml(lines.map((line) => line.slice(shared)).join("\n"), { lang, theme: "smear" });
}
