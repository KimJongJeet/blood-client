"use client";

import { Check, Copy } from "@phosphor-icons/react";
import { Fragment, useState } from "react";
import { curlOf, GRPC_ENDPOINT, questionOf, RPC_ENDPOINT, WS_ENDPOINT } from "@/lib/ask-rpc";
import { useCopied } from "@/lib/use-copied";

const PLACES: [name: string, address: string][] = [["RPC", RPC_ENDPOINT], ["WebSocket", WS_ENDPOINT], ["gRPC", GRPC_ENDPOINT]];

const CODE: [name: string, code: string][] = [
  ["curl", curlOf(questionOf("getSlot", []))],
  ["web3.js", `import { Connection } from "@solana/web3.js";

const connection = new Connection("${RPC_ENDPOINT}", {
  wsEndpoint: "${WS_ENDPOINT}",
});

console.log(await connection.getSlot());`],
  ["WebSocket", `const socket = new WebSocket("${WS_ENDPOINT}");

socket.onopen = () => socket.send(JSON.stringify({
  jsonrpc: "2.0", id: 1, method: "slotSubscribe", params: [],
}));
socket.onmessage = ({ data }) => console.log(JSON.parse(data));`],
  ["gRPC", `import { Client, credentials } from "@grpc/grpc-js";

const client = new Client("${GRPC_ENDPOINT}", credentials.createSsl());
const bytes = (message) => message;

client
  .makeServerStreamRequest("/shredstream.ShredstreamProxy/SubscribeEntries", bytes, bytes, Buffer.alloc(0))
  .on("data", (entries) => console.log(entries.length, "bytes"));`],
];

function Place({ name, address }: { name: string; address: string }) {
  const [done, copy] = useCopied();
  return (
    <div className="grid min-h-[62px] grid-cols-[1fr_auto] items-center border-b border-white/10 py-2 sm:grid-cols-[110px_1fr_auto] sm:gap-x-5">
      <dt className="text-[17px] text-white/65">{name}</dt>
      <dd className="font-mono text-[15px] max-sm:order-last max-sm:col-span-2 max-sm:pb-2 sm:text-[17px]">{address.split(/(?<=\w\/)/).map((part) => <Fragment key={part}>{part}<wbr /></Fragment>)}</dd>
      <button type="button" onClick={() => copy(address)} aria-label={`Copy the ${name} address`} className="flex h-11 min-w-11 shrink-0 items-center justify-center gap-2 text-[17px] font-semibold text-accent hover:text-white">
        {done ? <Check size={19} weight="bold" /> : <Copy size={19} weight="bold" />} <span className="max-sm:hidden">{done ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );
}

/** The addresses of our node and the code that a program asks it with. */
export function Connect() {
  const [at, setAt] = useState(0);
  const [done, copy] = useCopied();
  const code = CODE[at][1];
  return (
    <section className="card mt-9 p-5 sm:p-8">
      <h2 className="font-display text-[28px] leading-[1.13]">Connect</h2>
      <dl className="mt-3">{PLACES.map(([name, address]) => <Place key={name} name={name} address={address} />)}</dl>
      <div className="mt-6 flex items-center justify-between gap-4">
        <div className="flex gap-5 overflow-x-auto [scrollbar-width:none]">
          {CODE.map(([name], i) => <button key={name} type="button" aria-pressed={i === at} onClick={() => setAt(i)} className={`h-11 shrink-0 text-[18px] font-semibold ${i === at ? "text-white" : "text-white/50 hover:text-white"}`}>{name}</button>)}
        </div>
        <button type="button" onClick={() => copy(code)} className="h-11 text-[17px] font-semibold text-accent hover:text-white">{done ? "Copied" : "Copy"}</button>
      </div>
      <pre className="mt-2 min-h-[232px] overflow-x-auto rounded-[13px] bg-black p-5 font-mono text-[15px] leading-[1.7] text-[#ffdac8]">{code}</pre>
    </section>
  );
}
