export type BubbleMarkRole = "dev" | "mine" | "sniper" | "bundler" | "whale";

export const MARKER_GLYPH_ROLES: readonly BubbleMarkRole[] = [
  "dev",
  "mine",
  "sniper",
  "bundler",
  "whale",
];

export type MarkerVisualStyle = {
  fill: string;
  hoverFill: string;
  ring: string;
  hoverRing: string;
  ringWidth: number;
  outerAccentRing?: string;
  iconPrimary: string;
  iconSecondary: string;
  iconShade: string;
  seam: string;
};

/**
 * Universal Buy = Emerald Green / Sell = Crimson Red medallion palette tuned for
 * Blood's #0a0a0c obsidian canvas. Every Buy tone has a strictly dominant green
 * channel and every Sell tone has a strictly dominant red channel.
 *
 * `mine` adds a crisp bone-white `outerAccentRing` so the user's own entries pop
 * immediately while keeping unambiguous emerald/crimson side polarity.
 */
export const MARKER_PALETTE: Record<
  BubbleMarkRole,
  { buy: MarkerVisualStyle; sell: MarkerVisualStyle }
> = {
  dev: {
    buy: {
      fill: "#0d4a2b",
      hoverFill: "#13683d",
      ring: "#22c55e",
      hoverRing: "#86efac",
      ringWidth: 1.3,
      iconPrimary: "#ffffff",
      iconSecondary: "#dcfce7",
      iconShade: "#a7f3d0",
      seam: "#072617",
    },
    sell: {
      fill: "#7c121a",
      hoverFill: "#a31823",
      ring: "#ef4444",
      hoverRing: "#fca5a5",
      ringWidth: 1.3,
      iconPrimary: "#ffffff",
      iconSecondary: "#fee2e2",
      iconShade: "#fecaca",
      seam: "#2e070b",
    },
  },
  mine: {
    buy: {
      fill: "#126138",
      hoverFill: "#168049",
      ring: "#4ade80",
      hoverRing: "#bbf7d0",
      ringWidth: 1.35,
      outerAccentRing: "#f7f4f3",
      iconPrimary: "#ffffff",
      iconSecondary: "#dcfce7",
      iconShade: "#a7f3d0",
      seam: "#052e16",
    },
    sell: {
      fill: "#991620",
      hoverFill: "#bf1c29",
      ring: "#f87171",
      hoverRing: "#fecaca",
      ringWidth: 1.35,
      outerAccentRing: "#f7f4f3",
      iconPrimary: "#ffffff",
      iconSecondary: "#fee2e2",
      iconShade: "#fecaca",
      seam: "#3b0a0a",
    },
  },
  sniper: {
    buy: {
      fill: "#0d4a2b",
      hoverFill: "#13683d",
      ring: "#22c55e",
      hoverRing: "#86efac",
      ringWidth: 1.3,
      iconPrimary: "#ffffff",
      iconSecondary: "#dcfce7",
      iconShade: "#a7f3d0",
      seam: "#072617",
    },
    sell: {
      fill: "#7c121a",
      hoverFill: "#a31823",
      ring: "#ef4444",
      hoverRing: "#fca5a5",
      ringWidth: 1.3,
      iconPrimary: "#ffffff",
      iconSecondary: "#fee2e2",
      iconShade: "#fecaca",
      seam: "#2e070b",
    },
  },
  bundler: {
    buy: {
      fill: "#0d4a2b",
      hoverFill: "#13683d",
      ring: "#22c55e",
      hoverRing: "#86efac",
      ringWidth: 1.3,
      iconPrimary: "#ffffff",
      iconSecondary: "#dcfce7",
      iconShade: "#a7f3d0",
      seam: "#072617",
    },
    sell: {
      fill: "#7c121a",
      hoverFill: "#a31823",
      ring: "#ef4444",
      hoverRing: "#fca5a5",
      ringWidth: 1.3,
      iconPrimary: "#ffffff",
      iconSecondary: "#fee2e2",
      iconShade: "#fecaca",
      seam: "#2e070b",
    },
  },
  whale: {
    buy: {
      fill: "#0d4a2b",
      hoverFill: "#13683d",
      ring: "#22c55e",
      hoverRing: "#86efac",
      ringWidth: 1.3,
      iconPrimary: "#ffffff",
      iconSecondary: "#dcfce7",
      iconShade: "#a7f3d0",
      seam: "#072617",
    },
    sell: {
      fill: "#7c121a",
      hoverFill: "#a31823",
      ring: "#ef4444",
      hoverRing: "#fca5a5",
      ringWidth: 1.3,
      iconPrimary: "#ffffff",
      iconSecondary: "#fee2e2",
      iconShade: "#fecaca",
      seam: "#2e070b",
    },
  },
};

