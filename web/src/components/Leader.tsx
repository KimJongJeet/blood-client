"use client";

import { useMemo } from "react";
import { useFeed } from "@/lib/feed";
import { short } from "@/lib/format";
import { Badge } from "./Badge";

/** Who made a block, by the key alone. If our node knows that node, with the colour of the client it runs. */
export function Leader({ name }: { name: string }) {
  const { nodes } = useFeed();
  const node = useMemo(() => nodes.find(([, key]) => key === name), [nodes, name]);
  return node ? <Badge node={[node[0], node[1], node[2]]} /> : <span className="whitespace-nowrap">{name ? short(name, 4) : "…"}</span>;
}
