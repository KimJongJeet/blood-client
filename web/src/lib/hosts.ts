// The screener has an address of its own, screener.bloodclient.app, where coins stand right behind the slash. Every other
// page lives at the main one. At home it is screener.localhost:4710. `proxy.ts` leads the readers.

const PREFIX = "screener.";

export const isScreener = (host: string) => host.startsWith(PREFIX);

/** The main site, seen from the screener's address. */
export const mainOf = (host: string) => (host.includes("localhost") ? `http://${host.slice(PREFIX.length)}` : "https://bloodclient.app");