export const MARKER_STEM_COLORS = {
  buy: "rgba(34, 197, 94, 0.34)",
  buyHover: "rgba(74, 222, 128, 0.78)",
  sell: "rgba(239, 68, 68, 0.34)",
  sellHover: "rgba(248, 113, 113, 0.78)",
} as const;

export const MARKER_DASH_STEM = {
  idle: "rgba(247, 244, 243, 0.24)",
  hover: "rgba(247, 244, 243, 0.58)",
} as const;

const TWO_PI = Math.PI * 2;

export function getMarkerStyle(role: BubbleMarkRole, buy: boolean): MarkerVisualStyle {
  return buy ? MARKER_PALETTE[role].buy : MARKER_PALETTE[role].sell;
}

/** 3-layer isometric stacked bundle emblem matching Token Intel Bundlers iconography — stays crisp down to 12px. */
function drawBundlerGlyph(ctx: CanvasRenderingContext2D, style: MarkerVisualStyle): void {
  // Top solid white isometric diamond slab
  ctx.beginPath();
  ctx.moveTo(12.0, 3.0);
  ctx.lineTo(20.8, 7.9);
  ctx.lineTo(12.0, 12.8);
  ctx.lineTo(3.2, 7.9);
  ctx.closePath();
  ctx.fillStyle = style.iconPrimary;
  ctx.fill();

  // Middle stacked isometric chevron layer
  ctx.beginPath();
  ctx.moveTo(3.5, 12.6);
  ctx.lineTo(12.0, 17.3);
  ctx.lineTo(20.5, 12.6);
  ctx.lineWidth = 2.35;
  ctx.strokeStyle = style.iconSecondary;
  ctx.stroke();

  // Bottom stacked isometric chevron layer
  ctx.beginPath();
  ctx.moveTo(3.5, 16.9);
  ctx.lineTo(12.0, 21.6);
  ctx.lineTo(20.5, 16.9);
  ctx.lineWidth = 2.35;
  ctx.strokeStyle = style.iconShade;
  ctx.stroke();
}

/** Crisp 3-lobe chef hat with an explicit negative-space gap above the headband. */
function drawDevGlyph(ctx: CanvasRenderingContext2D, style: MarkerVisualStyle): void {
  // Distinct 3-lobe puffy chef crown ending cleanly at y=14.6 so a bold 2.2px dark gap separates crown and band
  ctx.beginPath();
  ctx.moveTo(6.2, 14.6);
  ctx.lineTo(6.2, 12.6);
  ctx.bezierCurveTo(3.6, 12.3, 2.4, 10.4, 2.9, 8.2);
  ctx.bezierCurveTo(3.4, 6.2, 5.2, 5.2, 7.2, 5.7);
  ctx.bezierCurveTo(8.0, 3.4, 9.8, 2.3, 12.0, 2.3);
  ctx.bezierCurveTo(14.2, 2.3, 16.0, 3.4, 16.8, 5.7);
  ctx.bezierCurveTo(18.8, 5.2, 20.6, 6.2, 21.1, 8.2);
  ctx.bezierCurveTo(21.6, 10.4, 20.4, 12.3, 17.8, 12.6);
  ctx.lineTo(17.8, 14.6);
  ctx.closePath();
  ctx.fillStyle = style.iconPrimary;
  ctx.fill();

  // Bold rounded headband separated by crisp medallion-colored negative space (y=14.6..16.9)
  ctx.beginPath();
  ctx.moveTo(6.3, 17.0);
  ctx.lineTo(17.7, 17.0);
  ctx.lineTo(17.7, 19.8);
  ctx.bezierCurveTo(17.7, 20.5, 17.2, 21.0, 16.5, 21.0);
  ctx.lineTo(7.5, 21.0);
  ctx.bezierCurveTo(6.8, 21.0, 6.3, 20.5, 6.3, 19.8);
  ctx.closePath();
  ctx.fillStyle = style.iconSecondary;
  ctx.fill();
}

