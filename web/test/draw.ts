import { existsSync, readFileSync } from "node:fs";
import nodeModule, { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Draws parts of the site as they are, without a browser. An icon is drawn as its name, and so is a sign of our own.

type Resolved = { shortCircuit?: boolean; url: string };
type Hooks = {
  resolve: (specifier: string, context: { parentURL?: string }, next: (specifier: string, context?: object) => Resolved) => Resolved;
  load: (url: string, context: object, next: (url: string, context?: object) => object) => object;
};
const { registerHooks } = nodeModule as unknown as { registerHooks: (hooks: Hooks) => void };
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
const HOME = pathToFileURL(SRC).href;
const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
const compilerOptions = { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 };
const ICONS = "virtual:icons?";
const PICTURE = "virtual:picture";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(ICONS)) return { shortCircuit: true, url: specifier };
    if (/\.(png|jpg|webp|svg)$/.test(specifier)) return { shortCircuit: true, url: PICTURE };
    const parent = context.parentURL ?? "";
    if (parent.startsWith(ICONS)) return next(specifier, { ...context, parentURL: import.meta.url });
    if (!parent.startsWith(HOME)) return next(specifier, context);
    if (specifier === "next/link") return next("next/link.js", context);
    const path = specifier.startsWith("@/") ? resolve(SRC, specifier.slice(2)) : specifier.startsWith(".") ? resolve(dirname(fileURLToPath(parent)), specifier) : null;
    const file = path && [path, `${path}.tsx`].find((one) => one.endsWith(".tsx") && existsSync(one));
    return file ? { shortCircuit: true, url: pathToFileURL(file).href + new URL(parent).search } : next(specifier, context);
  },
  load(url, context, next) {
    if (url === PICTURE) return { shortCircuit: true, format: "module", source: 'export default { src: "/picture", width: 1, height: 1 };' };
    if (url.startsWith(ICONS)) {
      const drawn = url.slice(ICONS.length).split(",").map((name) => `export const ${name} = () => createElement("i", null, "[${name}]");`);
      return { shortCircuit: true, format: "module", source: `import { createElement } from "react";\n${drawn.join("\n")}` };
    }
    if (!/\.tsx(\?|$)/.test(url)) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), { compilerOptions });
    // Only the icons that are used: all of them are thousands of files.
    const source = outputText
      .replace(/import \{([^}]*)\} from "@phosphor-icons\/react";/, (_, names: string) => `import {${names}} from "${ICONS}${names.replace(/\s/g, "")}";`)
      .replace(/_jsx\(Pixels, \{ art: ([A-Z]+)/g, '_jsx("i", { children: "[$1]"');
    return { shortCircuit: true, format: "module", source };
  },
});

/** What a visitor reads there, and where its links lead. */
export function draw<P extends object>(part: (props: P) => React.ReactNode, props: P): string {
  const markup = renderToStaticMarkup(createElement(part, props));
  return markup.replace(/<a [^>]*href="([^"]*)"[^>]*>/g, " ($1) ").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").replaceAll("&#x27;", "'").trim();
}
