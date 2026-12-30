import { redirect } from "next/navigation";

interface SwapPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

/** Redirects `/swap` to the homepage swap card while preserving optional `from`/`to` pair query parameters. */
export default async function SwapPage({ searchParams }: SwapPageProps) {
  const resolved = searchParams ? await searchParams : undefined;
  const query = new URLSearchParams();

  if (resolved) {
    for (const key of ["from", "to"] as const) {
      const value = resolved[key];
      const first = Array.isArray(value) ? value[0] : value;
      if (typeof first === "string" && first.trim().length > 0) {
        query.set(key, first.trim());
      }
    }
  }

  const suffix = query.toString();
  redirect(suffix ? `/?${suffix}` : "/");
}
