"use client";

import { ArrowRight } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import { RPC_GLYPH } from "@/lib/art";
import { mix } from "@/lib/pixels";
import { usePixels } from "@/lib/use-pixels";
import { Pixels } from "./Pixels";
import { Way } from "./Way";

/** Crisp architectural Blood frames — zero blurry neon fog and zero double-ring chrome. */
const REST_FRAME =
  "border-[1.5px] border-[#ff6f68] shadow-[inset_0_1px_0_rgba(255,244,236,0.48),0_1px_0_#2b050a] hover:border-[#ffb49d] hover:border-b-[#d3202b] hover:shadow-[inset_0_1px_0_rgba(255,244,236,0.72)] focus-visible:border-[#ffb49d] focus-visible:border-b-[#d3202b]";

const ACTIVE_FRAME =
  "border-[1.5px] border-[#ffdac8] shadow-[inset_0_1px_0_rgba(255,244,236,0.82),0_1px_0_#3d060d] hover:border-[#fff4ec] hover:border-b-[#d3202b]";

const MOBILE_REST_FRAME =
  "border-[1.5px] border-[#ff6f68] shadow-[inset_0_1px_0_rgba(255,244,236,0.48),0_1px_0_#2b050a] hover:border-[#ffb49d]";

const MOBILE_ACTIVE_FRAME =
  "border-[1.5px] border-[#ffdac8] shadow-[inset_0_1px_0_rgba(255,244,236,0.82),0_1px_0_#3d060d]";

