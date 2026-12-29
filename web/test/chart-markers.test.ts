import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  drawMarkerGlyph,
  getMarkerStyle,
  MARKER_GLYPH_ROLES,
  MARKER_PALETTE,
  MARKER_STEM_COLORS,
  type BubbleMarkRole,
} from "../src/components/market/chart/marker-glyphs.ts";
import {
  groupMarks,
  MAX_STACK_PER_SIDE,
  MarkersPrimitive,
  ROLE_PRIORITY,
  type BubbleMark,
} from "../src/components/market/chart/markers-primitive.ts";

const ALL_ROLES: readonly BubbleMarkRole[] = ["dev", "mine", "sniper", "bundler", "whale"];
const FORBIDDEN_LEGACY_HEXES = ["#9a3412", "#b45309", "#92400e", "#0f766e"] as const;
const POLARITY_STYLE_KEYS = ["fill", "hoverFill", "ring", "hoverRing"] as const;

type Rgb = { r: number; g: number; b: number };

/** Parses #rgb, #rgba, #rrggbb, #rrggbbaa, rgb(...), and rgba(...) CSS colors into 0..255 RGB channels. */
function parseColorRgb(color: string, label: string): Rgb {
  const trimmed = color.trim();
  const hexMatch = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(trimmed);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3 || hex.length === 4) {
      return {
        r: Number.parseInt(hex[0] + hex[0], 16),
        g: Number.parseInt(hex[1] + hex[1], 16),
        b: Number.parseInt(hex[2] + hex[2], 16),
      };
    }
    return {
      r: Number.parseInt(hex.slice(0, 2), 16),
      g: Number.parseInt(hex.slice(2, 4), 16),
      b: Number.parseInt(hex.slice(4, 6), 16),
    };
  }

  const rgbMatch =
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*(?:,\s*|\s+)(\d+(?:\.\d+)?)\s*(?:,\s*|\s+)(\d+(?:\.\d+)?)(?:\s*(?:,|\/)\s*[\d.]+%?)?\s*\)$/i.exec(
      trimmed,
    );
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    assert.ok(
      r >= 0 && r <= 255 && g >= 0 && g <= 255 && b >= 0 && b <= 255,
      `${label} has out-of-range RGB channels: "${color}"`,
    );
    return { r, g, b };
  }

  assert.fail(`${label} must be a valid hex or rgb/rgba color, got "${color}"`);
}

function assertGreenDominant(color: string, label: string): void {
  const { r, g, b } = parseColorRgb(color, label);
  assert.ok(
    g > r && g > b,
    `${label} ("${color}" -> rgb(${r}, ${g}, ${b})) must be strictly green-dominant (g > r && g > b)`,
  );
}

function assertRedDominant(color: string, label: string): void {
  const { r, g, b } = parseColorRgb(color, label);
  assert.ok(
    r > g && r > b,
    `${label} ("${color}" -> rgb(${r}, ${g}, ${b})) must be strictly red-dominant (r > g && r > b)`,
  );
}

type RecordedMethod =
  | "save"
  | "restore"
  | "translate"
  | "scale"
  | "rotate"
  | "transform"
  | "setTransform"
  | "resetTransform"
  | "beginPath"
  | "moveTo"
  | "lineTo"
  | "bezierCurveTo"
  | "quadraticCurveTo"
  | "arc"
  | "arcTo"
  | "ellipse"
  | "rect"
  | "roundRect"
  | "closePath"
  | "clip"
  | "fill"
  | "stroke"
  | "fillRect"
  | "strokeRect"
  | "clearRect"
  | "fillText"
  | "strokeText"
  | "setLineDash"
  | "createLinearGradient"
  | "createRadialGradient"
  | "createConicGradient";

