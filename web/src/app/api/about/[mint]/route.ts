import { PublicKey } from "@solana/web3.js";
import { resolveAboutMint } from "@/lib/about-server";
import { isTooMuch } from "@/lib/pace";
import { pictureOf } from "@/lib/picture";
import { ADDRESS, refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";

const CACHE_RESOLVED = "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400";
const CACHE_DEGRADED = "public, max-age=0, s-maxage=60, stale-while-revalidate=300";
const CACHE_NOT_FOUND = "public, max-age=0, s-maxage=30";

/** Resolves token metadata (name, symbol, description, image, links) from our Blood node or on-chain accounts. */
export async function GET(request: Request, { params }: { params: Promise<{ mint: string }> }) {
  if (isTooMuch(request, "about", 120)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;

  let mintKey: PublicKey;
  try {
    if (!ADDRESS.test(mint)) throw 0;
    mintKey = new PublicKey(mint);
  } catch {
    return refuse("This is no address.", 400);
  }

  const result = await resolveAboutMint(mint, mintKey);
  if (result.status === 404) {
    return Response.json(null, {
      status: 404,
      headers: { "cache-control": result.cacheable ? CACHE_NOT_FOUND : "no-store" },
    });
  }

  return Response.json({ ...result.about, image: result.about.image && pictureOf(mint) }, {
    headers: { "cache-control": result.degraded ? CACHE_DEGRADED : CACHE_RESOLVED },
  });
}
