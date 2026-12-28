"use client";

import { Scissors } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { useState } from "react";
import { useFeed } from "@/lib/feed";
import type { Live } from "@/lib/feed-types";
import { meaning } from "@/lib/record";
import { Button } from "./Button";

export function Record() {
  const { live } = useFeed();
  const [held, setHeld] = useState<Live["sample"]>(null);
  const [field, setField] = useState("signature");
  const sample = held ?? live?.sample ?? null;
  if (!held && sample) setHeld(sample);

  return (
    <section className="card grid gap-px overflow-hidden bg-white/10 lg:grid-cols-[1.45fr_1fr]">
        <div className="flex min-h-[420px] flex-col justify-between gap-8 bg-panel p-5 sm:p-9">
          <motion.div
            key={sample?.fields[0]?.[1]}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.4 }}
            className="grid grid-cols-[repeat(auto-fill,minmax(34px,1fr))] font-mono text-[17px]"
          >
            {sample?.fields.flatMap(([name, hex]) =>
              (hex.match(/../g) ?? []).map((pair, i) => (
                <span
                  key={`${name}${i}`}
                  onPointerEnter={() => setField(name)}
                  className={`grid h-9 cursor-default place-items-center transition-colors duration-150 ${name === field ? "bg-blood text-white" : "text-white/55"}`}
                >
                  {pair}
                </span>
              )),
            )}
          </motion.div>
          <Button onClick={() => setHeld(live?.sample ?? held)} icon={Scissors} className="w-fit">Cut the next one</Button>
        </div>
        <ul className="bg-panel py-3">
          {sample?.fields.map((entry) => (
            <li key={entry[0]}>
              <button
                type="button"
                onPointerEnter={() => setField(entry[0])}
                onFocus={() => setField(entry[0])}
                onClick={() => setField(entry[0])}
                className={`flex w-full items-baseline justify-between gap-6 px-5 py-3 text-left text-[17px] transition-colors sm:px-8 ${entry[0] === field ? "bg-white/[0.07]" : ""}`}
              >
                <span className={`first-letter:uppercase ${entry[0] === field ? "text-white" : "text-white/70"}`}>{entry[0]}</span>
                <span className="text-right text-white" suppressHydrationWarning>{meaning(entry, sample.node)}</span>
              </button>
            </li>
          ))}
        </ul>
    </section>
  );
}
