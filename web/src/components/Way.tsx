"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ComponentProps, useSyncExternalStore } from "react";
import { isScreener, mainOf } from "@/lib/hosts";

const never = () => () => {};
const host = () => location.host;

/** A link to a page of the main site. From the screener's own address it leads back there. The page is fetched once the pointer or a finger comes
 *  to the link, or the keyboard, and not because the link can be seen: a menu would fetch the whole site. */
export function Way({ href, prefetch, onPointerEnter, onFocus, ...rest }: Omit<ComponentProps<typeof Link>, "href"> & { href: string }) {
  const router = useRouter();
  const here = useSyncExternalStore(never, host, () => "");
  const outside = isScreener(here) && !href.startsWith("/screener");
  const near = () => {
    if (!outside && prefetch !== false) router.prefetch(href);
  };
  return (
    <Link
      href={outside ? `${mainOf(here)}${href}` : href}
      prefetch={false}
      onPointerEnter={(event) => {
        near();
        onPointerEnter?.(event);
      }}
      onFocus={(event) => {
        near();
        onFocus?.(event);
      }}
      {...rest}
    />
  );
}
