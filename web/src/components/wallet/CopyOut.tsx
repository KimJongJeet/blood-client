"use client";

import { useEffect, useState } from "react";
import { THERE } from "@/lib/art-swap";
import { COPY } from "@/lib/art-wallet";
import { toClipboard } from "@/lib/clipboard";
import { Pixels } from "../Pixels";
import { FIELD } from "../swap/Key";

/** A button that copies a text. Where the browser refuses that, the text stands below it, to be copied by hand. */
export function CopyOut({
  read,
  label,
  title,
  className,
  iconLast = false,
  onCopied,
}: {
  read: () => string | null;
  label: string;
  /** What the button does, if its label is something else. */
  title?: string;
  className: string;
  iconLast?: boolean;
  /** Called once the person has the text, in the clipboard or in front of them. */
  onCopied?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [byHand, setByHand] = useState<string | null>(null);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_800);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    const text = read();
    if (!text) return;
    const done = await toClipboard(text);
    setCopied(done);
    setByHand(done ? null : text);
    onCopied?.();
  };

  const icon = <Pixels art={copied ? THERE : COPY} className="size-[18px] shrink-0" />;

  return (
    <>
      <button type="button" onClick={() => void copy()} title={title} aria-label={title && !copied ? title : undefined} className={className}>
        {!iconLast && icon}
        <span className="truncate" aria-live="polite">
          {copied ? "Copied" : label}
        </span>
        {iconLast && icon}
      </button>
      {byHand && (
        <label className="col-span-full grid min-w-0 basis-full gap-1.5 text-left font-sans text-[15px] leading-snug text-white/75">
          This browser does not let the page copy. Select the text and copy it.
          <textarea
            readOnly
            rows={3}
            value={byHand}
            onFocus={(event) => event.target.select()}
            className={`${FIELD} resize-none p-2.5 font-mono text-[14px] leading-snug`}
          />
        </label>
      )}
    </>
  );
}
