import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Rpc, RpcError } from "../src/chain/rpc.ts";
import type { RawTx } from "../src/chain/tx.ts";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown[];
}

interface MockServer {
  url: string;
  readonly hits: number;
  readonly requests: unknown[];
  close: () => Promise<void>;
}

async function startMock(
  handler: (body: unknown, req: IncomingMessage, res: ServerResponse) => void,
  path = "/rpc",
): Promise<MockServer> {
  const requests: unknown[] = [];
  let hits = 0;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      hits += 1;
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: unknown = raw;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // Keep raw body when the payload is not JSON.
      }
      requests.push(parsed);
      handler(parsed, req, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}${path}`,
    get hits() {
      return hits;
    },
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function makeRawTx(signature: string, slot: number): RawTx {
  return {
    slot,
    blockTime: 1_700_000_000 + slot,
    transaction: {
      signatures: [signature],
      message: {
        accountKeys: [{ pubkey: "11111111111111111111111111111111", signer: true, writable: true }],
        instructions: [],
      },
    },
    meta: {
      err: null,
      fee: 5_000,
      preBalances: [1_000_000],
      postBalances: [995_000],
    },
  };
}

test("HTTP 403 plain-text failure fails over immediately and puts primary on cooldown", async () => {
  const primary = await startMock((_body, _req, res) => {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("Forbidden: API key disabled");
  });
  let seq = 1000;
  const secondary = await startMock((body, _req, res) => {
    const id = (body as JsonRpcRequest).id ?? 1;
    sendJson(res, 200, { jsonrpc: "2.0", id, result: ++seq });
  });

  try {
    const rpc = new Rpc([primary.url, secondary.url]);

    const first = await rpc.call<number>("getSlot", []);
    assert.equal(first, 1001);
    assert.equal(primary.hits, 1);
    assert.equal(secondary.hits, 1);
    assert.equal(rpc.activeUrl, secondary.url);

    // Second call skips the cooled-down primary completely.
    const second = await rpc.call<number>("getSlot", []);
    assert.equal(second, 1002);
    assert.equal(primary.hits, 1);
    assert.equal(secondary.hits, 2);
    assert.equal(rpc.activeUrl, secondary.url);
  } finally {
    await Promise.all([primary.close(), secondary.close()]);
  }
});

test("HTTP 429 fails over immediately to secondary endpoint", async () => {
  const primary = await startMock((_body, _req, res) => {
    res.writeHead(429, { "content-type": "text/plain" });
    res.end("Too Many Requests");
  });
  const secondary = await startMock((body, _req, res) => {
    const id = (body as JsonRpcRequest).id ?? 1;
    sendJson(res, 200, { jsonrpc: "2.0", id, result: "ok-after-429" });
  });

  try {
    const rpc = new Rpc([primary.url, secondary.url]);
    const result = await rpc.call<string>("getHealth", []);
    assert.equal(result, "ok-after-429");
    assert.equal(primary.hits, 1);
    assert.equal(secondary.hits, 1);
    assert.equal(rpc.activeUrl, secondary.url);
  } finally {
    await Promise.all([primary.close(), secondary.close()]);
  }
});

test("JSON-RPC -32601 (Method not found) fails over immediately to secondary endpoint", async () => {
  const primary = await startMock((body, _req, res) => {
    const id = (body as JsonRpcRequest).id ?? 1;
    sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  });
  const secondary = await startMock((body, _req, res) => {
    const id = (body as JsonRpcRequest).id ?? 1;
    sendJson(res, 200, { jsonrpc: "2.0", id, result: "ok-after-32601" });
  });

  try {
    const rpc = new Rpc([primary.url, secondary.url]);
    const result = await rpc.call<string>("getProgramAccounts", []);
    assert.equal(result, "ok-after-32601");
    assert.equal(primary.hits, 1);
    assert.equal(secondary.hits, 1);
    assert.equal(rpc.activeUrl, secondary.url);
  } finally {
    await Promise.all([primary.close(), secondary.close()]);
  }
});

test("non-failover application error (-32002) throws immediately without trying fallbacks", async () => {
  const primary = await startMock((body, _req, res) => {
    const id = (body as JsonRpcRequest).id ?? 1;
    sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32002, message: "Transaction simulation failed: custom program error: 0x1" },
    });
  });
  const secondary = await startMock((body, _req, res) => {
    const id = (body as JsonRpcRequest).id ?? 1;
    sendJson(res, 200, { jsonrpc: "2.0", id, result: "should-not-be-reached" });
  });

  try {
    const rpc = new Rpc([primary.url, secondary.url]);
    await assert.rejects(
      () => rpc.call("sendTransaction", ["deadbeef"]),
      (error: unknown) => {
        assert.ok(error instanceof RpcError);
        assert.equal(error.code, -32002);
        assert.match(error.message, /Transaction simulation failed/);
        return true;
      },
    );
    assert.equal(primary.hits, 1);
    assert.equal(secondary.hits, 0);
  } finally {
    await Promise.all([primary.close(), secondary.close()]);
  }
});

test("rpc.transactions() batches up to 5 getTransaction requests per HTTP call", async () => {
  const signatures = ["sig-1", "sig-2", "sig-3", "sig-4", "sig-5", "sig-6", "sig-7"];
  const slots = new Map(signatures.map((sig, index) => [sig, 201 + index]));

  const server = await startMock((body, _req, res) => {
    if (!Array.isArray(body)) {
      sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Expected batch request" } });
      return;
    }
    const responses = (body as JsonRpcRequest[]).map((item) => {
      const sig = String(item.params?.[0] ?? "");
      const result = sig === "sig-6" ? null : makeRawTx(sig, slots.get(sig) ?? 200);
      return { jsonrpc: "2.0", id: item.id ?? null, result };
    });
    sendJson(res, 200, responses);
  });

  try {
    const rpc = new Rpc([server.url]);
    const txs = await rpc.transactions(signatures);

    assert.deepEqual(
      txs.map((tx) => tx?.signature ?? null),
      ["sig-1", "sig-2", "sig-3", "sig-4", "sig-5", null, "sig-7"],
    );
    assert.equal(txs[0]?.slot, 201);
    assert.equal(txs[6]?.slot, 207);
    assert.ok(server.hits >= 2 && server.hits < signatures.length, `expected batched calls, got ${server.hits}`);

    let totalItems = 0;
    for (const request of server.requests) {
      assert.ok(Array.isArray(request), "expected every HTTP call to be a JSON-RPC batch array");
      assert.ok(request.length >= 1 && request.length <= 5, `batch size ${request.length} must be in 1..5`);
      for (const item of request as JsonRpcRequest[]) assert.equal(item.method, "getTransaction");
      totalItems += request.length;
    }
    assert.equal(totalItems, signatures.length);

    const hitsBeforeEmpty = server.hits;
    assert.deepEqual(await rpc.transactions([]), []);
    assert.equal(server.hits, hitsBeforeEmpty);
  } finally {
    await server.close();
  }
});

test("rpc.transactions() falls back to single getTransaction calls when server rejects batches", async () => {
  const signatures = ["sig-a", "sig-b", "sig-c"];
  const slots = new Map(signatures.map((sig, index) => [sig, 301 + index]));

  const server = await startMock((body, _req, res) => {
    if (Array.isArray(body)) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Batch requests are not supported" },
      });
      return;
    }
    const req = body as JsonRpcRequest;
    const sig = String(req.params?.[0] ?? "");
    sendJson(res, 200, { jsonrpc: "2.0", id: req.id ?? 1, result: makeRawTx(sig, slots.get(sig) ?? 300) });
  });

  try {
    const rpc = new Rpc([server.url]);
    const txs = await rpc.transactions(signatures, "finalized");

    assert.deepEqual(
      txs.map((tx) => tx?.signature ?? null),
      signatures,
    );
    assert.equal(txs[0]?.slot, 301);
    assert.equal(txs[2]?.slot, 303);

    const batchRequests = server.requests.filter((request) => Array.isArray(request));
    const singleRequests = server.requests.filter((request): request is JsonRpcRequest => !Array.isArray(request));
    assert.ok(batchRequests.length >= 1, "expected at least one batch attempt before falling back");
    assert.equal(singleRequests.length, signatures.length);
    for (const single of singleRequests) {
      assert.equal(single.method, "getTransaction");
      const opts = single.params?.[1] as { commitment?: string } | undefined;
      assert.equal(opts?.commitment, "finalized");
    }
  } finally {
    await server.close();
  }
});

test("activeUrl strips query parameters and errors never leak secret query params", async () => {
  const primary = await startMock((_body, _req, res) => {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("Forbidden");
  });
  const secondary = await startMock((body, _req, res) => {
    const id = (body as JsonRpcRequest).id ?? 1;
    sendJson(res, 200, { jsonrpc: "2.0", id, result: 42 });
  });
  let leakySecretUrl = "";
  const leaky = await startMock((body, _req, res) => {
    const id = (body as JsonRpcRequest).id ?? 1;
    sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32002,
        message: `upstream rejected ${leakySecretUrl} (api-key=super-secret-helius-key)`,
      },
    });
  });
  leakySecretUrl = `${leaky.url}?api-key=super-secret-helius-key&token=another-secret-token`;

  try {
    // Acquire an ephemeral localhost address and close it immediately for an offline network error.
    const temp = await startMock((_body, _req, res) => res.end());
    const closedSecretUrl = `${temp.url}?api-key=dead-secret-999&token=dead-tok-888`;
    await temp.close();

    const primarySecretUrl = `${primary.url}?api-key=primary-secret-111&token=primary-tok-aaa`;
    const secondarySecretUrl = `${secondary.url}?api-key=secondary-secret-222&token=secondary-tok-bbb`;
    const failoverRpc = new Rpc([primarySecretUrl, secondarySecretUrl]);

    assert.equal(failoverRpc.activeUrl, primary.url);
    assert.ok(!failoverRpc.activeUrl.includes("primary-secret-111"));
    assert.ok(!failoverRpc.activeUrl.includes("primary-tok-aaa"));
    assert.ok(!failoverRpc.activeUrl.includes("?"));

    assert.equal(await failoverRpc.call<number>("getSlot", []), 42);
    assert.equal(failoverRpc.activeUrl, secondary.url);
    assert.ok(!failoverRpc.activeUrl.includes("secondary-secret-222"));
    assert.ok(!failoverRpc.activeUrl.includes("secondary-tok-bbb"));
    assert.ok(!failoverRpc.activeUrl.includes("?"));

    const leakyRpc = new Rpc(leakySecretUrl);
    assert.equal(leakyRpc.activeUrl, leaky.url);
    await assert.rejects(
      () => leakyRpc.call("sendTransaction", ["00"], { retries: 0 }),
      (error: unknown) => {
        assert.ok(error instanceof RpcError);
        assert.ok(!error.message.includes("super-secret-helius-key"), error.message);
        assert.ok(!error.message.includes("another-secret-token"), error.message);
        assert.ok(!error.message.includes("?api-key="), error.message);
        return true;
      },
    );

    const deadRpc = new Rpc([closedSecretUrl]);
    await assert.rejects(
      () => deadRpc.call("getSlot", [], { retries: 0, timeoutMs: 2_000 }),
      (error: unknown) => {
        assert.ok(error instanceof RpcError);
        assert.ok(!error.message.includes("dead-secret-999"), error.message);
        assert.ok(!error.message.includes("dead-tok-888"), error.message);
        assert.ok(!error.message.includes("?api-key="), error.message);
        return true;
      },
    );
  } finally {
    await Promise.all([primary.close(), secondary.close(), leaky.close()]);
  }
});
