"use client";

import Link from "next/link";
import { type ComponentProps, useSyncExternalStore } from "react";
import { isScreener, mainOf } from "@/lib/hosts";

const never = () => () => {};
const host = () => location.host;

/** A link to a page of the main site. From the screener's own address it leads back there. */
export function Way({ href, ...rest }: Omit<ComponentProps<typeof Link>, "href"> & { href: string }) {
  const here = useSyncExternalStore(never, host, () => "");
  const outside = isScreener(here) && !href.startsWith("/screener");
  return <Link href={outside ? `${mainOf(here)}${href}` : href} {...rest} />;
}
