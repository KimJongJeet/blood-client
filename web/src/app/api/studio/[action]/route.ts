import {
  annotateSbpfDisassembly,
  findPresetById,
  matchPreverifiedSource,
  STUDIO_PRESETS,
  type StudioPreset,
} from "@/components/studio/presets";
import { isTooMuch } from "@/lib/pace";

export const dynamic = "force-dynamic";

export const MAX_STUDIO_SOURCE_BYTES = 32 * 1024;
export const OFFLINE_COMPILER_NOTICE =
  "Your own code cannot be compiled right now. The six programs of the studio still open and run.";
const STUDIO_RATE_LIMIT_PER_MIN = 120;
const PROXY_TIMEOUT_MS = 6_000;
/** A step of the compiler may wait ten seconds for its turn and run for twenty: with less patience than this a busy compiler looks like none at all. */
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

function preverifiedCheckPayload(preset: StudioPreset, variant: "safe" | "exploit") {
  const isExploit = variant === "exploit";
  return {
    ok: !isExploit,
    elapsed_ms: isExploit
      ? (preset.preverified.exploitCheckMs ?? 23)
      : preset.preverified.safeCheckMs,
    cache_hit: true,
    sha256: `preset-preview-${preset.id}-${variant}`,
    blood_version: "0.0.23",
    diagnostics: isExploit ? preset.preverified.exploitDiagnostics : [],
    mode: "preset_preview",
    sandboxed: false,
    compilerConnected: false,
    notice: OFFLINE_COMPILER_NOTICE,
    preset_id: preset.id,
    variant,
  };
}

function preverifiedCompilePayload(preset: StudioPreset, variant: "safe" | "exploit") {
  if (variant === "exploit") {
    return {
      ok: false,
      elapsed_ms: preset.preverified.exploitCheckMs ?? 23,
      cache_hit: true,
      sha256: `preset-preview-${preset.id}-exploit`,
      blood_version: "0.0.23",
      llvm_ir: "",
      ir_stats: { globals_count: 0, tls_count: 0, function_count: 0, ir_lines: 0 },
      disassembly: "",
      annotated_disassembly: "",
      syscalls_used: [],
      elf_sections: [],
      elf_size_bytes: 0,
      text_size_bytes: 0,
      rodata_size_bytes: 0,
      rent_exempt_lamports: 0,
      rent_exempt_sol: 0,
      so_base64: "",
      diagnostics: preset.preverified.exploitDiagnostics,
      error: "Blood 0.0.23 refused compilation at type/safety check.",
      mode: "preset_preview",
      sandboxed: false,
      compilerConnected: false,
      notice: OFFLINE_COMPILER_NOTICE,
    };
  }
  const { annotated, syscalls } = annotateSbpfDisassembly(preset.preverified.disassembly);
  return {
    ok: true,
    elapsed_ms: preset.preverified.compileMs,
    cold_compile_ms: preset.preverified.compileMs,
    cache_hit: true,
    sha256: `preset-preview-${preset.id}-safe`,
    blood_version: "0.0.23",
    llvm_ir: preset.preverified.llvmIr,
    ir_stats: {
      globals_count: preset.preverified.irStats.globalsCount,
      tls_count: preset.preverified.irStats.tlsCount,
      function_count: preset.preverified.irStats.functionCount,
      ir_lines: preset.preverified.irStats.irLines,
    },
    disassembly: preset.preverified.disassembly,
    annotated_disassembly: annotated,
    syscalls_used: syscalls.map((s) => ({
      hash_hex: s.hashHex,
      name: s.name,
      count: s.count,
    })),
    elf_sections: preset.preverified.elfSections,
    elf_size_bytes: preset.preverified.elfSizeBytes,
    text_size_bytes: preset.preverified.textSizeBytes,
    rodata_size_bytes: preset.preverified.rodataSizeBytes,
    rent_exempt_lamports: preset.preverified.rentExemptLamports,
    rent_exempt_sol: preset.preverified.rentExemptSol,
    so_base64: preset.preverified.soBase64,
    diagnostics: [],
    error: null,
    mode: "preset_preview",
    sandboxed: false,
    compilerConnected: false,
    notice: OFFLINE_COMPILER_NOTICE,
  };
}

