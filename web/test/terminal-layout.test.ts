import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALL_TERMINAL_TABS,
  defaultBottomTab,
  resolveAfterTapeToggle,
  resolveWalletPickTarget,
  visibleBottomTabs,
  withRounds,
  type TerminalTab,
} from "../src/lib/terminal-layout.ts";

const ALL_TAB_IDS: readonly TerminalTab[] = ALL_TERMINAL_TABS.map(([id]) => id);
const NON_TRADE_TAB_IDS: readonly TerminalTab[] = ALL_TAB_IDS.filter((id) => id !== "trades");

test("ALL_TERMINAL_TABS preserves exact tab order and labels", () => {
  assert.deepEqual(ALL_TERMINAL_TABS, [
    ["trades", "Trades"],
    ["position", "Position"],
    ["holders", "Holders"],
    ["traders", "Traders"],
    ["early", "Early"],
    ["clusters", "Bubble map"],
    ["dev", "Dev"],
    ["pools", "Pools"],
    ["blocks", "Blocks"],
  ]);
});

test("defaultBottomTab returns trades when LiveTape is hidden or on non-desktop viewports", () => {
  assert.equal(defaultBottomTab({ isDesktop: false, showTape: false, hasPosition: false }), "trades");
  assert.equal(defaultBottomTab({ isDesktop: false, showTape: false, hasPosition: true }), "trades");
  assert.equal(defaultBottomTab({ isDesktop: false, showTape: true, hasPosition: false }), "trades");
  assert.equal(defaultBottomTab({ isDesktop: false, showTape: true, hasPosition: true }), "trades");
  assert.equal(defaultBottomTab({ isDesktop: true, showTape: false, hasPosition: false }), "trades");
  assert.equal(defaultBottomTab({ isDesktop: true, showTape: false, hasPosition: true }), "trades");
});

test("defaultBottomTab never returns trades on desktop when LiveTape is open", () => {
  assert.equal(defaultBottomTab({ isDesktop: true, showTape: true, hasPosition: false }), "holders");
  assert.equal(defaultBottomTab({ isDesktop: true, showTape: true, hasPosition: true }), "position");
});

test("visibleBottomTabs omits trades only on desktop with LiveTape open", () => {
  const desktopTapeTabs = visibleBottomTabs({ isDesktop: true, showTape: true });
  assert.equal(desktopTapeTabs.length, 8);
  assert.deepEqual(desktopTapeTabs, [
    ["position", "Position"],
    ["holders", "Holders"],
    ["traders", "Traders"],
    ["early", "Early"],
    ["clusters", "Bubble map"],
    ["dev", "Dev"],
    ["pools", "Pools"],
    ["blocks", "Blocks"],
  ]);
  assert.equal(
    desktopTapeTabs.some(([id]) => id === "trades"),
    false,
  );

  for (const args of [
    { isDesktop: true, showTape: false },
    { isDesktop: false, showTape: true },
    { isDesktop: false, showTape: false },
  ]) {
    const tabs = visibleBottomTabs(args);
    assert.equal(tabs.length, 9);
    assert.deepEqual(tabs, ALL_TERMINAL_TABS);
    assert.equal(tabs[0]?.[0], "trades");
  }
});

test("withRounds puts the burns or payouts of a coin beside its holders and leaves every other coin alone", () => {
  for (const isDesktop of [false, true]) {
    for (const showTape of [false, true]) {
      const tabs = visibleBottomTabs({ isDesktop, showTape });
      assert.equal(withRounds(tabs, null), tabs);
      const all = withRounds(tabs, "Burns");
      assert.equal(all.length, tabs.length + 1);
      assert.deepEqual(all[all.findIndex(([id]) => id === "holders") + 1], ["rounds", "Burns"]);
      assert.deepEqual(all.filter(([id]) => id !== "rounds"), tabs);
    }
  }
});

test("resolveAfterTapeToggle switches to trades when closing LiveTape from any tab", () => {
  for (const currentTab of ALL_TAB_IDS) {
    for (const hasPosition of [false, true]) {
      assert.equal(
        resolveAfterTapeToggle({ nextShowTape: false, currentTab, hasPosition }),
        "trades",
      );
    }
  }
});

test("resolveAfterTapeToggle leaves trades cleanly when reopening LiveTape and preserves other tabs", () => {
  assert.equal(
    resolveAfterTapeToggle({ nextShowTape: true, currentTab: "trades", hasPosition: false }),
    "holders",
  );
  assert.equal(
    resolveAfterTapeToggle({ nextShowTape: true, currentTab: "trades", hasPosition: true }),
    "position",
  );

  for (const currentTab of NON_TRADE_TAB_IDS) {
    for (const hasPosition of [false, true]) {
      assert.equal(
        resolveAfterTapeToggle({ nextShowTape: true, currentTab, hasPosition }),
        currentTab,
      );
    }
  }
});

test("resolveWalletPickTarget keeps desktop LiveTape filtering in-place without opening bottom trades", () => {
  assert.deepEqual(
    resolveWalletPickTarget({ isDesktop: true, showTape: true, currentTab: "trades" }),
    { nextTab: "holders", scrollStacked: false },
  );

  for (const currentTab of NON_TRADE_TAB_IDS) {
    assert.deepEqual(
      resolveWalletPickTarget({ isDesktop: true, showTape: true, currentTab }),
      { nextTab: currentTab, scrollStacked: false },
    );
  }
});

test("resolveWalletPickTarget routes to bottom trades on desktop table mode and scrolls on mobile", () => {
  for (const currentTab of ALL_TAB_IDS) {
    assert.deepEqual(
      resolveWalletPickTarget({ isDesktop: true, showTape: false, currentTab }),
      { nextTab: "trades", scrollStacked: false },
    );
    assert.deepEqual(
      resolveWalletPickTarget({ isDesktop: false, showTape: true, currentTab }),
      { nextTab: "trades", scrollStacked: true },
    );
    assert.deepEqual(
      resolveWalletPickTarget({ isDesktop: false, showTape: false, currentTab }),
      { nextTab: "trades", scrollStacked: true },
    );
  }
});

test("mutual exclusion invariant: every resolved tab is always visible in visibleBottomTabs", () => {
  for (const isDesktop of [false, true]) {
    for (const showTape of [false, true]) {
      const visibleIds = new Set(visibleBottomTabs({ isDesktop, showTape }).map(([id]) => id));

      for (const hasPosition of [false, true]) {
        const defTab = defaultBottomTab({ isDesktop, showTape, hasPosition });
        assert.equal(visibleIds.has(defTab), true);
      }

      for (const currentTab of ALL_TAB_IDS) {
        const picked = resolveWalletPickTarget({ isDesktop, showTape, currentTab });
        assert.equal(visibleIds.has(picked.nextTab), true);

        if (isDesktop) {
          for (const hasPosition of [false, true]) {
            const toggled = resolveAfterTapeToggle({
              nextShowTape: showTape,
              currentTab,
              hasPosition,
            });
            assert.equal(visibleIds.has(toggled), true);
          }
        }
      }
    }
  }
});
