"use client";

import NumberFlow from "@number-flow/react";
import { Check, Copy } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { Figures } from "@/components/Figures";
import { VenueMark } from "@/components/icons/BrandIcons";
import { TerminalGlyph } from "@/components/icons/TerminalIcons";
import { Panorama } from "@/components/Panorama";
import { Falling } from "@/components/shreds/Falling";
import { ARRIVALS_URL, Echo, pace, readArrivals } from "@/lib/arrivals";
import { toClipboard } from "@/lib/clipboard";
import { atNode } from "@/lib/door";
import { Downpour } from "@/lib/downpour";
import { ORIGIN } from "@/lib/trade-origin";

// --- PURE_TESTABLE_BEGIN ---

export const SHREDSTREAM_ENDPOINT = "https://shreds.bloodclient.app";
export const SHREDSTREAM_GRPC_HOST = "shreds.bloodclient.app:443";
export const SHREDSTREAM_METHOD = "shredstream.ShredstreamProxy/SubscribeEntries";
export const PROGRAM_FILTER_HEADER = "x-blood-program-filter";

export type MigrationLang = "rust" | "typescript" | "grpcurl";

export interface ShredProgramSpec {
  id: string;
  name: string;
  shortLabel: string;
  programId: string;
  category: string;
}

export const SHRED_PROGRAMS: readonly ShredProgramSpec[] = [
  {
    id: "pumpfun",
    name: "Pump.fun",
    shortLabel: "Pump.fun",
    programId: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
    category: "Bonding Curve",
  },
  {
    id: "pumpswap",
    name: "PumpSwap",
    shortLabel: "PumpSwap",
    programId: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
    category: "AMM Pool",
  },
  {
    id: "raydium",
    name: "Raydium AMM v4",
    shortLabel: "Raydium",
    programId: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
    category: "AMM Pool",
  },
  {
    id: "meteora",
    name: "Meteora DLMM",
    shortLabel: "Meteora",
    programId: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
    category: "DLMM Pool",
  },
  {
    id: "jupiter",
    name: "Jupiter v6",
    shortLabel: "Jupiter",
    programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
    category: "Aggregator",
  },
  {
    id: "bloodamm",
    name: "Blood AMM",
    shortLabel: "Blood AMM",
    programId: "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm",
    category: "Native AMM",
  },
] as const;

export interface ProgramFilterHeaderResult {
  headerName: string;
  headerValue: string;
  programIds: string[];
  selectedNames: string[];
  count: number;
}

const PROGRAM_BY_ID = new Map<string, ShredProgramSpec>(
  SHRED_PROGRAMS.map((p) => [p.id, p]),
);

/**
 * Builds the `x-blood-program-filter` gRPC metadata header from selected program IDs or preset keys.
 * Preserves canonical ordering from `SHRED_PROGRAMS` and deduplicates repeated inputs.
 */
export function buildProgramFilterHeader(
  selectedIds: readonly string[],
): ProgramFilterHeaderResult {
  const wanted = new Set<string>();
  for (const raw of selectedIds) {
    const key = raw.trim();
    if (!key) continue;
    if (PROGRAM_BY_ID.has(key)) {
      wanted.add(key);
    } else {
      const byPubkey = SHRED_PROGRAMS.find((p) => p.programId === key);
      if (byPubkey) wanted.add(byPubkey.id);
    }
  }

  const ordered = SHRED_PROGRAMS.filter((p) => wanted.has(p.id));
  const programIds = ordered.map((p) => p.programId);
  const selectedNames = ordered.map((p) => p.shortLabel);

  return {
    headerName: PROGRAM_FILTER_HEADER,
    headerValue: programIds.join(","),
    programIds,
    selectedNames,
    count: programIds.length,
  };
}

/**
 * Generates copy-pasteable 1-line drop-in Jito ShredStream migration snippets in Rust (`tonic`),
 * TypeScript (`@grpc/grpc-js`), and `grpcurl`, dynamically embedding `x-blood-program-filter`.
 */
