import type { ReactNode } from "react";

/** Up to four large numbers in a row, each with two or three words. One without a value is left out by the page. */
export function Figures({ items, className = "mt-5" }: { items: [value: ReactNode, label: string][]; className?: string }) {
  return (
    <dl className={`card grid grid-cols-2 gap-px overflow-hidden bg-white/10 lg:auto-cols-fr lg:grid-flow-col lg:grid-cols-none ${className}`}>
      {items.map(([value, label], i) => (
        <div key={label} className={`flex flex-col-reverse justify-end gap-2 bg-panel p-5 sm:px-8 sm:py-7 ${items.length % 2 && i === items.length - 1 ? "max-lg:col-span-2" : ""}`}>
          <dt className="text-[16px] leading-tight text-white/65 sm:text-[17px]">{label}</dt>
          <dd className="figures flex h-[1.2em] items-center text-[28px] sm:text-[38px]">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
