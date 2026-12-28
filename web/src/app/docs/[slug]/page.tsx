import { DRAWN } from "@/components/docs/chapters";
import { about } from "@/lib/docs/about";
import { CHAPTERS, type Slug } from "@/lib/docs/chapters";

type Props = { params: Promise<{ slug: string }> };

/** Every chapter is a page of its own, made at build time; anything else is not found. */
export const dynamicParams = false;
export const generateStaticParams = () => CHAPTERS.filter(({ slug }) => slug).map(({ slug }) => ({ slug }));

export async function generateMetadata({ params }: Props) {
  return about((await params).slug);
}

export default async function Page({ params }: Props) {
  const Drawn = DRAWN[(await params).slug as Slug];
  return <Drawn />;
}
