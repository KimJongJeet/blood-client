import { type Picture, PICTURES } from "@/lib/art";
import { Banner } from "./Banner";

/** An inner page: its banner, and the thing itself. */
export function Page({ title, lead, picture, children }: { title: string; lead: string; picture: Picture; children: React.ReactNode }) {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <Banner title={title} lead={lead} art={PICTURES[picture]} />
      <div className="mt-6">{children}</div>
    </main>
  );
}
