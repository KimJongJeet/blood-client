import { isTooMuch } from "@/lib/pace";

export const dynamic = "force-dynamic";

export const MAX_STUDIO_SOURCE_BYTES = 32 * 1024;
export const AWAY = "The studio cannot build right now.";
/** Far more than anybody clicks. It only slows down a script: who gets the compiler is decided by the line in front of it. */
const STUDIO_RATE_LIMIT_PER_MIN = 600;
const PROXY_TIMEOUT_MS = 6_000;
/** A program may wait twenty seconds for its turn: with less patience than this a busy compiler looks like none at all. */
const WORK_TIMEOUT_MS = 45_000;
export const maxDuration = 60;

const FORBIDDEN_SANDBOX_TOKENS: readonly [string, string][] = [
  ["allow_ffi", "manifest escalation `allow_ffi` is forbidden in Blood Studio"],
  ["allow_callbacks", "manifest escalation `allow_callbacks` is forbidden in Blood Studio"],
  ["std.os.Libc", "direct `std.os.Libc` host FFI is forbidden in Blood Studio"],
  ["std.os.unix", "direct `std.os.unix` access is forbidden in Blood Studio"],
  ["std.os.win", "direct `std.os.win` access is forbidden in Blood Studio"],
  ["std.sys.Process", "host `std.sys.Process` spawning is forbidden in Blood Studio"],
  ["std.sys.Fs", "host `std.sys.Fs` filesystem access is forbidden in Blood Studio"],
  ["std.sys.Net", "host `std.sys.Net` network access is forbidden in Blood Studio"],
  ["std.sys.Host", "ambient `std.sys.Host` wiring is forbidden in Blood Studio"],
  ["std.rt.", "internal runtime hook `std.rt.*` is forbidden in Blood Studio"],
  ["@c_fn", "raw `@c_fn` callback attribute is forbidden in Blood Studio"],
];

export interface StudioSourceValidation {
  ok: boolean;
  code?: string;
  error?: string;
  status?: number;
}

export function validateStudioSource(source: string): StudioSourceValidation {
  if (typeof source !== "string" || source.trim().length === 0) {
    return { ok: false, code: "empty_source", error: "Source code cannot be empty.", status: 400 };
  }
  const byteLen = new TextEncoder().encode(source).byteLength;
  if (byteLen > MAX_STUDIO_SOURCE_BYTES) {
    return {
      ok: false,
      code: "source_too_large",
      error: `Source size ${byteLen} bytes exceeds the 32 KB (${MAX_STUDIO_SOURCE_BYTES} bytes) sandbox limit.`,
      status: 413,
    };
  }
  for (const [needle, reason] of FORBIDDEN_SANDBOX_TOKENS) {
    if (source.includes(needle)) {
      return { ok: false, code: "sandbox_forbidden_token", error: reason, status: 400 };
    }
  }
  for (const rawLine of source.split("\n")) {
    const code = rawLine.split("//")[0].trim();
    if (code.startsWith("import ") || code.startsWith("use ") || code.startsWith("#include")) {
      return {
        ok: false,
        code: "forbidden_import",
        error: "External imports are forbidden in Blood Studio; Blood uses namespaces with zero ambient imports.",
        status: 400,
      };
    }
  }
  return { ok: true };
}

function getCompilerUrl(): string {
  const raw = process.env.STUDIO_COMPILER_URL?.trim() ?? "";
  return raw.replace(/\/+$/, "");
}

