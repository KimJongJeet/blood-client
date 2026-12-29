import { readNode } from "@/lib/node";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

export async function GET(): Promise<Response> {
  const body = await readNode("/nodes", 30);
  return new Response(body ?? "null", {
    status: body ? 200 : 503,
    headers: {
      "content-type": "application/json",
      "cache-control": body
        ? "public, max-age=0, s-maxage=30, stale-while-revalidate=120"
        : "no-store",
    },
  });
}