function createMockCanvasContext() {
  const counts: Record<RecordedMethod, number> = {
    save: 0,
    restore: 0,
    translate: 0,
    scale: 0,
    rotate: 0,
    transform: 0,
    setTransform: 0,
    resetTransform: 0,
    beginPath: 0,
    moveTo: 0,
    lineTo: 0,
    bezierCurveTo: 0,
    quadraticCurveTo: 0,
    arc: 0,
    arcTo: 0,
    ellipse: 0,
    rect: 0,
    roundRect: 0,
    closePath: 0,
    clip: 0,
    fill: 0,
    stroke: 0,
    fillRect: 0,
    strokeRect: 0,
    clearRect: 0,
    fillText: 0,
    strokeText: 0,
    setLineDash: 0,
    createLinearGradient: 0,
    createRadialGradient: 0,
    createConicGradient: 0,
  };

  let stackDepth = 0;
  let minStackDepth = 0;
  let lineDash: number[] = [];
  const nonFiniteCalls: Array<{ method: RecordedMethod; args: unknown[] }> = [];

  const checkNumericArgs = (method: RecordedMethod, args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg === "number" && !Number.isFinite(arg)) {
        nonFiniteCalls.push({ method, args });
        return;
      }
      if (Array.isArray(arg)) {
        for (const item of arg) {
          if (typeof item === "number" && !Number.isFinite(item)) {
            nonFiniteCalls.push({ method, args });
            return;
          }
        }
      }
    }
  };

  const record = (method: RecordedMethod, args: unknown[], validateNumeric = false) => {
    counts[method] += 1;
    if (validateNumeric) checkNumericArgs(method, args);
  };

  const mock = {
    fillStyle: "#000000",
    strokeStyle: "#000000",
    lineWidth: 1,
    lineCap: "butt" as CanvasLineCap,
    lineJoin: "miter" as CanvasLineJoin,
    miterLimit: 10,
    globalAlpha: 1,
    globalCompositeOperation: "source-over" as GlobalCompositeOperation,
    font: "10px sans-serif",
    textAlign: "start" as CanvasTextAlign,
    textBaseline: "alphabetic" as CanvasTextBaseline,
    shadowColor: "rgba(0, 0, 0, 0)",
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    lineDashOffset: 0,

    save() {
      record("save", []);
      stackDepth += 1;
    },
    restore() {
      record("restore", []);
      stackDepth -= 1;
      if (stackDepth < minStackDepth) minStackDepth = stackDepth;
    },
    translate(...args: unknown[]) {
      record("translate", args, true);
    },
    scale(...args: unknown[]) {
      record("scale", args, true);
    },
    rotate(...args: unknown[]) {
      record("rotate", args, true);
    },
    transform(...args: unknown[]) {
      record("transform", args, true);
    },
    setTransform(...args: unknown[]) {
      record("setTransform", args, true);
    },
    resetTransform() {
      record("resetTransform", []);
    },
    beginPath() {
      record("beginPath", []);
    },
    moveTo(...args: unknown[]) {
      record("moveTo", args, true);
    },
    lineTo(...args: unknown[]) {
      record("lineTo", args, true);
    },
    bezierCurveTo(...args: unknown[]) {
      record("bezierCurveTo", args, true);
    },
    quadraticCurveTo(...args: unknown[]) {
      record("quadraticCurveTo", args, true);
    },
    arc(...args: unknown[]) {
      record("arc", args, true);
    },
    arcTo(...args: unknown[]) {
      record("arcTo", args, true);
    },
    ellipse(...args: unknown[]) {
      record("ellipse", args, true);
    },
    rect(...args: unknown[]) {
      record("rect", args, true);
    },
    roundRect(...args: unknown[]) {
      record("roundRect", args, true);
    },
    closePath() {
      record("closePath", []);
    },
    clip(...args: unknown[]) {
      record("clip", args);
    },
    fill(...args: unknown[]) {
      record("fill", args);
    },
    stroke(...args: unknown[]) {
      record("stroke", args);
    },
    fillRect(...args: unknown[]) {
      record("fillRect", args, true);
    },
    strokeRect(...args: unknown[]) {
      record("strokeRect", args, true);
    },
    clearRect(...args: unknown[]) {
      record("clearRect", args, true);
    },
    fillText(...args: unknown[]) {
      record("fillText", args);
    },
    strokeText(...args: unknown[]) {
      record("strokeText", args);
    },
    setLineDash(segments: number[]) {
      record("setLineDash", [segments], true);
      lineDash = [...segments];
    },
    getLineDash() {
      return [...lineDash];
    },
    createLinearGradient(...args: unknown[]) {
      record("createLinearGradient", args, true);
      return { addColorStop() {} };
    },
    createRadialGradient(...args: unknown[]) {
      record("createRadialGradient", args, true);
      return { addColorStop() {} };
    },
    createConicGradient(...args: unknown[]) {
      record("createConicGradient", args, true);
      return { addColorStop() {} };
    },
    measureText(text: string) {
      return {
        width: text.length * 6,
        actualBoundingBoxAscent: 6,
        actualBoundingBoxDescent: 1,
      };
    },
  };

  return {
    ctx: mock as unknown as CanvasRenderingContext2D,
    counts,
    nonFiniteCalls,
    getStackDepth: () => stackDepth,
    getMinStackDepth: () => minStackDepth,
  };
}

