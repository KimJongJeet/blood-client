"use client";

import { useEffect, useRef, useState } from "react";
import type { Bank } from "@/lib/bank-types";
import { elsewhere } from "@/lib/block";
import { span } from "@/lib/format";
import { Note } from "../Note";
import { Panorama } from "../Panorama";
import { ColdRoom } from "./coldroom";
import { amount, coins, listed, ticker, unit } from "./figures";

/** The cold room with the last hundred buys. The pointer tells one of them, a click opens its transaction. */
export function Hall({ bank }: { bank: Bank | null }) {
  const cold = useRef<ColdRoom>(null);
  cold.current ??= new ColdRoom();
  const [on, setOn] = useState<ReturnType<ColdRoom["at"]>>(null);

  useEffect(() => {
    if (bank) cold.current!.know(bank, performance.now() / 1000);
  }, [bank]);

  const find = ({ currentTarget, clientX, clientY }: React.MouseEvent<HTMLElement>) => {
    const { left, top, width } = currentTarget.getBoundingClientRect();
    const size = width / cold.current!.across;
    return cold.current!.at((clientX - left) / size, (clientY - top) / size);
  };
  const wide = cold.current.across;
  const { has, needs } = bank?.next ?? { has: 0, needs: 0 };
  return (
    <div
      className={`@container relative ${on ? "cursor-pointer" : ""}`}
      onPointerMove={(event) => setOn(find(event))}
      onPointerLeave={() => setOn(cold.current!.leave() ?? null)}
      onClick={(event) => {
        // With a finger the first touch tells the buy, and the second one opens it.
        const next = find(event);
        if (next && next.buy[0] === on?.buy[0]) open(elsewhere("tx", next.buy[0]), "_blank", "noopener");
        setOn(next);
      }}
    >
      <Panorama
        title="Blood bank"
        lead="Every fee buys the coin back."
        show={cold.current}
        high="lg:min-h-[580px]"
        over={bank && needs > 0 && (
          <div className="absolute left-0 top-[54%] rounded-[13px] border border-white/15 bg-black/85 px-4 py-3 tabular-nums">
            <p className="text-[16px] text-white/75">{has >= needs ? "Buying now" : "Next buy"}</p>
            <p className="whitespace-nowrap text-[24px] font-semibold leading-tight">{amount(has)}{unit(bank)}</p>
          </div>
        )}
      />
      {bank && on && (
        <div className="pointer-events-none absolute z-10" style={{ left: `${(on.x / wide) * 100}%`, top: `calc(${on.y + on.h + 5} * 100cqw / ${wide})`, transform: `translateX(${on.x > wide * 0.8 ? "-88%" : on.x < wide * 0.2 ? "-12%" : "-50%"})` }}>
          <Note title={`${coins(on.buy[3])} ${ticker(bank)}`}>
            <p className="text-white/80">{listed(on.buy[2])}{unit(bank)}, {span((bank.at - on.buy[1]) / 1000)} ago</p>
          </Note>
        </div>
      )}
    </div>
  );
}
