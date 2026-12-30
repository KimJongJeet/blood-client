import { CaretDown } from "@phosphor-icons/react/dist/ssr";
import type { ReactNode } from "react";

/** What only some readers want, closed until they ask for it. A page has one of these at most. */
export function Fold({ name, children }: { name: string; children: ReactNode }) {
  return (
    <details className="group mt-5">
      <summary className="ml-1 flex h-12 w-fit cursor-pointer list-none items-center gap-3 text-[18px] font-semibold [&::-webkit-details-marker]:hidden">
        {name} <CaretDown size={18} weight="bold" className="transition-transform duration-200 group-open:rotate-180" />
      </summary>
      <div className="card mt-3 overflow-hidden p-5 sm:p-8">{children}</div>
    </details>
  );
}
