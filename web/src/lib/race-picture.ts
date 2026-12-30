// The end of a race as a picture to keep and to post: 1600 by 900, painted anew, so that it is the same from every screen.

import logo from "@/assets/logobloodclient.png";
import { Panorama } from "./panorama";
import { Field } from "./pixels";
import { Regatta } from "./regatta";

const [WIDE, HIGH, DOT] = [320, 180, 5];
const PLACE = { words: { left: 16, top: 16, right: 150, bottom: 70 }, room: { left: 160, top: 16, right: 302, bottom: 164 }, phone: false };

/** What the visitor's own clock said. `lead` is in milliseconds and below zero when the other one was earlier. */
export type Result = { lead: number; other: string; many: number; at: Date };

export async function racePicture({ lead, other, many, at }: Result): Promise<Blob | null> {
  const [night, sea, field] = [new Panorama(), new Regatta(), new Field(WIDE, HIGH)];
  night.build(field, sea, PLACE);
  sea.stand(1, lead);
  sea.land();
  for (let t = 0; t < 4; t += 0.05) night.paint(field, t, sea);

  const small = Object.assign(document.createElement("canvas"), { width: WIDE, height: HIGH });
  const ground = small.getContext("2d")!;
  field.show(ground, ground.createImageData(WIDE, HIGH));
  const canvas = Object.assign(document.createElement("canvas"), { width: WIDE * DOT, height: HIGH * DOT });
  const context = canvas.getContext("2d")!;
  context.imageSmoothingEnabled = false;
  context.drawImage(small, 0, 0, canvas.width, canvas.height);

  const fonts = getComputedStyle(document.documentElement);
  const [large, plain] = [fonts.getPropertyValue("--font-headline"), fonts.getPropertyValue("--font-text")];
  const write = (text: string, x: number, y: number, size: number, font: string, weight: number, ink = "#ffffff", align: CanvasTextAlign = "left") => {
    context.font = `${weight} ${size}px ${font}`;
    context.fillStyle = ink;
    context.textAlign = align;
    context.fillText(text, x, y);
  };
  const right = PLACE.room.right * DOT;
  context.letterSpacing = "-6px";
  write(`${Math.round(Math.abs(lead)).toLocaleString("en-US")} ms`, right, 226, 188, large, 750, "#ffffff", "right");
  context.letterSpacing = "-0.5px";
  write(`${lead >= 0 ? "ahead of" : "behind"} ${other}`, right, 296, 46, plain, 600, "#ffffff", "right");
  const mark = await fetch(logo.src).then((file) => file.blob()).then(createImageBitmap).catch(() => null);
  context.imageSmoothingEnabled = true;
  if (mark) context.drawImage(mark, 80, 82, (118 * mark.width) / mark.height, 118);
  write("Blood Client", 186, 162, 66, large, 700);
  write("bloodclient.app/race", 80, 254, 34, plain, 600);
  write(`${many} transactions, ${at.toISOString().slice(0, 16).replace("T", " ")} UTC`, 80, 304, 30, plain, 500, "rgba(255,255,255,0.75)");
  return new Promise((done) => canvas.toBlob(done, "image/png"));
}