export function resolveStudioEndpoint(compilerUrl: string, action: string): string {
  return `${compilerUrl.replace(/\/+$/, "")}/${action.replace(/^\/+/, "")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function proxyToStudioBackend(
  compilerUrl: string,
  action: string,
  method: "GET" | "POST",
  body?: unknown,
  visitor = "",
): Promise<{ status: number; data: unknown } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), method === "POST" ? WORK_TIMEOUT_MS : PROXY_TIMEOUT_MS);
  try {
    const res = await fetch(resolveStudioEndpoint(compilerUrl, action), {
      method,
      // All of our visitors come to the compiler from the few addresses of this server. It has to know them apart.
      headers: method === "POST" ? { "content-type": "application/json", "x-studio-visitor": visitor } : undefined,
      body: method === "POST" ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      cache: "no-store",
    });
    const text = await res.text();
    try {
      return { status: res.status, data: JSON.parse(text) };
    } catch {
      return { status: res.status, data: { ok: false, error: text || "Invalid upstream response" } };
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function answer(body: object, status: number, mode: string): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", "X-Blood-Studio-Mode": mode } });
}

/** What is said while the compiler is not reached. Nothing recorded ever stands in for it. */
const away = () => answer({ ok: false, code: "compiler_away", error: AWAY, compilerConnected: false, sandboxed: false, mode: "away" }, 503, "away");

type Call = { params: Promise<{ action: string }> };

export async function GET(request: Request, { params }: Call) {
  if (isTooMuch(request, "blood-studio-get", STUDIO_RATE_LIMIT_PER_MIN)) return answer({ ok: false, code: "rate_limited", error: "Rate limit exceeded." }, 429, "limit");
  const { action } = await params;
  if (action !== "health") return answer({ ok: false, code: "unknown_action", error: `Unsupported GET studio action: ${action}` }, 404, "error");

  const compilerUrl = getCompilerUrl();
  const upstream = compilerUrl ? await proxyToStudioBackend(compilerUrl, "health", "GET") : null;
  if (upstream?.status !== 200 || !isRecord(upstream.data)) return away();
  const { data } = upstream;
  const sandboxed = typeof data.sandboxed === "boolean" ? data.sandboxed : Boolean(data.bwrap_enabled && data.bwrap_available);
  const mode = data.mode === "sandbox_unavailable" ? "sandbox_unavailable" : sandboxed ? "live_sandboxed" : "live_unsandboxed_dev";
  return answer({ ...data, mode, sandboxed, compilerConnected: true }, 200, mode);
}

export async function POST(request: Request, { params }: Call) {
  if (isTooMuch(request, "blood-studio-post", STUDIO_RATE_LIMIT_PER_MIN)) return answer({ ok: false, code: "rate_limited", error: "Rate limit exceeded." }, 429, "limit");
  const { action } = await params;
  if (action !== "check" && action !== "compile" && action !== "run") return answer({ ok: false, code: "unknown_action", error: `Unsupported POST studio action: ${action}` }, 404, "error");

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return answer({ ok: false, code: "invalid_json", error: "Malformed JSON request body." }, 400, "error");
  }
  if (!isRecord(body)) return answer({ ok: false, code: "invalid_json", error: "Expected JSON object body." }, 400, "error");

  const source = typeof body.source === "string" ? body.source : "";
  if (action !== "run" || source) {
    const validation = validateStudioSource(source);
    if (!validation.ok) return answer({ ok: false, code: validation.code, error: validation.error, mode: "sandbox" }, validation.status ?? 400, "sandbox");
  }

  const compilerUrl = getCompilerUrl();
  const upstream = compilerUrl ? await proxyToStudioBackend(compilerUrl, action, "POST", body, request.headers.get("x-real-ip") ?? "") : null;
  if (!upstream) return away();
  const data = isRecord(upstream.data) ? upstream.data : { ok: false, error: "Invalid upstream response" };
  // The compiler builds nothing without its sandbox, and says so.
  if (upstream.status === 503 && data.code === "SANDBOX_UNAVAILABLE") return answer({ ...data, ok: false, mode: "sandbox_unavailable", sandboxed: false, compilerConnected: true }, 503, "sandbox_unavailable");
  if (upstream.status >= 502) return away();
  const sandboxed = data.sandboxed !== false;
  const mode = sandboxed ? "live_sandboxed" : "live_unsandboxed_dev";
  return answer({ ...data, mode, sandboxed, compilerConnected: true }, upstream.status, mode);
}
