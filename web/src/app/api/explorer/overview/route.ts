import { parseSvmOverview } from "@/lib/explorer-read";
import { readMarket, readNode } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { refuse, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const MOST_REQUESTS = 180;

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Live Blood Explorer overview served 100% from our Blood node + Blood SVM with zero RPC calls.
 * Merges `/live` leader badges and shred/signature counts onto SVM blocks, and degrades cleanly
 * to `/live` blocks right after boot if `/market/explorer/overview` is still warming up.
 */
export async function GET(request: Request) {
  if (isTooMuch(request, "explorer-overview", MOST_REQUESTS)) {
    return refuse("Too much at once. Wait a minute.", 429);
  }

  const [svmText, stateText, liveText] = await Promise.all([
    readMarket("/market/explorer/overview", 2),
    readMarket("/market/state", 2),
    readNode("/live", 1),
  ]);

  const svmJson = parseJson(svmText);
  const stateJson = parseJson(stateText);
  const liveJson = parseJson(liveText);

  if (!svmJson && !stateJson && !liveJson) {
    return refuse("Blood node is not ready right now.", 503);
  }

  const payload = parseSvmOverview(svmJson, liveJson, stateJson);
  return shared(payload, 2);
}
