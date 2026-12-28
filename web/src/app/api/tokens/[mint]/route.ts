import { ADDRESS, refuse, shared } from "@/lib/rpc";
import { facts } from "@/lib/token-facts";

export async function GET(_: Request, { params }: RouteContext<"/api/tokens/[mint]">) {
  const { mint } = await params;
  if (!ADDRESS.test(mint)) return refuse("This is no address.", 400);
  try {
    const token = (await facts([mint])).get(mint);
    return token ? shared({ token }, 15) : refuse("There is no token at this address.", 404);
  } catch {
    return refuse("The token cannot be read right now.", 502);
  }
}