/** Strips line and block comments while preserving string and template literals. */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const cur = source[i];
        out += cur;
        if (cur === "\\" && i + 1 < source.length) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (cur === quote) break;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/** Walks from an opening delimiter (`(`, `{`, `[`) to its matching closing delimiter, respecting quotes. */
function findMatchingDelimiter(source: string, openIdx: number, openChar: string, closeChar: string): number {
  let depth = 0;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === quote) break;
        i += 1;
      }
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Extracts the `{ ... }` body of a named function declaration, arrow const, or method from comment-stripped TS source. */
function extractFunctionBody(strippedSource: string, fnName: string): string {
  const pattern = new RegExp(
    `\\b(?:function\\s+${fnName}|(?:const|let)\\s+${fnName}\\s*=|(?:private|protected|public)?\\s*${fnName})\\s*\\(`,
    "g",
  );

  for (let match = pattern.exec(strippedSource); match !== null; match = pattern.exec(strippedSource)) {
    const openParenIdx = strippedSource.indexOf("(", match.index);
    const closeParenIdx = findMatchingDelimiter(strippedSource, openParenIdx, "(", ")");
    if (closeParenIdx === -1) continue;

    let cursor = closeParenIdx + 1;
    while (cursor < strippedSource.length && /\s/.test(strippedSource[cursor])) cursor += 1;

    // Skip optional TypeScript return type annotation (`: void` or `: { halfW: number; halfH: number }`).
    if (strippedSource[cursor] === ":") {
      cursor += 1;
      while (cursor < strippedSource.length) {
        while (cursor < strippedSource.length && /\s/.test(strippedSource[cursor])) cursor += 1;
        if (strippedSource[cursor] === "{" ) {
          const closeBrace = findMatchingDelimiter(strippedSource, cursor, "{", "}");
          if (closeBrace === -1) break;
          let afterBrace = closeBrace + 1;
          while (afterBrace < strippedSource.length && /\s/.test(strippedSource[afterBrace])) afterBrace += 1;
          // If another `{` or `=>` follows, the first `{ ... }` was an inline object return type.
          if (strippedSource[afterBrace] === "{" || strippedSource.slice(afterBrace, afterBrace + 2) === "=>") {
            cursor = afterBrace;
            continue;
          }
          return strippedSource.slice(cursor, closeBrace + 1);
        }
        if (strippedSource.slice(cursor, cursor + 2) === "=>") {
          break;
        }
        cursor += 1;
      }
    }

    if (strippedSource.slice(cursor, cursor + 2) === "=>") {
      cursor += 2;
      while (cursor < strippedSource.length && /\s/.test(strippedSource[cursor])) cursor += 1;
    }

    if (strippedSource[cursor] === "{") {
      const closeBrace = findMatchingDelimiter(strippedSource, cursor, "{", "}");
      if (closeBrace !== -1) {
        return strippedSource.slice(cursor, closeBrace + 1);
      }
    }
  }

  assert.fail(`Could not locate function body for "${fnName}"`);
}

