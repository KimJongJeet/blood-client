import { capColour, clientName } from "@/lib/clients";
import type { Badge as Node } from "@/lib/feed-types";
import { short } from "@/lib/format";

/** A node by its key, with the cap colour of the client it runs. */
export function Badge({ node: [, name, client] }: { node: Node }) {
  return (
    <span className="flex items-center gap-2 whitespace-nowrap" title={`${name}, ${clientName(client)}`}>
      <span className="size-3 shrink-0" style={{ background: capColour(client) }} /> {short(name, 4)}
    </span>
  );
}
