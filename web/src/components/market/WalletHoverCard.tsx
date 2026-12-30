"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ForensicsCluster, ForensicsNode } from "@/lib/forensics-read";
import { short } from "@/lib/format";
import type { Market } from "@/lib/market";
import type { SafetyReport } from "@/lib/more";
import type { Trade } from "@/lib/trades";
import { WALLET_XRAY_OPEN_EVENT } from "@/lib/wallet-tracker";
import { WalletCard } from "./holders/WalletCard";

// The card beside a wallet that the pointer stays on. There is one for the whole page, so a row of a list costs nothing.

/** How large it is until it can be measured, and what stays free around it. */
const [WIDE, HIGH, EDGE, GAP] = [348, 440, 12, 8];
/** So many milliseconds somebody stays on a wallet until it opens, and so many later it closes. */
const [OPENS, CLOSES] = [110, 180];

/** What a list knows of the trade that the wallet stands in. */
type Trading = { tradeUsd?: number | null; feedMarks?: string[] | null; tradeOrigin?: number | null; tradeMasked?: number | null; tradeMaskKind?: number | null };
/** `anchorLeft` is where the list begins, if the card stands beside all of it. */
export type Shown = Trading & { address: string; rect: DOMRect; anchorLeft?: number };

export interface WalletInspectorContextValue {
  mint: string;
  myWallet: string | null;
  maker: string | null;
  nodeByAddress: ReadonlyMap<string, ForensicsNode>;
  clusterById: ReadonlyMap<number, ForensicsCluster>;
  /** The number that a group has on the map. */
  clusterNumberById: ReadonlyMap<number, number>;
  openWallet: (shown: Shown) => void;
  scheduleClose: () => void;
  /** Shows where a wallet stands on the map. */
  openMap: (wallet: string) => void;
}

const Inspector = createContext<WalletInspectorContextValue | null>(null);
export const useWalletInspector = (): WalletInspectorContextValue | null => useContext(Inspector);

/** A wallet in a list. The card opens beside it when the pointer or the keyboard stays on it. */
export function WalletTrigger({ address, className = "", children, ...trading }: Trading & { address: string; className?: string; children: React.ReactNode }) {
  const inspector = useWalletInspector();
  const place = useRef<HTMLSpanElement>(null);
  const open = () => {
    const rect = place.current?.getBoundingClientRect();
    if (!inspector || !address || !rect || !(rect.width || rect.height)) return;
    const rail = place.current!.closest<HTMLElement>("[data-inspector-rail=left]");
    inspector.openWallet({ address, rect, anchorLeft: rail?.getBoundingClientRect().left, ...trading });
  };
  const isTouch = ({ pointerType }: React.PointerEvent) => pointerType !== "mouse" && pointerType !== "pen";
  return (
    <span
      ref={place}
      className={className || undefined}
      onPointerEnter={(event) => !isTouch(event) && open()}
      onPointerLeave={(event) => !isTouch(event) && inspector?.scheduleClose()}
      onFocus={({ target }) => target.matches(":focus-visible") && open()}
      onBlur={({ relatedTarget }) => !place.current?.contains(relatedTarget as Node | null) && inspector?.scheduleClose()}
    >
      {children}
    </span>
  );
}