/** Extracts the top-level `[ ... ]` array literal assigned to `const <name>` from comment-stripped TS source. */
function extractConstArrayLiteral(strippedSource: string, constName: string): string {
  const match = new RegExp(`\\bconst\\s+${constName}\\b`).exec(strippedSource);
  assert.ok(match, `Could not locate "const ${constName}"`);

  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let eqIdx = -1;

  for (let i = match.index + match[0].length; i < strippedSource.length; i += 1) {
    const ch = strippedSource[i];
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth -= 1;
    else if (
      ch === "=" &&
      braceDepth === 0 &&
      bracketDepth === 0 &&
      parenDepth === 0 &&
      strippedSource[i + 1] !== ">" &&
      strippedSource[i + 1] !== "="
    ) {
      eqIdx = i;
      break;
    }
  }

  assert.ok(eqIdx !== -1, `Could not locate assignment "=" for "${constName}"`);
  const openBracket = strippedSource.indexOf("[", eqIdx + 1);
  assert.ok(openBracket !== -1, `Could not locate opening "[" for "${constName}"`);
  const closeBracket = findMatchingDelimiter(strippedSource, openBracket, "[", "]");
  assert.ok(closeBracket !== -1, `Could not locate closing "]" for "${constName}"`);
  return strippedSource.slice(openBracket, closeBracket + 1);
}

function makeMark(overrides: Partial<BubbleMark> = {}): BubbleMark {
  return {
    time: 1_730_000_000,
    low: 0.001,
    high: 0.002,
    close: 0.0015,
    buy: true,
    role: "whale",
    usd: 1500,
    count: 1,
    label: "",
    at: 1_730_000_000_500,
    ...overrides,
  };
}

describe("universal Buy = Green / Sell = Red marker polarity", () => {
  test("MARKER_GLYPH_ROLES covers all 5 roles and getMarkerStyle matches MARKER_PALETTE", () => {
    assert.equal(MARKER_GLYPH_ROLES.length, ALL_ROLES.length);
    assert.deepEqual(new Set(MARKER_GLYPH_ROLES), new Set(ALL_ROLES));

    for (const role of MARKER_GLYPH_ROLES) {
      const buyStyle = getMarkerStyle(role, true);
      const sellStyle = getMarkerStyle(role, false);
      assert.deepEqual(buyStyle, MARKER_PALETTE[role].buy, `getMarkerStyle(${role}, true) mismatch`);
      assert.deepEqual(sellStyle, MARKER_PALETTE[role].sell, `getMarkerStyle(${role}, false) mismatch`);

      for (const [side, style] of [
        ["buy", buyStyle],
        ["sell", sellStyle],
      ] as const) {
        assert.ok(
          Number.isFinite(style.ringWidth) && style.ringWidth > 0,
          `${role}.${side}.ringWidth must be positive and finite`,
        );
        for (const key of ["iconPrimary", "iconSecondary", "iconShade", "seam"] as const) {
          assert.ok(
            typeof style[key] === "string" && style[key].trim().length > 0,
            `${role}.${side}.${key} must be a non-empty color string`,
          );
        }
      }
    }
  });

  test("every role enforces strict green dominance on Buy and strict red dominance on Sell", () => {
    for (const role of MARKER_GLYPH_ROLES) {
      const buyStyle = MARKER_PALETTE[role].buy;
      const sellStyle = MARKER_PALETTE[role].sell;

      for (const key of POLARITY_STYLE_KEYS) {
        assertGreenDominant(buyStyle[key], `MARKER_PALETTE.${role}.buy.${key}`);
        assertRedDominant(sellStyle[key], `MARKER_PALETTE.${role}.sell.${key}`);
      }
    }
  });

  test("MARKER_PALETTE contains none of the legacy muddy brown, orange, or teal hexes", () => {
    const serialized = JSON.stringify(MARKER_PALETTE).toLowerCase();
    for (const forbidden of FORBIDDEN_LEGACY_HEXES) {
      assert.equal(
        serialized.includes(forbidden),
        false,
        `MARKER_PALETTE must not contain legacy muddy hex ${forbidden}`,
      );
    }

    for (const role of MARKER_GLYPH_ROLES) {
      for (const side of ["buy", "sell"] as const) {
        const style = MARKER_PALETTE[role][side];
        for (const [prop, value] of Object.entries(style)) {
          if (typeof value !== "string") continue;
          const lower = value.toLowerCase();
          for (const forbidden of FORBIDDEN_LEGACY_HEXES) {
            assert.equal(
              lower.includes(forbidden),
              false,
              `MARKER_PALETTE.${role}.${side}.${prop} must not contain legacy hex ${forbidden}`,
            );
          }
        }
      }
    }
  });

  test("mine role includes a crisp outerAccentRing on both Buy and Sell", () => {
    for (const buy of [true, false]) {
      const side = buy ? "buy" : "sell";
      const style = getMarkerStyle("mine", buy);
      assert.ok(
        typeof style.outerAccentRing === "string" && style.outerAccentRing.trim().length > 0,
        `mine.${side}.outerAccentRing must be a non-empty accent color`,
      );
      parseColorRgb(style.outerAccentRing, `mine.${side}.outerAccentRing`);
    }
  });

  test("MARKER_STEM_COLORS enforces green dominance on Buy and red dominance on Sell", () => {
    assertGreenDominant(MARKER_STEM_COLORS.buy, "MARKER_STEM_COLORS.buy");
    assertGreenDominant(MARKER_STEM_COLORS.buyHover, "MARKER_STEM_COLORS.buyHover");
    assertRedDominant(MARKER_STEM_COLORS.sell, "MARKER_STEM_COLORS.sell");
    assertRedDominant(MARKER_STEM_COLORS.sellHover, "MARKER_STEM_COLORS.sellHover");
  });
});

