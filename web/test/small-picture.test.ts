import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import { small } from "../src/lib/small-picture.ts";

const RED = { r: 194, g: 29, b: 40 };
const plain = (width: number, height: number, background: object = RED) => sharp({ create: { width, height, channels: 4, background: { alpha: 1, ...RED, ...background } } });
const svg = (inside: string, more = 'width="24" height="24"') => new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24" ${more}>${inside}</svg>`);
/** What came out: its kind and size, and the colour in the middle. */
async function look(file: Uint8Array) {
  const made = await small(file);
  assert.ok(made, "there is a picture");
  const { format, width, height, pageHeight, pages, delay, loop, exif, hasAlpha } = await sharp(made.bytes, { animated: true }).metadata();
  assert.equal(made.contentType, `image/${format}`);
  const { data, info } = await sharp(made.bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * 4;
  return { format, width, height: pageHeight ?? height, pages: pages ?? 1, delay, loop, exif, hasAlpha, middle: [...data.subarray(at, at + 4)], corner: [...data.subarray(0, 4)] };
}

const folder = mkdtempSync(join(tmpdir(), "small-picture-"));
after(() => rmSync(folder, { recursive: true, force: true }));

test("a large picture comes out small and keeps what can be seen through, a small one is not blown up", async () => {
  const large = await look(await plain(2000, 1000, { alpha: 0 }).composite([{ input: await plain(600, 600).png().toBuffer() }]).png().toBuffer());
  assert.deepEqual([large.format, large.width, large.height, large.hasAlpha], ["webp", 256, 128, true]);
  assert.equal(large.corner[3], 0);
  assert.equal(large.middle[3], 255);
  const tiny = await look(await plain(48, 40).jpeg().toBuffer());
  assert.deepEqual([tiny.format, tiny.width, tiny.height], ["webp", 48, 40]);
});

test("a photo that says how it was held stands upright, and says nothing about its maker any more", async () => {
  const photo = await look(await plain(400, 200).withExif({ IFD0: { Copyright: "somebody", Orientation: "6" } }).withMetadata({ orientation: 6 }).jpeg().toBuffer());
  assert.deepEqual([photo.width, photo.height, photo.exif], [128, 256, undefined]);
});

test("one that moves goes on moving, as fast as before", async () => {
  const frames = await Promise.all([RED, { r: 0, g: 200, b: 0 }, { r: 0, g: 0, b: 200 }].map((colour) => plain(300, 300, colour).png().toBuffer()));
  const gif = await sharp(frames, { join: { animated: true } }).gif({ delay: [100, 200, 300], loop: 0 }).toBuffer();
  const moving = await look(gif);
  assert.deepEqual([moving.format, moving.width, moving.height, moving.pages, moving.delay, moving.loop], ["webp", 256, 256, 3, [100, 200, 300], 0]);
});

test("an SVG is drawn by us, as large as any other, and leaves as a png", async () => {
  const logo = await look(svg('<circle cx="12" cy="12" r="10" fill="#c21d28"/>'));
  assert.deepEqual([logo.format, logo.width, logo.height, logo.corner[3], logo.middle], ["png", 256, 256, 0, [194, 29, 40, 255]]);
  // Black on nothing would not be seen on our pages.
  const dark = await look(svg('<circle cx="12" cy="12" r="6"/>'));
  assert.deepEqual([dark.middle, dark.corner], [[0, 0, 0, 255], [255, 255, 255, 255]]);
});

test("nothing that an SVG names outside of itself is looked for, neither on the internet nor on our disk", async () => {
  let asked = 0;
  const picture = await plain(24, 24).png().toBuffer();
  const server = createServer((_, answer) => (asked++, answer.writeHead(200, { "content-type": "image/png" }).end(picture))).listen(0, "127.0.0.1");
  await new Promise((ready) => server.once("listening", ready));
  const file = join(folder, "secret.png");
  writeFileSync(file, picture);
  const web = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a`;
  try {
    for (const address of [`${web}.png`, pathToFileURL(file).href, file, "secret.png"]) {
      const { middle } = await look(svg(`<style>@import url("${web}.css");</style><rect width="24" height="24" fill="#fff"/><image href="${address}" xlink:href="${address}" width="24" height="24"/><use href="${web}.svg#a"/>`));
      assert.deepEqual(middle, [255, 255, 255, 255], address);
    }
    assert.equal(asked, 0);
  } finally {
    server.close();
  }
  // What it brings along itself is drawn.
  assert.deepEqual((await look(svg(`<image href="data:image/png;base64,${picture.toString("base64")}" width="24" height="24"/>`))).middle, [194, 29, 40, 255]);
});

test("what is no picture, is broken or is far too large is none", async () => {
  const whole = await sharp({ create: { width: 400, height: 400, channels: 3, background: RED, noise: { type: "gaussian", mean: 128, sigma: 30 } } }).png().toBuffer();
  const huge = await sharp({ create: { width: 12_000, height: 12_000, channels: 3, background: RED } }).png({ palette: true }).toBuffer();
  const none = { page: "<!doctype html><svg/>", words: '{"image":1}', nothing: "", entities: '<!DOCTYPE svg [<!ENTITY a "b">]><svg xmlns="http://www.w3.org/2000/svg">&a;</svg>', open: '<svg xmlns="http://www.w3.org/2000/svg"><g>' };
  for (const [name, text] of Object.entries(none)) assert.equal(await small(new TextEncoder().encode(text)), null, name);
  assert.equal(await small(whole.subarray(0, whole.length / 2)), null, "half of a file");
  assert.equal(await small(await sharp(whole).tiff().toBuffer()), null, "a kind that no browser shows");
  assert.equal(await small(huge), null, "144 million pixels");
});
