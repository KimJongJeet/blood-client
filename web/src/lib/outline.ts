// Where the letters of the headline stand on their line: blood runs down from there.

/** The feet of an element's letters, relative to `frame`: the middle of every stem that reaches the line, and the line. */
export function feetOf(element: HTMLElement, frame: HTMLElement): [x: number, y: number][] {
  const box = frame.getBoundingClientRect();
  const style = getComputedStyle(element);
  const size = Number.parseFloat(style.fontSize);
  const pen = new OffscreenCanvas(Math.ceil(size * 1.6), Math.ceil(size * 1.4)).getContext("2d", { willReadFrequently: true });
  if (!pen || !element.offsetParent) return [];
  pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const rise = pen.measureText("H").fontBoundingBoxAscent;
  const [left, line] = [Math.ceil(size * 0.2), Math.ceil(size)];
  const { width } = pen.canvas;

  const feet: [number, number][] = [];
  const range = document.createRange();
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const value = text.nodeValue ?? "";
    for (let i = 0; i < value.length; i++) {
      if (!value[i].trim()) continue;
      range.setStart(text, i);
      range.setEnd(text, i + 1);
      const at = range.getBoundingClientRect();
      pen.clearRect(0, 0, width, pen.canvas.height);
      pen.fillText(value[i], left, line);
      // A row of pixels just above the line shows where the letter touches it.
      const row = pen.getImageData(0, line - 2, width, 1).data;
      for (let x = 0, from = -1; x <= width; x++) {
        const solid = x < width && row[x * 4 + 3] > 127;
        if (solid && from < 0) from = x;
        if (!solid && from >= 0) {
          if (x - from > size * 0.06) feet.push([at.left - box.left + (from + x) / 2 - left, at.top - box.top + rise]);
          from = -1;
        }
      }
    }
  }
  return feet;
}
