import type { Metadata } from "next";
import { chapterOf } from "./chapters";

/** What the browser's tab and a search engine say about a chapter. */
export function about(slug: string): Metadata {
  const chapter = chapterOf(slug);
  if (!chapter) return {};
  return { title: slug ? `${chapter.title}, Blood Client docs` : "Blood Client docs", description: chapter.lead };
}
