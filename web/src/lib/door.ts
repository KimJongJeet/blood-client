// Where our node is asked. Everybody knows its RPC as rpc.bloodclient.app, but the CDN in front of that name takes only so
// many questions a day, and when they are used up it turns every page of this site away. The node answers the same under a
// name of its own, so this site goes there directly.

const FRONT = /^(https|wss):\/\/rpc\.bloodclient\.app(?=[/?#]|$)/;
const NODE = "node.bloodclient.app/state";

/** The same address at the node itself. One that is not ours stays as it is. */
export function atNode(address: string): string {
  const front = FRONT.exec(address);
  if (!front) return address;
  const path = address.slice(front[0].length);
  return `${front[1]}://${NODE}${path === "" || path === "/" ? "/rpc" : path}`;
}

/** Where this site's server asks the RPC, the best place first. `own` is the address of the node or of its state server. */
export function rpcDoors(own: string | undefined, chosen: string | undefined, front: string): string[] {
  const clean = (address: string | undefined) => (address ?? "").trim().replace(/\/+$/, "");
  const [home, wish] = [clean(own), clean(chosen)];
  // An address that somebody has chosen counts, unless it is the one with the CDN in front.
  const doors = [wish && !FRONT.test(wish) ? wish : "", home ? `${home}/state/rpc` : "", atNode(front), front];
  return [...new Set(doors.filter(Boolean))];
}
