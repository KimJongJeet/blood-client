// What LiteSVM says to a small real program with any one of its bits turned over, and cut off anywhere.
// usage: node bits.mjs <program.so> <out>. The file: u32 length, the program, a bit for every bit of it, a bit for every length below its own.
import { L } from "./lib.mjs"; import { readFileSync, writeFileSync } from "node:fs";
const elf = readFileSync(process.argv[2]); const svm = new L.LiteSVM().withSigverify(false).withBlockhashCheck(false).withTransactionHistory(0n);
const takes = (b) => { try { svm.addProgramWithLoader("BztB41t2jgbZqT6p9muZBoFzwddjAgNRsLgDNDwjGQMH", b, "BPFLoader2111111111111111111111111111111111"); return true; } catch { return false; } };
if (!takes(elf)) throw new Error("the program itself is refused");
const flips = Buffer.alloc(elf.length), cuts = Buffer.alloc(Math.ceil(elf.length / 8)); let good = 0, short = 0;
for (let i = 0; i < 8 * elf.length; i++) { const bent = Buffer.from(elf); bent[i >> 3] ^= 1 << (i & 7); if (takes(bent)) { flips[i >> 3] |= 1 << (i & 7); good++; } }
for (let n = 0; n < elf.length; n++) if (takes(elf.subarray(0, n))) { cuts[n >> 3] |= 1 << (n & 7); short++; }
const head = Buffer.alloc(4); head.writeUInt32LE(elf.length); writeFileSync(process.argv[3], Buffer.concat([head, elf, flips, cuts])); console.log(process.argv[2].split("/").pop(), elf.length, "bytes,", 8 * elf.length, "bits,", good, "of them do no harm;", short, "lengths are enough");
