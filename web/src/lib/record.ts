import { clientName } from "./clients";
import type { Field } from "./feed-types";
import { short, span } from "./format";

const bytesOf = (hex: string) => (hex.match(/../g) ?? []).map((pair) => parseInt(pair, 16));

/** Numbers written seven bits at a time, smallest part first. */
function varints(bytes: number[]) {
  let at = 0;
  return {
    next() {
      let [value, scale] = [0, 1];
      while (at < bytes.length) {
        const byte = bytes[at++];
        value += (byte & 127) * scale;
        scale *= 128;
        if (byte < 128) break;
      }
      return value;
    },
    skip: (n: number) => void (at += n),
  };
}

const little = (bytes: number[]) => bytes.reduceRight((sum, byte) => sum * 256 + byte, 0);

const STAGE = ["", "-rc", "-beta", "-alpha"];

/** What a field of a contact record says, in words. */
export function meaning([name, hex]: Field, node: string): string {
  if (name === "addresses") return "Left out here";
  const bytes = bytesOf(hex);
  switch (name) {
    case "signature":
      return "Matches the identity below";
    case "kind":
      return "Contact card";
    case "identity":
      return short(node);
    case "wallclock":
      return `Signed at ${new Date(varints(bytes).next()).toLocaleTimeString("en-GB")}`;
    case "started":
      return `Running for ${span(Date.now() / 1000 - little(bytes) / 1e6)}`;
    case "shred version":
      return String(little(bytes));
    case "software": {
      const read = varints(bytes);
      const [major, packed, patch] = [read.next(), read.next(), read.next()];
      read.skip(8);
      return `${clientName(read.next())} ${major}.${packed & 0x3fff}.${patch}${STAGE[packed >> 14]}`;
    }
    case "sockets":
      return `${varints(bytes).next()} open sockets`;
    default:
      return "Empty";
  }
}
