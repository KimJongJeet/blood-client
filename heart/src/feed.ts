// What the site reads: GET /bank. GET /health answers as long as the process is awake.
import { createServer, type Server } from "node:http";
import type { Bank } from "./bank.ts";

export interface Health {
  /** False when the heart only watches. */
  live: boolean;
  wallet: string;
  coin: string;
  /** Sanitized primary RPC endpoint (origin + safe path, no query params or secrets). */
  rpc?: string;
  /** Total configured RPC endpoints (primary + fallbacks). */
  rpcs?: number;
  /** Sanitized Blood Node QUIC endpoint, or null when disabled. */
  node?: string | null;
}

export function feed(bank: () => Bank, health: Health): Server {
  const pages = new Map<string, () => unknown>([["/bank", bank], ["/health", () => health]]);
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 8_000, maxHeaderSize: 8_192 }, (request, response) => {
    request.resume();
    response.setHeader("access-control-allow-origin", "*");
    if (request.method !== "GET" && request.method !== "HEAD") return void response.writeHead(405, { allow: "GET, HEAD" }).end();
    const page = pages.get((request.url ?? "").split("?")[0] ?? "");
    if (!page) return void response.writeHead(404).end();
    const body = Buffer.from(JSON.stringify(page()));
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-cache", "content-length": body.length }).end(body);
  });
  // Longer than Fly's proxy keeps a connection, so that it never writes into one that has just closed.
  server.keepAliveTimeout = 70_000;
  return server;
}
