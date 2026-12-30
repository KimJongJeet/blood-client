"use client";

import { useState } from "react";
import { toClipboard } from "./clipboard";

/** Copies a text, and for a moment afterwards says that it has. */
export function useCopied(): [done: boolean, copy: (text: string) => void] {
  const [done, setDone] = useState(false);
  return [done, async (text) => {
    if (!(await toClipboard(text))) return;
    setDone(true);
    setTimeout(() => setDone(false), 1600);
  }];
}
