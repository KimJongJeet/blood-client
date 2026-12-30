import { type Lang, highlight } from "@/lib/docs/highlight";
import { QUOTES, type QuoteName } from "@/lib/docs/quotes";
import styles from "./docs.module.css";

/** A piece of code. `file` is the name printed above it. */
export async function Code({ code, file, lang = "blood" }: { code: string; file?: string; lang?: Lang }) {
  const html = await highlight(code, lang);
  return (
    <div className="card overflow-hidden">
      {file && <p className="border-b border-white/10 bg-white/[0.03] px-4 py-3 font-mono text-[15px] text-white/70 sm:px-6">{file}</p>}
      <div
        // A keyboard can scroll it sideways too.
        tabIndex={0}
        role="region"
        aria-label={file ? `Code of ${file}` : "Code"}
        className={`${styles.code} overflow-x-auto px-4 py-5 text-[16px] leading-[1.7] outline-offset-[-3px] sm:px-6`}
        // Coloured at build time from our own strings.
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </div>
  );
}

/** Lines of our own source, kept in `lib/docs/quotes.ts`. */
export function Source({ name }: { name: QuoteName }) {
  const { file, text } = QUOTES[name];
  const lang = file.endsWith(".rs") ? "rust" : file.endsWith(".ts") ? "typescript" : "blood";
  return <Code code={text} file={file.includes("/") ? file : `node/${file}`} lang={lang} />;
}