describe("pure vector Canvas2D glyph rendering", () => {
  test("drawMarkerGlyph renders balanced pure vector geometry with zero text calls for all roles and sides", () => {
    for (const role of MARKER_GLYPH_ROLES) {
      for (const buy of [true, false]) {
        const side = buy ? "buy" : "sell";
        const mock = createMockCanvasContext();

        drawMarkerGlyph(mock.ctx, role, 100, 100, 16, buy);

        assert.equal(
          mock.counts.save,
          mock.counts.restore,
          `${role}.${side} must balance ctx.save() (${mock.counts.save}) and ctx.restore() (${mock.counts.restore})`,
        );
        assert.equal(mock.getStackDepth(), 0, `${role}.${side} canvas stack depth must return to 0`);
        assert.ok(mock.getMinStackDepth() >= 0, `${role}.${side} must never call restore() past stack base`);

        const paintCalls = mock.counts.fill + mock.counts.stroke;
        assert.ok(paintCalls > 0, `${role}.${side} must issue at least one fill() or stroke() call`);

        const geometryCalls =
          mock.counts.moveTo +
          mock.counts.lineTo +
          mock.counts.bezierCurveTo +
          mock.counts.quadraticCurveTo +
          mock.counts.arc +
          mock.counts.arcTo +
          mock.counts.ellipse +
          mock.counts.rect +
          mock.counts.roundRect;
        assert.ok(geometryCalls > 0, `${role}.${side} must emit vector path primitives`);

        assert.equal(mock.counts.fillText, 0, `${role}.${side} must never call fillText() inside marker glyphs`);
        assert.equal(mock.counts.strokeText, 0, `${role}.${side} must never call strokeText() inside marker glyphs`);
        assert.deepEqual(
          mock.nonFiniteCalls,
          [],
          `${role}.${side} must only pass finite numeric coordinates to Canvas2D`,
        );
      }
    }
  });

  test("drawMarkerGlyph remains balanced and text-free across tight and roomy badge sizes", () => {
    for (const size of [10, 16, 24]) {
      for (const role of MARKER_GLYPH_ROLES) {
        for (const buy of [true, false]) {
          const mock = createMockCanvasContext();
          drawMarkerGlyph(mock.ctx, role, 64, 92, size, buy);

          assert.equal(mock.counts.save, mock.counts.restore, `${role}@${size} unbalanced save/restore`);
          assert.ok(mock.counts.fill + mock.counts.stroke > 0, `${role}@${size} emitted no paint calls`);
          assert.equal(mock.counts.fillText, 0, `${role}@${size} called fillText`);
          assert.equal(mock.counts.strokeText, 0, `${role}@${size} called strokeText`);
          assert.deepEqual(mock.nonFiniteCalls, [], `${role}@${size} produced non-finite canvas coordinates`);
        }
      }
    }
  });
});

