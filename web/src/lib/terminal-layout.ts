export type TerminalTab =
  | "trades"
  | "position"
  | "holders"
  | "rounds"
  | "traders"
  | "early"
  | "clusters"
  | "dev"
  | "pools"
  | "blocks";

export const ALL_TERMINAL_TABS: readonly (readonly [id: TerminalTab, label: string])[] = Object.freeze([
  Object.freeze(["trades", "Trades"] as const),
  Object.freeze(["position", "Position"] as const),
  Object.freeze(["holders", "Holders"] as const),
  Object.freeze(["traders", "Traders"] as const),
  Object.freeze(["early", "Early"] as const),
  Object.freeze(["clusters", "Bubble map"] as const),
  Object.freeze(["dev", "Dev"] as const),
  Object.freeze(["pools", "Pools"] as const),
  Object.freeze(["blocks", "Blocks"] as const),
]);

const DESKTOP_TAPE_BOTTOM_TABS: readonly (readonly [id: TerminalTab, label: string])[] = Object.freeze(
  ALL_TERMINAL_TABS.filter(([id]) => id !== "trades"),
);

/**
 * Selects the initial bottom drawer tab so desktop LiveTape and the bottom
 * Trades table are mutually exclusive.
 */
export function defaultBottomTab(args: {
  isDesktop: boolean;
  showTape: boolean;
  hasPosition: boolean;
}): TerminalTab {
  if (!args.isDesktop || !args.showTape) {
    return "trades";
  }
  return args.hasPosition ? "position" : "holders";
}

/**
 * Returns the bottom drawer tabs allowed for the active viewport and rail state.
 * When the desktop LiveTape rail is open, the horizontal Trades tab is omitted.
 */
export function visibleBottomTabs(args: {
  isDesktop: boolean;
  showTape: boolean;
}): readonly (readonly [id: TerminalTab, label: string])[] {
  if (args.isDesktop && args.showTape) {
    return DESKTOP_TAPE_BOTTOM_TABS;
  }
  return ALL_TERMINAL_TABS;
}

/** What the fees of a coin have burned or paid stands beside its holders. Only coins of the launchpad have such a tab. */
export const withRounds = (
  tabs: readonly (readonly [id: TerminalTab, label: string])[],
  name: string | null,
): readonly (readonly [id: TerminalTab, label: string])[] =>
  name ? tabs.flatMap((tab) => (tab[0] === "holders" ? [tab, ["rounds", name] as const] : [tab])) : tabs;

/**
 * Resolves the active bottom tab after toggling between desktop LiveTape mode
 * and the wide horizontal Trades table mode.
 */
export function resolveAfterTapeToggle(args: {
  nextShowTape: boolean;
  currentTab: TerminalTab;
  hasPosition: boolean;
}): TerminalTab {
  if (!args.nextShowTape) {
    return "trades";
  }
  if (args.currentTab === "trades") {
    return args.hasPosition ? "position" : "holders";
  }
  return args.currentTab;
}

/**
 * Resolves navigation behavior when a user picks a wallet to filter trades.
 * With desktop LiveTape open, filtering stays in the right rail without opening
 * a duplicate bottom Trades table.
 */
export function resolveWalletPickTarget(args: {
  isDesktop: boolean;
  showTape: boolean;
  currentTab: TerminalTab;
}): { nextTab: TerminalTab; scrollStacked: boolean } {
  if (args.isDesktop && args.showTape) {
    return {
      nextTab: args.currentTab === "trades" ? "holders" : args.currentTab,
      scrollStacked: false,
    };
  }
  if (args.isDesktop) {
    return {
      nextTab: "trades",
      scrollStacked: false,
    };
  }
  return {
    nextTab: "trades",
    scrollStacked: true,
  };
}
