import { XLogo } from "@phosphor-icons/react/dist/ssr";
import { ON_X } from "@/lib/pages";

/** The way to the project's account on X, for the footer and the menu of narrow screens. */
export function OnX({ className = "" }: { className?: string }) {
  if (!ON_X) return null;
  return (
    <a href={ON_X} target="_blank" rel="noreferrer" aria-label="Blood Client on X" className={`flex min-h-11 w-fit items-center gap-2.5 text-[17px] text-white/85 transition-colors hover:text-white ${className}`}>
      <XLogo size={20} weight="bold" /> @{ON_X.split("/").pop()}
    </a>
  );
}