/** High-contrast tactical crosshair scope reticle balanced to match Dev/Whale/Bundler optical density. */
function drawSniperGlyph(ctx: CanvasRenderingContext2D, style: MarkerVisualStyle): void {
  // Bold circular scope ring
  ctx.beginPath();
  ctx.arc(12, 12, 6.8, 0, TWO_PI);
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = style.iconPrimary;
  ctx.stroke();

  // 4 bold cardinal crosshair ticks
  ctx.beginPath();
  ctx.moveTo(12, 2.0);
  ctx.lineTo(12, 6.4);
  ctx.moveTo(12, 17.6);
  ctx.lineTo(12, 22.0);
  ctx.moveTo(2.0, 12);
  ctx.lineTo(6.4, 12);
  ctx.moveTo(17.6, 12);
  ctx.lineTo(22.0, 12);
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = style.iconPrimary;
  ctx.stroke();

  // Bold solid center bullseye dot
  ctx.beginPath();
  ctx.arc(12, 12, 2.4, 0, TWO_PI);
  ctx.fillStyle = style.iconPrimary;
  ctx.fill();
}

/** Horizontal breaching whale silhouette with pronounced forked tail fluke and clear cutout eye. */
function drawWhaleGlyph(ctx: CanvasRenderingContext2D, style: MarkerVisualStyle): void {
  ctx.beginPath();
  ctx.moveTo(2.1, 14.3);
  ctx.bezierCurveTo(2.1, 9.2, 5.4, 6.6, 10.1, 6.6);
  ctx.bezierCurveTo(13.5, 6.6, 15.6, 8.7, 16.6, 11.7);
  ctx.bezierCurveTo(17.6, 10.4, 18.2, 8.8, 18.3, 6.8);
  ctx.bezierCurveTo(19.9, 7.8, 20.5, 9.5, 19.6, 11.4);
  ctx.bezierCurveTo(21.1, 11.0, 22.2, 11.9, 22.5, 13.3);
  ctx.bezierCurveTo(21.0, 14.3, 19.4, 14.5, 18.2, 13.8);
  ctx.bezierCurveTo(17.0, 16.8, 14.1, 18.4, 9.8, 18.4);
  ctx.bezierCurveTo(5.2, 18.4, 2.1, 17.0, 2.1, 14.3);
  ctx.closePath();
  ctx.fillStyle = style.iconPrimary;
  ctx.fill();

  // Generous negative-space eye cutout so it stays sharp at 14px
  ctx.beginPath();
  ctx.arc(6.9, 12.4, 1.75, 0, TWO_PI);
  ctx.fillStyle = style.fill;
  ctx.fill();
}

/** Bold geometric user bust emblem for the connected user's trades (`mine`). */
function drawMineGlyph(ctx: CanvasRenderingContext2D, style: MarkerVisualStyle): void {
  // Bold solid user head
  ctx.beginPath();
  ctx.arc(12, 7.9, 3.85, 0, TWO_PI);
  ctx.fillStyle = style.iconPrimary;
  ctx.fill();

  // Bold smooth arched shoulders
  ctx.beginPath();
  ctx.moveTo(4.9, 19.0);
  ctx.bezierCurveTo(4.9, 14.8, 7.9, 13.1, 12.0, 13.1);
  ctx.bezierCurveTo(16.1, 13.1, 19.1, 14.8, 19.1, 19.0);
  ctx.bezierCurveTo(19.1, 19.9, 18.4, 20.5, 17.5, 20.5);
  ctx.lineTo(6.5, 20.5);
  ctx.bezierCurveTo(5.6, 20.5, 4.9, 19.9, 4.9, 19.0);
  ctx.closePath();
  ctx.fillStyle = style.iconPrimary;
  ctx.fill();
}

/** Draws crisp HiDPI 24x24-normalized vector icon centered at (cx, cy) inside `size` CSS px. */
export function drawMarkerGlyph(
  ctx: CanvasRenderingContext2D,
  role: BubbleMarkRole,
  cx: number,
  cy: number,
  size: number,
  buy: boolean,
): void {
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(size) || size <= 0) {
    return;
  }

  const style = getMarkerStyle(role, buy);
  const scale = size / 24;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(scale, scale);
  ctx.translate(-12, -12);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  switch (role) {
    case "bundler":
      drawBundlerGlyph(ctx, style);
      break;
    case "dev":
      drawDevGlyph(ctx, style);
      break;
    case "sniper":
      drawSniperGlyph(ctx, style);
      break;
    case "whale":
      drawWhaleGlyph(ctx, style);
      break;
    case "mine":
      drawMineGlyph(ctx, style);
      break;
  }

  ctx.restore();
}
