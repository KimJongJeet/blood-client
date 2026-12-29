// Loops for measuring, as a tape of the form that the bench reads. Every one runs until its units are gone.
import { ins, strict, input, Out, PublicKey } from "./lib.mjs"; import { writeFileSync } from "node:fs";
const out = new Out(); const id = new PublicKey(Buffer.alloc(32, 9)).toBase58(); const key = (n) => new PublicKey(Buffer.alloc(32, n)).toBase58();
const loops = {
  // Adding, mixing and shifting in registers, one jump in eight.
  alu: [ins(0x07, 1, 0, 0, 7), ins(0x0f, 2, 1, 0, 0), ins(0xaf, 3, 2, 0, 0), ins(0x67, 3, 0, 0, 3), ins(0xbf, 4, 3, 0, 0), ins(0x57, 4, 0, 0, 0xffff), ins(0x1f, 5, 4, 0, 0), ins(0x05, 0, 0, -8, 0)],
  // Copying words between the stack and an account.
  memory: [ins(0x79, 2, 6, 104, 0), ins(0x7b, 10, 2, -8, 0), ins(0x79, 3, 10, -8, 0), ins(0x07, 3, 0, 0, 1), ins(0x7b, 6, 3, 104, 0), ins(0x61, 4, 6, 112, 0), ins(0x63, 10, 4, -16, 0), ins(0x05, 0, 0, -8, 0)],
  // Calls and returns.
  calls: [ins(0x85, 0, 1, 0, 3), ins(0x85, 0, 1, 0, 2), ins(0x05, 0, 0, -3, 0), ins(0x95, 0, 0, 0, 0), ins(0xb7, 0, 0, 0, 1), ins(0x95, 0, 0, 0, 0)],
};
const all = Object.entries(loops).map(([n, l]) => { const text = Buffer.concat([ins(0xbf, 6, 1, 0, 0), ...l]); const s = strict(text, Buffer.alloc(8), 0); return [n, s.elf ?? s]; });
out.u32(all.length); for (const [, e] of all) out.blob(e); out.u32(all.length); all.forEach((_, i) => { const inp = input([{ key: key(3), owner: id, lamports: 1n, data: Buffer.alloc(100), signer: false, writable: true, executable: false, mayWrite: true }], Buffer.alloc(0), id); out.u32(i); out.blob(id); out.u64(20000000); out.blob(Buffer.alloc(40)); out.u64(inp.dataAt); out.u32(inp.stretches.length); for (const s of inp.stretches) { out.u64(s.length); out.u64(s.room); out.u8(s.writable); out.u8(s.account + 1); } out.blob(inp.bytes); out.u8(0); out.u32(0); out.u32(0); }); writeFileSync(process.argv[2], out.done()); console.log(all.map((a) => a[0]).join(" "));
