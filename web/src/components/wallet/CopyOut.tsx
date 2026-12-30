"use client";

import { Check, Copy } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { toClipboard } from "@/lib/clipboard";

/** A button that copies a text. Where the browser refuses that, the text stands below it, to be copied by hand. */
export function CopyOut({
  read,
  label,
  title,
  className,
  size = 14,
  iconLast = false,
  onCopied,
}: {
  read: () => string | null;
  label: string;
  /** What the button does, if its label is something else. */
  title?: string;
  className: string;
  size?: number;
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

  const icon = copied ? (
    <Check size={size} weight="bold" className="shrink-0 text-up" />
  ) : (
    <Copy size={size} className="shrink-0" />
  );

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
        <label className="col-span-full grid min-w-0 basis-full gap-1.5 text-left text-[12.5px] font-normal text-white/75">
          This browser does not let the page copy. Select the text and copy it.
          <textarea
            readOnly
            rows={3}
            value={byHand}
            onFocus={(event) => event.target.select()}
            className="w-full min-w-0 resize-none rounded-[9px] border border-white/15 bg-ink p-2.5 font-mono text-[12px] leading-snug text-bone outline-none focus:border-accent"
          />
        </label>
      )}
    </>
  );
}
