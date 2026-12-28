import type { IPanePrimitive, IPanePrimitivePaneView, PaneAttachedParameter, Time } from "lightweight-charts";

/** One step lighter than the ground. */
const INK = "#141416";
/** How many pixels high the letters are drawn before they are enlarged. */
const HIGH = 15;

/** The coin's ticker in large pixels behind the candles. */
export class Ticker implements IPanePrimitive<Time> {
  private picture: OffscreenCanvas | null = null;
  private update = () => {};
  private readonly views: IPanePrimitivePaneView[];

  constructor(private readonly family: string) {
    this.views = [{
      zOrder: () => "bottom",
      renderer: () => ({
        draw: (target) => target.useMediaCoordinateSpace(({ context, mediaSize: { width, height } }) => {
          const picture = this.picture;
          if (!picture) return;
          const pixel = Math.floor(Math.min((width * 0.72) / picture.width, (height * 0.42) / picture.height, 14));
          if (pixel < 3) return;
          context.save();
          context.imageSmoothingEnabled = false;
          context.drawImage(picture, Math.round((width - picture.width * pixel) / 2), Math.round((height * 0.86 - picture.height * pixel) / 2), picture.width * pixel, picture.height * pixel);
          context.restore();
        }),
      }),
    }];
  }

  attached({ requestUpdate }: PaneAttachedParameter<Time>) {
    this.update = requestUpdate;
  }

  detached() {
    this.update = () => {};
  }

  paneViews() {
    return this.views;
  }

  write(text: string) {
    this.picture = this.pixels(text);
    this.update();
  }

  /** The letters drawn small, every pixel either there or not. */
  private pixels(text: string): OffscreenCanvas | null {
    const font = `800 ${HIGH}px ${this.family}`;
    const ruler = new OffscreenCanvas(1, 1).getContext("2d");
    if (!text || !ruler) return null;
    ruler.font = font;
    const canvas = new OffscreenCanvas(Math.ceil(ruler.measureText(text).width) + 2, HIGH + 4);
    const pen = canvas.getContext("2d", { willReadFrequently: true });
    if (!pen) return null;
    pen.font = font;
    pen.fillStyle = INK;
    pen.fillText(text, 1, HIGH);
    const image = pen.getImageData(0, 0, canvas.width, canvas.height);
    const [red, green, blue] = [1, 3, 5].map((i) => parseInt(INK.slice(i, i + 2), 16));
    for (let i = 0; i < image.data.length; i += 4) image.data.set([red, green, blue, image.data[i + 3] > 110 ? 255 : 0], i);
    pen.putImageData(image, 0, 0);
    return canvas;
  }
}
