"use client";

import { useRef, useState } from "react";
import { useFeed } from "@/lib/feed";
import { count } from "@/lib/format";
import { type Book, Library } from "@/lib/library";
import { OURS } from "@/lib/pages";
import { Note } from "../Note";
import { Panorama } from "../Panorama";

/** What the node opens for every second of gossip, for a question and its answer, and for a block that is whole. */
const GOSSIP = ["packet", "wire", "value", "client", "filter", "roster"];
const PIECES = ["repair", "helpers", "shred", "ledger"];
const BLOCK = ["block", "fec", "transaction", "ed25519", "verify_pool", "schedule", "feed_blocks", "pipe"];

/** All of our files as books on a shelf. A click on one opens it. */
export function Books({ books }: { books: Book[] }) {
  const { live } = useFeed();
  const library = useRef<Library>(null);
  library.current ??= new Library(books);
  const heard = useRef({ at: 0, slot: 0, asked: 0 });
  const [on, setOn] = useState<ReturnType<Library["at"]>>(null);

  if (live && live.at !== heard.current.at) {
    const slot = live.blocks.at(-1)?.[0] ?? 0;
    if (live.rate.at(-1)) library.current.use(...GOSSIP);
    if (live.asked > heard.current.asked) library.current.use(...PIECES);
    if (slot > heard.current.slot) library.current.use(...BLOCK);
    heard.current = { at: live.at, slot, asked: live.asked };
  }

  const find = ({ currentTarget, clientX, clientY }: React.PointerEvent<HTMLElement> | React.MouseEvent<HTMLElement>) => {
    const { left, top, width } = currentTarget.getBoundingClientRect();
    const size = width / library.current!.wide;
    return library.current!.at((clientX - left) / size, (clientY - top) / size);
  };
  const wide = library.current.wide || 1;

  return (
    <div
      className={`@container relative ${on ? "cursor-pointer" : ""}`}
      onPointerMove={(event) => setOn(find(event))}
      onPointerLeave={() => setOn(library.current!.leave())}
      onClick={(event) => {
        // With a finger the first touch pulls a book out, and the second one opens it.
        const found = find(event);
        if (found && found.book === on?.book) open(`${OURS}/blob/main/${found.book.folder}/${found.book.name}.blood`, "_blank", "noopener");
        setOn(found);
      }}
    >
      <Panorama title="The source" lead="Every book is a file of ours. Open one." show={library.current} high="lg:min-h-[640px]" />
      {on && (
        <div className="pointer-events-none absolute z-10 w-max max-w-[min(330px,86cqw)] [&>div]:whitespace-normal" style={{ left: `${(on.x / wide) * 100}%`, top: `calc(${on.y - 7} * 100cqw / ${wide})`, transform: `translate(${on.x > wide * 0.62 ? "-88%" : on.x < wide * 0.35 ? "-12%" : "-50%"}, -100%)` }}>
          <Note title={`${on.book.folder}/${on.book.name}.blood`}>
            <p className="font-semibold text-accent">{count(on.book.lines)} lines</p>
            <p className="mt-1 leading-snug text-white/80">{on.book.says}</p>
          </Note>
        </div>
      )}
    </div>
  );
}