/** Blood-native RPC navigation button with a living 2px-pixel crimson reservoir, specular sheen, and seamless hover drips. */
export function RpcNavButton({ active, variant = "desktop" }: { active: boolean; variant?: "desktop" | "mobile" }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const surged = hovered || focused;

  if (variant === "mobile") {
    return (
      <Way
        href="/rpc"
        aria-current={active ? "page" : undefined}
        data-rpc-nav="mobile"
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        className={`group/rpc relative isolate flex h-11 w-full items-center justify-between overflow-hidden rounded-[9px] px-3.5 font-sans text-[17px] font-[650] tracking-[-0.01em] text-[#fff4ec] transition-[border-color,box-shadow,transform] duration-200 active:translate-y-px ${
          active ? MOBILE_ACTIVE_FRAME : MOBILE_REST_FRAME
        }`}
      >
        <RpcBloodFrame share={active ? 1 : surged ? 0.9 : 0.82} active={active} radius="rounded-[7.5px]" />
        <span className="relative z-10 flex items-center gap-2">
          <Pixels art={RPC_GLYPH} className="h-[15px] w-[15px] shrink-0" />
          <span className="leading-none [text-shadow:0_1px_0_rgba(52,10,20,0.65)]">RPC</span>
        </span>
        <ArrowRight
          size={17}
          weight="bold"
          className="relative z-10 shrink-0 text-[#ffdac8]/90 transition-transform duration-200 group-hover/rpc:translate-x-0.5 motion-reduce:transition-none"
        />
      </Way>
    );
  }

  return (
    <div className="relative mx-0.5 flex h-full items-center">
      <Way
        href="/rpc"
        aria-current={active ? "page" : undefined}
        data-rpc-nav="desktop"
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        className={`group/rpc relative isolate inline-flex h-[31px] shrink-0 items-center gap-1.5 rounded-[8px] px-2.5 font-sans text-[14.5px] font-[650] tracking-[-0.01em] text-[#fff4ec] transition-[border-color,box-shadow,transform] duration-200 active:translate-y-px xl:text-[15px] ${
          active ? ACTIVE_FRAME : REST_FRAME
        }`}
      >
        <span
          aria-hidden
          data-rpc-drips
          className="runs-sm pointer-events-none absolute inset-x-[5px] top-[calc(100%-1.5px)] -z-10 -translate-y-full transition-transform duration-300 ease-out group-hover/rpc:translate-y-0 group-focus-visible/rpc:translate-y-0 motion-reduce:transition-none"
        />
        <RpcBloodFrame share={active ? 1 : surged ? 0.9 : 0.8} active={active} radius="rounded-[6.5px]" />
        <span className="relative z-10 flex items-center gap-1.5">
          <Pixels
            art={RPC_GLYPH}
            className="h-[14px] w-[14px] shrink-0 transition-transform duration-200 group-hover/rpc:scale-110 motion-reduce:transition-none"
          />
          <span className="leading-none [text-shadow:0_1px_0_rgba(52,10,20,0.65)]">RPC</span>
        </span>
      </Way>
      {active && <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-2 h-[3px] bg-accent" />}
    </div>
  );
}

/** Clipped vessel chamber: Blood-native opaque crimson fallback, living pixel reservoir, specular sheen, and inner bevel. */
function RpcBloodFrame({ share, active, radius }: { share: number; active: boolean; radius: string }) {
  return (
    <span
      aria-hidden
      className={`pointer-events-none absolute inset-0 z-0 overflow-hidden ${radius} bg-[linear-gradient(180deg,#3d0812_0%,#9a1524_28%,#c21d2c_100%)]`}
    >
      <RpcBloodCanvas share={share} />
      <span className="rpc-frame-gleam pointer-events-none absolute inset-0 opacity-65 transition-opacity duration-200 group-hover/rpc:opacity-100 motion-reduce:hidden" />
      <span
        className={`pointer-events-none absolute inset-0 ${radius} transition-shadow duration-200 ${
          active
            ? "shadow-[inset_0_1px_0_rgba(255,244,236,0.75)]"
            : "shadow-[inset_0_1px_0_rgba(255,244,236,0.42)] group-hover/rpc:shadow-[inset_0_1px_0_rgba(255,244,236,0.65)]"
        }`}
      />
    </span>
  );
}

/** Living 2px-pixel arterial reservoir in Blood Client's 14-ink palette; keeps meniscus cleanly above text glyphs. */
function RpcBloodCanvas({ share }: { share: number }) {
  const at = useRef({ level: share, painted: 0 });
  const canvas = usePixels(2, 14, (field, now) => {
    const { width, height } = field;
    const step = at.current.painted === 0 ? 0 : Math.min(Math.max(now - at.current.painted, 0), 0.2);
    at.current.painted = now;
    const { level } = at.current;
    const move = (share - level) * (1 - Math.exp((-4 * step) / 0.5));
    at.current.level = Math.abs(share - level) < 0.004 ? share : level + move;

    const fill = at.current.level;

    // Brimming active state: continuous pixel-dithered crimson sea with subtle living highlights, zero dark top slit.
    if (fill >= 0.985) {
      for (let y = 0; y < height; y++) {
        const progress = y / Math.max(height - 1, 1);
        for (let x = 0; x < width; x++) {
          if (y === 0) {
            const glint = Math.sin(x / 4.2 + now * 2.2) > 0.48;
            field.dot(x, y, glint ? 10 : 9);
          } else {
            const ripple = 0.22 * Math.sin(x / 5.5 - now * 1.9 + y * 0.45);
            field.dot(x, y, mix(8.35 - 1.55 * progress + ripple, x, y));
          }
        }
      }
      return;
    }

    // Warm deep-oxblood upper sky (inks 3-4, never pitch black) so the vessel stays luminous above the crest.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        field.dot(x, y, mix(3.35 + (y / Math.max(height, 1)) * 0.55, x, y, 0.55));
      }
    }

    if (fill <= 0) return;

    // Keep the rippling meniscus neatly in the top band (rows 1-4), completely clear of the white RPC letterforms.
    const base = Math.max(1, height - fill * height);
    const unrest = 0.55 + Math.min(Math.abs(share - level) * 4, 1.1);

    for (let x = 0; x < width; x++) {
      const back = Math.max(0, Math.round(base - 0.8 + unrest * 0.55 * Math.sin(x / 6.4 - now * 1.5)));
      const frontWave = unrest * 0.55 * Math.sin(x / 5.0 + now * 2.0) + 0.3 * Math.sin(x / 2.7 - now * 1.2);
      const top = Math.max(1, Math.min(Math.round(base + frontWave), Math.max(2, Math.floor(height * 0.27))));

      for (let y = back; y < top; y++) field.dot(x, y, 5);

      const bodySpan = Math.max(height - top - 2, 1);
      for (let y = top; y < height; y++) {
        if (y === top) {
          const peak = frontWave < -0.22 && Math.sin(x * 0.9 - now * 3.1) > 0.55;
          field.dot(x, y, peak ? 10 : 9);
        } else if (y === top + 1) {
          field.dot(x, y, 8);
        } else {
          const progress = Math.min((y - top - 2) / bodySpan, 1);
          field.dot(x, y, mix(7.95 - 1.55 * progress, x, y));
        }
      }
    }
  });

  return <canvas ref={canvas} className="pointer-events-none absolute left-0 top-0 [image-rendering:pixelated]" />;
}
