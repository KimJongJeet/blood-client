// Paints the pictures on the cards of the docs: every chapter's scene, as it stands after some seconds with what our node
// hears right now. Run it by hand when a scene has changed:
//   node web/scripts/docs-stills.mjs [https://bloodclient.app]
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import sharp from "sharp";

const SITE = process.argv[2] ?? "https://bloodclient.app";
const WEB = join(import.meta.dirname, "..");
/** Pixels of a picture: a scene as a phone has it, without the words above. */
const [WIDE, HIGH] = [116, 120];
/** Of these the card shows a part of the wide picture, so many pixels from its left. */
const PARTS = { joining: [216, 92] };
const [SECONDS, STEP] = [8, 0.05];

// The scenes are written for the bundler: without endings, and with "@" for the source folder.
const ts = createRequire(import.meta.url)("typescript");
registerHooks({
  resolve(name, context, next) {
    const path = name.startsWith("@/") ? pathToFileURL(join(WEB, "src", name.slice(2))).href : name;
    return next(/^(\.|file:)/.test(path) && !/\.(ts|json|mjs)$/.test(path) ? `${path}.ts` : path, context);
  },
  load(url, context, next) {
    if (!/\.(ts|json)$/.test(url)) return next(url, context);
    const text = readFileSync(fileURLToPath(url), "utf8");
    const source = url.endsWith("json") ? `export default ${text}` : ts.transpileModule(text, { compilerOptions: { module: 99, target: 99 } }).outputText;
    return { format: "module", shortCircuit: true, source };
  },
});
const load = (path) => import(pathToFileURL(join(WEB, "src", "lib", path)).href);
const [{ SCENES }, { stillOf }, { Panorama }, { Field, INK }] = await Promise.all(["docs/scenes.ts", "docs/chapters.ts", "panorama.ts", "pixels.ts"].map(load));

const read = async (at) => {
  const answer = await fetch(new URL(at, SITE)).catch(() => fetch(new URL(at, SITE)));
  if (!answer.ok) throw new Error(`${at}: ${answer.status}`);
  return answer.json();
};
const { nodes } = await read("/api/nodes");
/** What the node says, second by second. */
const lives = [];
for (let i = 0; i < SECONDS; i++) {
  lives.push(await read("/api/live"));
  await new Promise((done) => setTimeout(done, 1_000));
}

const scenes = [];
for (const [slug, open] of Object.entries(SCENES)) {
  const scene = await open();
  scenes.push([slug, scene, scene.asks && (await read(scene.asks.at))]);
}

const colors = INK.map((ink) => [1, 3, 5].map((at) => parseInt(ink.slice(at, at + 2), 16)));
mkdirSync(join(WEB, "public", "docs"), { recursive: true });
for (const [slug, { show, hear, play = [], asks }, answer] of scenes) {
  const [wide, left] = PARTS[slug] ?? [WIDE, 0];
  const place = { words: { left: 0, top: 0, right: 0, bottom: 0 }, room: { left: left + 7, top: 8, right: wide - 7, bottom: HIGH - 7 }, phone: wide === WIDE };
  const [field, night] = [new Field(wide, HIGH), new Panorama()];
  for (let i = 0; i * STEP < SECONDS; i++) {
    const seconds = i * STEP;
    for (const [after, run] of play) if (after > seconds - STEP && after <= seconds) run(seconds);
    if (i % (1 / STEP) === 0) {
      hear?.(lives[seconds], nodes, seconds);
      if (asks && (asks.wants?.() ?? true)) asks.take(answer, seconds);
    }
    if (!night.fits(field, show)) night.build(field, show, place);
    night.paint(field, seconds, show);
  }
  const raw = Buffer.from([...field.at].flatMap((ink) => colors[ink] ?? [0, 0, 0]));
  const { size } = await sharp(raw, { raw: { width: wide, height: HIGH, channels: 3 } }).extract({ left, top: 0, width: WIDE, height: HIGH }).webp({ lossless: true, effort: 6 }).toFile(join(WEB, "public", stillOf(slug)));
  console.log(stillOf(slug), size);
}
