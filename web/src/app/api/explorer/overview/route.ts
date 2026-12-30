import {
  applyLeaderFallbacks,
  parseSlotLeadersRange,
  parseSvmOverview,
} from "@/lib/explorer-read";
import { postState, readMarket, readNode, readState } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { refuse, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const MOST_REQUESTS = 180;
const MAX_SLOT_LEADERS_SPAN = 5_000;

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Live Blood Explorer overview served from local Blood Node, Blood SVM, and Blood State Prophet
 * schedules (0 external RPC). Merges `/live` leader metadata onto SVM blocks and falls back to
 * Prophet `/state/v1/schedule` and `blood-state` `getSlotLeaders` so every recent block carries its
 * verified leader pubkey even outside `/live`'s 32-slot window.
 */
export async function GET(request: Request) {
  if (isTooMuch(request, "explorer-overview", MOST_REQUESTS)) {
    return refuse("Too much at once. Wait a minute.", 429);
  }

  const [svmText, stateText, liveText, scheduleText, healthText] = await Promise.all([
    readMarket("/market/explorer/overview", 2),
    readMarket("/market/state", 2),
    readNode("/live", 1),
    readState("/state/v1/schedule", 5),
    readState("/state/health", 10),
  ]);

  // If the node's `/live` or the state server's schedule missed, the other one of the two has them as well.
  const [fallbackLiveText, fallbackScheduleText] = await Promise.all([
    liveText ? Promise.resolve(null) : readState("/state/v1/live", 1),
    scheduleText ? Promise.resolve(null) : readNode("/schedule", 5),
  ]);

  const svmJson = parseJson(svmText);
  const stateJson = parseJson(stateText);
  const liveJson = parseJson(liveText ?? fallbackLiveText);
  const scheduleJson = parseJson(scheduleText ?? fallbackScheduleText);

  if (!svmJson && !stateJson && !liveJson) {
    return refuse("The newest blocks cannot be read right now.", 502);
  }

  const payload = parseSvmOverview(svmJson, liveJson, stateJson, { schedule: scheduleJson }, parseJson(healthText));

  // Fill any remaining missing leaders (e.g. slots older than `/live`'s 32-slot ring) via local Prophet `getSlotLeaders`.
  const missingSlots = payload.blocks.filter((b) => !b.leader).map((b) => b.slot);
  if (missingSlots.length > 0) {
    const maxSlot = Math.max(...missingSlots);
    const minSlot = Math.max(Math.min(...missingSlots), maxSlot - MAX_SLOT_LEADERS_SPAN + 1);
    const span = maxSlot - minSlot + 1;
    if (minSlot > 0 && span >= 1 && span <= MAX_SLOT_LEADERS_SPAN) {
      const leadersRaw = await postState(
        "/state/rpc",
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getSlotLeaders",
          params: [minSlot, span],
        }),
        1_500,
      );
      const slotLeaders = parseSlotLeadersRange(minSlot, parseJson(leadersRaw));
      if (slotLeaders.size > 0) {
        payload.blocks = applyLeaderFallbacks(payload.blocks, {
          schedule: scheduleJson,
          slotLeaders,
        });
      }
    }
  }

  return shared(payload, 2);
}