/** Holds the card, and what every list on the page has to know of the wallets in it. */
export function WalletInspectorProvider({ mint, market, sol, safety, trades, myWallet, onPickWallet, onOpenClusters, children }: {
  mint: string;
  market: Market | null;
  sol: number | null;
  safety: SafetyReport | null;
  trades: Trade[] | null;
  myWallet: string | null;
  onPickWallet: (wallet: string) => void;
  /** Shows a wallet on the map. */
  onOpenClusters: (wallet: string) => void;
  children: React.ReactNode;
}) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [inDollars, setInDollars] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** Whether it is open, and whether the pointer is on it. */
  const [isOpen, isOn] = [useRef(false), useRef(false)];

  const show = useCallback((next: Shown | null) => {
    clearTimeout(timer.current);
    isOpen.current = next !== null;
    if (!next) isOn.current = false;
    setShown(next);
  }, [isOpen, isOn]);
  const close = useCallback(() => show(null), [show]);
  const openWallet = useCallback((next: Shown) => {
    clearTimeout(timer.current);
    // From one wallet to the next it goes at once.
    if (isOpen.current) show(next);
    else timer.current = setTimeout(show, OPENS, next);
  }, [isOpen, show]);
  const scheduleClose = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(close, CLOSES);
  }, [close]);
  useEffect(() => close, [mint, close]);

  // It goes with the row that it belongs to: whoever scrolls inside it does not mean the page.
  const open = shown !== null;
  useEffect(() => {
    if (!open) return;
    const onKey = ({ key }: KeyboardEvent) => key === "Escape" && close();
    const onScroll = ({ target }: Event) => {
      if (target instanceof Node && card.current?.contains(target)) return;
      if (!isOn.current || target === document || target === document.documentElement || target === document.body) close();
    };
    addEventListener("keydown", onKey);
    addEventListener("scroll", onScroll, true);
    addEventListener("resize", close);
    addEventListener(WALLET_XRAY_OPEN_EVENT, close);
    return () => {
      removeEventListener("keydown", onKey);
      removeEventListener("scroll", onScroll, true);
      removeEventListener("resize", close);
      removeEventListener(WALLET_XRAY_OPEN_EVENT, close);
    };
  }, [open, close, isOn]);

  const known = useMemo(() => {
    const { nodes = [], clusters = [] } = safety?.forensics ?? {};
    return {
      nodeByAddress: new Map(nodes.map((node) => [node.address, node])),
      clusterById: new Map(clusters.map((cluster) => [cluster.id, cluster])),
      clusterNumberById: new Map(clusters.map(({ id }) => [id, id])),
    };
  }, [safety]);
  const maker = market?.maker ?? null;
  const value = useMemo(() => ({ mint, myWallet, maker, ...known, openWallet, scheduleClose, openMap: onOpenClusters }), [mint, myWallet, maker, known, openWallet, scheduleClose, onOpenClusters]);
  const node = shown ? (known.nodeByAddress.get(shown.address) ?? null) : null;

  return (
    <Inspector.Provider value={value}>
      {children}
      {shown &&
        createPortal(
          <Beside
            box={card}
            shown={shown}
            onOn={(on) => {
              isOn.current = on;
              if (on) clearTimeout(timer.current);
              else scheduleClose();
            }}
          >
            <WalletCard
              key={shown.address}
              {...{ shown, mint, market, sol, trades, myWallet, node, inDollars }}
              cluster={node?.clusterId == null ? null : (known.clusterById.get(node.clusterId) ?? null)}
              onMoney={() => setInDollars((had) => !had)}
              onPick={onPickWallet}
              onMap={onOpenClusters}
              onClose={close}
            />
          </Beside>,
          document.body,
        )}
    </Inspector.Provider>
  );
}

/** Beside a list on the right side of the page, so that it covers none of its figures, and above or below a row on the left. */
function placeOf({ rect, anchorLeft }: Shown, wide: number, high: number): { left: number; top: number } {
  const [right, bottom] = [Math.max(innerWidth - wide - EDGE, EDGE), Math.max(innerHeight - high - EDGE, EDGE)];
  const within = (left: number, top: number) => ({ left: Math.round(Math.min(Math.max(left, EDGE), right)), top: Math.round(Math.min(Math.max(top, EDGE), bottom)) });
  const isLow = rect.top + rect.bottom > innerHeight;
  if (rect.left + rect.right > innerWidth) {
    const beside = (anchorLeft ?? rect.left) - wide - GAP;
    return within(beside >= EDGE ? beside : rect.right + GAP <= right ? rect.right + GAP : rect.right - wide, isLow ? rect.bottom - high + 12 : rect.top - 12);
  }
  const [above, below] = [rect.top - high - GAP, rect.bottom + GAP];
  return within(rect.left < 110 ? EDGE : rect.left - 8, (isLow ? above >= EDGE : below > bottom) ? above : below);
}

function Beside({ box, shown, onOn, children }: { box: React.RefObject<HTMLDivElement | null>; shown: Shown; onOn: (on: boolean) => void; children: React.ReactNode }) {
  const [at, setAt] = useState(() => placeOf(shown, WIDE, HIGH));
  // How high it is changes with what is known, and with the wallet.
  useLayoutEffect(() => {
    const card = box.current;
    if (!card) return;
    const put = () => {
      const next = placeOf(shown, card.offsetWidth, card.offsetHeight);
      setAt((had) => (had.left === next.left && had.top === next.top ? had : next));
    };
    put();
    const watch = new ResizeObserver(put);
    watch.observe(card);
    return () => watch.disconnect();
  }, [box, shown]);
  return (
    <div
      ref={box}
      role="dialog"
      aria-label={`The wallet ${short(shown.address, 4)}`}
      onPointerEnter={() => onOn(true)}
      onPointerLeave={() => onOn(false)}
      style={{ ...at, width: WIDE }}
      className="fixed z-[70] max-h-[calc(100dvh-24px)] max-w-[calc(100vw-24px)] overflow-y-auto rounded-[11px] border border-white/15 bg-[#101012] text-[13px] leading-[17px] text-bone shadow-[0_24px_64px_rgb(0_0_0/0.85)] [scrollbar-width:thin]"
    >
      {children}
    </div>
  );
}
