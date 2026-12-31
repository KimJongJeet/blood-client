import { readFaces } from "@/lib/face-server";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];
export const maxDuration = 30;

const [MOST, MOST_REQUESTS] = [64, 240];

/** The small pictures of several coins, in their order. */
export async function GET(request: Request, { params }: RouteContext<"/api/faces/[mints]">) {
  if (isTooMuch(request, "faces", MOST_REQUESTS)) return refuse("Too much at once. Wait a minute.", 429);
  const mints = decodeURIComponent((await params).mints).split(",");
  if (mints.length > MOST || !mints.every((mint) => ADDRESS.test(mint))) return refuse(`Ask for one to ${MOST} coins.`, 400);
  const faces = await readFaces(mints);
  return Response.json(faces, { headers: { "cache-control": faces.includes(null) ? "no-store" : "public, max-age=0, s-maxage=86400" } });
}