export function buildMigrationSnippets(
  selectedIds: readonly string[],
): Record<MigrationLang, string> {
  const filter = buildProgramFilterHeader(selectedIds);
  const hasFilter = filter.count > 0;
  const commentLabel = hasFilter ? filter.selectedNames.join(", ") : "full unfiltered stream";

  const rust = hasFilter
    ? `use tonic::{metadata::MetadataValue, Request};
use jito_protos::shredstream::{
    shredstream_proxy_client::ShredstreamProxyClient,
    SubscribeEntriesRequest,
};

// Replace deprecated jito-labs/shredstream-proxy with 1 line:
let mut client = ShredstreamProxyClient::connect(
    "${SHREDSTREAM_ENDPOINT}"
).await?;

let mut req = Request::new(SubscribeEntriesRequest {});
// Server-side filter (${commentLabel}):
req.metadata_mut().insert(
    "${PROGRAM_FILTER_HEADER}",
    MetadataValue::try_from(
        "${filter.headerValue}"
    )?,
);

let mut stream = client.subscribe_entries(req).await?.into_inner();
while let Some(entry) = stream.message().await? {
    println!("slot={} bytes={}", entry.slot, entry.entries.len());
}`
    : `use tonic::Request;
use jito_protos::shredstream::{
    shredstream_proxy_client::ShredstreamProxyClient,
    SubscribeEntriesRequest,
};

// Replace deprecated jito-labs/shredstream-proxy with 1 line:
let mut client = ShredstreamProxyClient::connect(
    "${SHREDSTREAM_ENDPOINT}"
).await?;

let req = Request::new(SubscribeEntriesRequest {});
let mut stream = client.subscribe_entries(req).await?.into_inner();
while let Some(entry) = stream.message().await? {
    println!("slot={} bytes={}", entry.slot, entry.entries.len());
}`;

  const typescript = hasFilter
    ? `import * as grpc from "@grpc/grpc-js";
import { ShredstreamProxyClient } from "./generated/shredstream";

// Replace deprecated jito-labs/shredstream-proxy with 1 line:
const client = new ShredstreamProxyClient(
  "${SHREDSTREAM_GRPC_HOST}",
  grpc.credentials.createSsl(),
);

// Server-side filter (${commentLabel}):
const metadata = new grpc.Metadata();
metadata.add(
  "${PROGRAM_FILTER_HEADER}",
  "${filter.headerValue}",
);

const stream = client.SubscribeEntries({}, metadata);
stream.on("data", (entry: { slot: string; entries: Buffer }) => {
  console.log({ slot: entry.slot, bytes: entry.entries.length });
});`
    : `import * as grpc from "@grpc/grpc-js";
import { ShredstreamProxyClient } from "./generated/shredstream";

// Replace deprecated jito-labs/shredstream-proxy with 1 line:
const client = new ShredstreamProxyClient(
  "${SHREDSTREAM_GRPC_HOST}",
  grpc.credentials.createSsl(),
);

const stream = client.SubscribeEntries({});
stream.on("data", (entry: { slot: string; entries: Buffer }) => {
  console.log({ slot: entry.slot, bytes: entry.entries.length });
});`;

  const grpcurl = hasFilter
    ? `# Server-side filter (${commentLabel})
grpcurl -d '{}' \\
  -H "${PROGRAM_FILTER_HEADER}: ${filter.headerValue}" \\
  ${SHREDSTREAM_GRPC_HOST} \\
  ${SHREDSTREAM_METHOD}`
    : `# Full unfiltered mainnet entry stream
grpcurl -d '{}' \\
  ${SHREDSTREAM_GRPC_HOST} \\
  ${SHREDSTREAM_METHOD}`;

  return { rust, typescript, grpcurl };
}

// --- PURE_TESTABLE_END ---

const POLL_MS = 1_100;
/** Seconds between a shred that comes in and its drop, so that no answer is late for its rain. */
const BEHIND = 2.4;

/** The pieces of every block as our node gets them: a rain to catch, and the address where a program catches it. */
export function ShredStreamClient() {
  const [rain] = useState(() => new Downpour());
  const [seen, setSeen] = useState<{ pace: number | null; took: number | null }>({ pace: null, took: null });
  const [caught, setCaught] = useState(0);

  useEffect(() => {
    const echo = new Echo(BEHIND);
    const poll = async () => {
      if (document.hidden) return;
      const answer = await fetch(atNode(ARRIVALS_URL), { cache: "no-store", signal: AbortSignal.timeout(3_000) }).then((r) => (r.ok ? r.json() : null), () => null);
      const arrivals = readArrivals(answer);
      if (!arrivals.length) return;
      echo.hear(arrivals, performance.now() / 1000);
      rain.hear(arrivals, echo);
      const last = arrivals.findLast(({ whole, first }) => whole !== null && first !== null);
      setSeen((had) => ({ pace: pace(arrivals) ?? had.pace, took: last ? Math.round((last.whole! - last.first!) * 1000) : had.took }));
    };
    void poll();
    const asks = setInterval(() => void poll(), POLL_MS);
    const counts = setInterval(() => setCaught(rain.caught), 400);
    return () => {
      clearInterval(asks);
      clearInterval(counts);
    };
  }, [rain]);

  const hold = (event: React.PointerEvent<HTMLElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    rain.hold((event.clientX - left) / width);
  };

  return (
    <>
      <div onPointerMove={hold} onPointerDown={hold} className="touch-pan-y">
        <Panorama title="Shreds" lead="Catch the blocks while they still fall." show={rain}>
          <Address />
        </Panorama>
      </div>
      <Figures
        items={[
          [seen.pace ? <NumberFlow key="pace" value={seen.pace} locales="en-US" /> : "…", "shreds a second"],
          [seen.took ? <NumberFlow key="took" value={seen.took} suffix=" ms" locales="en-US" /> : "…", "for the last block"],
          [<NumberFlow key="caught" value={caught} locales="en-US" />, "in your glass"],
        ]}
      />
      <div className="mt-5 grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,1.42fr)_minmax(0,1fr)]">
        <Connect />
        <Falling rain={rain} />
      </div>
    </>
  );
}