function preverifiedRunPayload(preset: StudioPreset) {
  const run = preset.preverified.svmRun;
  return {
    ok: run.ok,
    elapsed_ms: 4,
    compute_units: run.computeUnits,
    compute_budget: run.computeBudget,
    return_code: run.returnCode,
    outcome: run.outcome,
    logs: run.logs,
    account_delta: run.accountDelta,
    error: null,
    mode: "preset_preview",
    sandboxed: false,
    compilerConnected: false,
    notice: OFFLINE_COMPILER_NOTICE,
  };
}

async function proxyToStudioBackend(
  compilerUrl: string,
  action: string,
  method: "GET" | "POST",
  body?: unknown,
): Promise<{ status: number; data: unknown } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), method === "POST" ? WORK_TIMEOUT_MS : PROXY_TIMEOUT_MS);
  try {
    const res = await fetch(resolveStudioEndpoint(compilerUrl, action), {
      method,
      headers: method === "POST" ? { "content-type": "application/json" } : undefined,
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

function jsonWithMode(body: unknown, status: number, mode: string): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Blood-Studio-Mode": mode,
    },
  });
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ action: string }> },
) {
  if (isTooMuch(request, "blood-studio-get", STUDIO_RATE_LIMIT_PER_MIN)) {
    return jsonWithMode({ ok: false, code: "rate_limited", error: "Rate limit exceeded." }, 429, "limit");
  }
  const { action } = await params;

  if (action === "presets") {
    return jsonWithMode(
      {
        ok: true,
        blood_version: "0.0.23",
        mode: "preset_preview",
        presets: STUDIO_PRESETS.map((p) => ({
          id: p.id,
          title: p.title,
          shortTitle: p.shortTitle,
          category: p.category,
          summary: p.summary,
          hasExploit: Boolean(p.exploitSource),
          expectedErrorCode: p.expectedErrorCode,
          elfSizeBytes: p.preverified.elfSizeBytes,
          computeUnits: p.preverified.svmRun.computeUnits,
        })),
      },
      200,
      "preset_preview",
    );
  }

  if (action === "health") {
    const compilerUrl = getCompilerUrl();
    if (compilerUrl) {
      const upstream = await proxyToStudioBackend(compilerUrl, "health", "GET");
      if (upstream && upstream.status === 200 && isRecord(upstream.data)) {
        const upstreamSandboxed =
          typeof upstream.data.sandboxed === "boolean"
            ? upstream.data.sandboxed
            : Boolean(upstream.data.bwrap_enabled && upstream.data.bwrap_available);
        const upstreamMode =
          upstream.data.mode === "sandbox_unavailable"
            ? "sandbox_unavailable"
            : upstreamSandboxed
              ? "live_sandboxed"
              : "live_unsandboxed_dev";
        return jsonWithMode(
          {
            ...upstream.data,
            mode: upstreamMode,
            sandboxed: upstreamSandboxed,
            compilerConnected: true,
            live_backend_configured: true,
            live_backend_online: true,
            preverified_presets: STUDIO_PRESETS.length,
          },
          200,
          upstreamMode,
        );
      }
      return jsonWithMode(
        {
          ok: true,
          service: "blood-studio",
          blood_version: "0.0.23",
          mode: "preset_preview",
          sandboxed: false,
          compilerConnected: false,
          live_backend_configured: true,
          live_backend_online: false,
          preverified_presets: STUDIO_PRESETS.length,
          notice: OFFLINE_COMPILER_NOTICE,
        },
        200,
        "preset_preview",
      );
    }
    return jsonWithMode(
      {
        ok: true,
        service: "blood-studio",
        blood_version: "0.0.23",
        mode: "preset_preview",
        sandboxed: false,
        compilerConnected: false,
        live_backend_configured: false,
        live_backend_online: false,
        preverified_presets: STUDIO_PRESETS.length,
        notice: OFFLINE_COMPILER_NOTICE,
      },
      200,
      "preset_preview",
    );
  }

  return jsonWithMode(
    { ok: false, code: "unknown_action", error: `Unsupported GET studio action: ${action}` },
    404,
    "error",
  );
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ action: string }> },
) {
  if (isTooMuch(request, "blood-studio-post", STUDIO_RATE_LIMIT_PER_MIN)) {
    return jsonWithMode({ ok: false, code: "rate_limited", error: "Rate limit exceeded." }, 429, "limit");
  }
  const { action } = await params;
  if (action !== "check" && action !== "compile" && action !== "run") {
    return jsonWithMode(
      { ok: false, code: "unknown_action", error: `Unsupported POST studio action: ${action}` },
      404,
      "error",
    );
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonWithMode({ ok: false, code: "invalid_json", error: "Expected JSON object body." }, 400, "error");
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonWithMode({ ok: false, code: "invalid_json", error: "Malformed JSON request body." }, 400, "error");
  }

  const source = typeof body.source === "string" ? body.source : "";
  const presetId = typeof body.presetId === "string" ? body.presetId : "";
  const soBase64 = typeof body.so_base64 === "string" ? body.so_base64 : "";

  if (action === "check" || action === "compile" || source.length > 0) {
    const validation = validateStudioSource(source);
    if (!validation.ok) {
      return jsonWithMode(
        { ok: false, code: validation.code, error: validation.error, mode: "sandbox" },
        validation.status ?? 400,
        "sandbox",
      );
    }
  }

  // Proxy directly to bare-metal studio/ compiler microservice when STUDIO_COMPILER_URL is configured.
  const compilerUrl = getCompilerUrl();
  if (compilerUrl) {
    const upstream = await proxyToStudioBackend(compilerUrl, action, "POST", body);
    if (upstream) {
      const upstreamObj = isRecord(upstream.data) ? upstream.data : { ok: false, error: "Invalid upstream response" };
      if (upstream.status === 503 && upstreamObj.code === "SANDBOX_UNAVAILABLE") {
        return jsonWithMode(
          {
            ...upstreamObj,
            ok: false,
            mode: "sandbox_unavailable",
            sandboxed: false,
            compilerConnected: true,
          },
          503,
          "sandbox_unavailable",
        );
      }
      if (upstream.status < 502) {
        const sandboxed = upstreamObj.sandboxed === false ? false : true;
        const mode = sandboxed ? "live_sandboxed" : "live_unsandboxed_dev";
        return jsonWithMode(
          {
            ...upstreamObj,
            mode,
            sandboxed,
            compilerConnected: true,
          },
          upstream.status,
          mode,
        );
      }
    }
  }

  // Honest preset preview fallback when live compiler backend is unconfigured or unreachable.
  // Never claims a pre-compiled preset artifact is a live compilation.
  if (action === "check" || action === "compile") {
    const matched = matchPreverifiedSource(source);
    if (matched) {
      const payload =
        action === "check"
          ? preverifiedCheckPayload(matched.preset, matched.variant)
          : preverifiedCompilePayload(matched.preset, matched.variant);
      return jsonWithMode(payload, 200, "preset_preview");
    }
  } else if (action === "run") {
    const matchedBySource = source ? matchPreverifiedSource(source) : null;
    if (matchedBySource && matchedBySource.variant === "safe") {
      return jsonWithMode(preverifiedRunPayload(matchedBySource.preset), 200, "preset_preview");
    }
    if (matchedBySource && matchedBySource.variant === "exploit") {
      return jsonWithMode(
        {
          ok: false,
          code: "compile_refused",
          error: "Cannot execute in Blood SVM: Blood 0.0.23 refused this exploit at compile time.",
          diagnostics: matchedBySource.preset.preverified.exploitDiagnostics,
          mode: "preset_preview",
          sandboxed: false,
          compilerConnected: false,
          notice: OFFLINE_COMPILER_NOTICE,
        },
        200,
        "preset_preview",
      );
    }
    const presetById = presetId ? findPresetById(presetId) : undefined;
    if (presetById && (!soBase64 || soBase64 === presetById.preverified.soBase64)) {
      return jsonWithMode(preverifiedRunPayload(presetById), 200, "preset_preview");
    }
    const presetByElf = soBase64
      ? STUDIO_PRESETS.find((p) => p.preverified.soBase64 === soBase64)
      : undefined;
    if (presetByElf) {
      return jsonWithMode(preverifiedRunPayload(presetByElf), 200, "preset_preview");
    }
  }

  // Clear, honest status when custom user edits are submitted without a live sandboxed compiler backend.
  return jsonWithMode(
    {
      ok: false,
      backend_offline: true,
      compilerConnected: false,
      sandboxed: false,
      live_backend_configured: Boolean(compilerUrl),
      mode: "preset_preview",
      code: "live_compiler_offline",
      error: OFFLINE_COMPILER_NOTICE,
      notice: OFFLINE_COMPILER_NOTICE,
    },
    503,
    "preset_preview",
  );
}