describe("source-level anti-regression guards", () => {
  test("markers-primitive.ts imports and invokes drawMarkerGlyph and restricts fillText strictly to drawOverflowChip", () => {
    const rawSource = readFileSync(
      new URL("../src/components/market/chart/markers-primitive.ts", import.meta.url),
      "utf8",
    );
    const source = stripComments(rawSource);

    assert.match(
      source,
      /import\s*\{[^}]*\bdrawMarkerGlyph\b[^}]*\}\s*from\s*["']\.\/marker-glyphs(?:\.ts)?["']/,
      "markers-primitive.ts must import drawMarkerGlyph from ./marker-glyphs",
    );

    const drawBubbleBody = extractFunctionBody(source, "drawBubble");
    assert.match(drawBubbleBody, /\bdrawMarkerGlyph\s*\(/, "drawBubble must invoke drawMarkerGlyph(...)");
    assert.doesNotMatch(drawBubbleBody, /\bfillText\s*\(/, "drawBubble must not invoke fillText(...)");
    assert.doesNotMatch(drawBubbleBody, /\bstrokeText\s*\(/, "drawBubble must not invoke strokeText(...)");

    const drawOverflowChipBody = extractFunctionBody(source, "drawOverflowChip");
    const overflowFillTextMatches = drawOverflowChipBody.match(/\bfillText\s*\(/g) ?? [];
    assert.ok(overflowFillTextMatches.length >= 1, "drawOverflowChip must render +N via fillText(...)");

    const allFillTextMatches = source.match(/\bfillText\s*\(/g) ?? [];
    assert.equal(
      allFillTextMatches.length,
      overflowFillTextMatches.length,
      "Only drawOverflowChip may invoke fillText(...) in markers-primitive.ts",
    );
    assert.doesNotMatch(source, /\bstrokeText\s*\(/, "markers-primitive.ts must not invoke strokeText(...)");
  });

  test("Bar.tsx MARK_ROWS does not contain legacy text badge keys DB / DS, SB / SS, or BND", () => {
    const rawSource = readFileSync(
      new URL("../src/components/market/chart/Bar.tsx", import.meta.url),
      "utf8",
    );
    const source = stripComments(rawSource);
    const markRowsBlock = extractConstArrayLiteral(source, "MARK_ROWS");

    for (const legacyKey of ["DB / DS", "SB / SS", "BND"]) {
      assert.equal(
        markRowsBlock.includes(legacyKey),
        false,
        `Bar.tsx MARK_ROWS must not contain legacy text badge key "${legacyKey}"`,
      );
    }
    assert.doesNotMatch(
      source,
      /["'](?:DB\s*\/\s*DS|SB\s*\/\s*SS|BND)["']/,
      "Bar.tsx must not reintroduce legacy text badge keys",
    );
  });

  test("Legend.tsx does not color Snipers yellow/amber or Bundlers orange", () => {
    const rawSource = readFileSync(
      new URL("../src/components/market/chart/Legend.tsx", import.meta.url),
      "utf8",
    );
    const source = stripComments(rawSource);

    assert.match(source, /Snipers/, "Legend.tsx should retain Snipers flow readout");
    assert.match(source, /Bundlers/, "Legend.tsx should retain Bundlers flow readout");

    assert.doesNotMatch(source, /#fde68a/i, "Legend.tsx must not use yellow #fde68a for Snipers");
    assert.doesNotMatch(source, /#f59e0b/i, "Legend.tsx must not use amber #f59e0b for Snipers");
    assert.doesNotMatch(source, /#fb923c/i, "Legend.tsx must not use orange #fb923c for Bundlers");
  });
});

describe("grouping, role priority, and stack cap invariants", () => {
  test("exports MAX_STACK_PER_SIDE = 3, strict ROLE_PRIORITY ordering, and MarkersPrimitive", () => {
    assert.equal(MAX_STACK_PER_SIDE, 3);
    assert.ok(ROLE_PRIORITY.mine < ROLE_PRIORITY.dev, "mine must outrank dev");
    assert.ok(ROLE_PRIORITY.dev < ROLE_PRIORITY.sniper, "dev must outrank sniper");
    assert.ok(ROLE_PRIORITY.sniper < ROLE_PRIORITY.bundler, "sniper must outrank bundler");
    assert.ok(ROLE_PRIORITY.bundler < ROLE_PRIORITY.whale, "bundler must outrank whale");

    assert.equal(typeof MarkersPrimitive, "function");
    const primitive = new MarkersPrimitive();
    assert.equal(primitive.hitTest(50, 50), null);
  });

  test("groupMarks caps 5 roles on the same candle and side to MAX_STACK_PER_SIDE in mine > dev > sniper order", () => {
    const candleTime = 1_730_000_000;
    const shiftSec = 3600;

    for (const buy of [true, false]) {
      // Deliberately provide reverse priority order and larger USD on lower-priority roles
      // to verify ROLE_PRIORITY strictly governs stack ordering.
      const marks: BubbleMark[] = [
        makeMark({ time: candleTime, buy, role: "whale", usd: 25_000 }),
        makeMark({ time: candleTime, buy, role: "bundler", usd: 15_000 }),
        makeMark({ time: candleTime, buy, role: "sniper", usd: 5_000 }),
        makeMark({ time: candleTime, buy, role: "dev", usd: 2_000 }),
        makeMark({ time: candleTime, buy, role: "mine", usd: 150 }),
      ];

      const groups = groupMarks(marks, shiftSec);
      assert.equal(groups.length, 1);

      const [group] = groups;
      assert.equal(group.time, candleTime);
      assert.equal(group.shiftedTime, candleTime + shiftSec);
      assert.equal(group.buy, buy);
      assert.equal(group.visible.length, MAX_STACK_PER_SIDE);
      assert.equal(group.extraCount, 2);
      assert.deepEqual(
        group.visible.map((m) => m.role),
        ["mine", "dev", "sniper"],
      );
    }
  });

  test("groupMarks separates Buy and Sell marks on the same candle with low and high anchors", () => {
    const candleTime = 1_730_000_060;
    const low = 0.0012;
    const high = 0.0029;
    const close = 0.0021;

    const marks: BubbleMark[] = [
      makeMark({ time: candleTime, low, high, close, buy: false, role: "dev", usd: 3200 }),
      makeMark({ time: candleTime, low, high, close, buy: true, role: "mine", usd: 450 }),
    ];

    const groups = groupMarks(marks, 0);
    assert.equal(groups.length, 2);

    const buyGroup = groups.find((g) => g.buy);
    const sellGroup = groups.find((g) => !g.buy);

    assert.ok(buyGroup, "expected a Buy group on the candle");
    assert.ok(sellGroup, "expected a Sell group on the candle");

    assert.equal(buyGroup.time, candleTime);
    assert.equal(buyGroup.anchorPrice, low);
    assert.equal(buyGroup.visible.length, 1);
    assert.equal(buyGroup.visible[0].role, "mine");
    assert.equal(buyGroup.extraCount, 0);

    assert.equal(sellGroup.time, candleTime);
    assert.equal(sellGroup.anchorPrice, high);
    assert.equal(sellGroup.visible.length, 1);
    assert.equal(sellGroup.visible[0].role, "dev");
    assert.equal(sellGroup.extraCount, 0);
  });

  test("groupMarks handles empty inputs and skips marks with non-finite timestamps", () => {
    assert.deepEqual(groupMarks([], 0), []);
    assert.deepEqual(groupMarks([makeMark({ time: Number.NaN })], 0), []);
  });
});