function useCopied(): [done: boolean, copy: (text: string) => void] {
  const [done, setDone] = useState(false);
  const back = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(back.current), []);
  return [done, (text) => void toClipboard(text).then((worked) => {
    if (!worked) return;
    setDone(true);
    clearTimeout(back.current);
    back.current = setTimeout(() => setDone(false), 1_600);
  })];
}

function Address() {
  const [done, copy] = useCopied();
  return (
    <div className="flex h-[58px] w-[min(385px,100vw-76px)] items-center gap-2 rounded-[13px] border border-white/25 bg-black/80 pl-4 pr-1.5">
      <span className="min-w-0 flex-1 truncate text-[16px] font-semibold sm:text-[19px]">{SHREDSTREAM_GRPC_HOST}</span>
      <button type="button" onClick={() => copy(SHREDSTREAM_GRPC_HOST)} aria-label="Copy the address" className="flex h-[46px] min-w-[46px] items-center justify-center gap-2 rounded-[10px] bg-blood text-base font-[650] text-white sm:px-4">
        {done ? <Check size={18} weight="bold" /> : <Copy size={18} weight="bold" />} <span className="max-sm:hidden">{done ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );
}

const LANGUAGES: [MigrationLang, string][] = [["rust", "Rust"], ["typescript", "TypeScript"], ["grpcurl", "grpcurl"]];

/** The code that a program connects with, for all of the stream or only for some programs. */
function Connect() {
  const [only, setOnly] = useState<string[]>([]);
  const [language, setLanguage] = useState<MigrationLang>("rust");
  const [done, copy] = useCopied();
  const code = buildMigrationSnippets(only)[language];
  const big = (on: boolean) => `flex h-[50px] items-center gap-2.5 rounded-[13px] px-4 text-[17px] font-semibold transition-colors ${on ? "bg-bone text-[#a90f1b]" : "bg-white/8 text-white hover:bg-white/14"}`;
  return (
    <section className="card p-5 sm:p-8">
      <h2 className="font-display text-[28px] leading-[1.13]">Connect</h2>
      <div className="mt-5 flex flex-wrap gap-2.5">
        <button type="button" aria-pressed={!only.length} onClick={() => setOnly([])} className={big(!only.length)}>Everything</button>
        {SHRED_PROGRAMS.map(({ id, shortLabel }) => {
          const on = only.includes(id);
          return (
            <button key={id} type="button" aria-pressed={on} onClick={() => setOnly(on ? only.filter((one) => one !== id) : [...only, id])} className={big(on)}>
              {id === "jupiter" ? <TerminalGlyph code={ORIGIN.JUPITER} size={22} /> : <VenueMark venue={shortLabel} size={22} />} {shortLabel}
            </button>
          );
        })}
      </div>
      <div className="mt-5 flex items-center justify-between gap-4">
        <div className="flex gap-5">
          {LANGUAGES.map(([key, name]) => (
            <button key={key} type="button" aria-pressed={language === key} onClick={() => setLanguage(key)} className={`h-11 text-[18px] font-semibold ${language === key ? "text-white" : "text-white/50 hover:text-white"}`}>{name}</button>
          ))}
        </div>
        <button type="button" onClick={() => copy(code)} className="h-11 text-[17px] font-semibold text-accent hover:text-white">{done ? "Copied" : "Copy"}</button>
      </div>
      <pre className="mt-2 overflow-x-auto rounded-[13px] bg-black p-5 font-mono text-[15px] leading-[1.7] text-[#ffdac8]">{code}</pre>
    </section>
  );
}
