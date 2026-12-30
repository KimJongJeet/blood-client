import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, test } from "node:test";
import { toClipboard } from "../src/lib/clipboard.ts";

const COMPONENTS = resolve(import.meta.dirname, "../src/components");
const SCREENS = [
  ...readdirSync(resolve(COMPONENTS, "wallet")).map((name) => `wallet/${name}`),
  "trade/TradeWalletVault.tsx",
].map((name) => ({ name, code: readFileSync(resolve(COMPONENTS, name), "utf8") }));

const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
afterEach(() => {
  if (before) Object.defineProperty(globalThis, "navigator", before);
  delete (globalThis as { document?: unknown }).document;
});

/** A page whose browser refuses the clipboard. `copy` is what the old way of copying does there. */
function refusingPage(copy: (field: { value: string; parent: string | null }) => boolean, windowOpen = false) {
  const fields: { value: string; parent: string | null }[] = [];
  const box = (name: string) => ({
    append: (field: { parent: string | null }) => {
      field.parent = name;
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: () => Promise.reject(new Error("NotAllowedError")) } },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      body: box("page"),
      querySelectorAll: () => (windowOpen ? [box("window")] : []),
      createElement: () => {
        const field = {
          value: "",
          parent: null as string | null,
          select: () => {},
          remove: () => {
            field.parent = null;
          },
        };
        fields.push(field);
        return field;
      },
      execCommand: () => copy(fields[0]),
    },
  });
  return fields;
}

test("copying: a key does not stay in the page, whether the browser copies it, refuses or fails", async () => {
  for (const [copy, done] of [
    [() => true, true],
    [() => false, false],
    [() => { throw new Error("no"); }, false],
  ] as const) {
    const fields = refusingPage(copy);
    assert.equal(await toClipboard("a private key"), done);
    assert.equal(fields[0].value, "a private key");
    assert.equal(fields[0].parent, null, "the field with the key is gone");
  }
});

test("copying: with a window open, the text goes through a field in that window, where it can be selected", async () => {
  let from: string | null = null;
  refusingPage((field) => {
    from = field.parent;
    return true;
  }, true);
  assert.equal(await toClipboard("a backup"), true);
  assert.equal(from, "window");
});

test("screens: every copy button of the wallet says so when the browser does not copy", () => {
  for (const { name, code } of SCREENS) {
    if (name === "wallet/CopyOut.tsx") assert.match(code, /This browser does not let the page copy/);
    else assert.doesNotMatch(code, /toClipboard\(/, `${name} copies on its own and would fail without a word`);
  }
});

test("screens: the wallet speaks in plain words", () => {
  const jargon = /AES|GCM|PBKDF2|vault JSON|envelope|localStorage|plaintext|Base58|self-custodial/i;
  for (const { name, code } of SCREENS) {
    const texts = code
      .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "")
      .match(/>[^<>{}=;]*[a-z][^<>{}=;]*<|"[^"\n]* [^"\n]*"|`[^`]* [^`]*`/g) ?? [];
    for (const text of texts) assert.doesNotMatch(text, jargon, `${name}: ${text.trim()}`);
  }
});
