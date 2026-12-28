"use client";

import { useState } from "react";
import { Press } from "../../Controls";

/** The same thing in several forms, one at a time. The forms are the children, in the order of their names. */
export function Forms({ names, children }: { names: readonly string[]; children: React.ReactNode[] }) {
  const [at, setAt] = useState(0);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div className="flex flex-wrap gap-2.5">
        {names.map((name, i) => <Press key={name} on={i === at} onClick={() => setAt(i)}>{name}</Press>)}
      </div>
      {children.map((child, i) => <div key={names[i]} hidden={i !== at}>{child}</div>)}
    </div>
  );
}
