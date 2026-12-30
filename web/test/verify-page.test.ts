import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { type BloodProofBundle, computeAccountCommitmentV2, encodeBase58, encodeBloodProofReceiptV2, sha256, verifyBloodProof } from "../src/lib/verify-package.ts";
import { type Answer, type Asked, addressOf, ask, check, codeOf, forge, KINDS, type Subject } from "../src/lib/verify-page.ts";

// What /verify-rpc says about the proofs of our node: what is proven, what is refused and what is neither.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
/** Proofs as our state server gives them out. Its own test writes them, with keys that it makes up. */
const NEW = JSON.parse(read("../../packages/verify/fixtures/served-proofs.json"));
/** Proofs of the form before this one, of real blocks and with the real key of our node. */
const OLD = JSON.parse(read("./fixtures/old-proofs.json"));
const KEY: string = NEW.epoch.attestationPubkey;
const NODE = "https://node.bloodclient.app/state";
const SUBJECTS: Subject[] = ["tx", "account", "block"];

/** Each proof with the question that it answers. */
const GOOD: Record<Subject, Asked> = {
  tx: asked("tx", NEW.transaction.txSignature, NEW.transaction),
  account: asked("account", NEW.account.pubkey, NEW.account),
  block: asked("block", String(NEW.block.slot), NEW.block),
};
function asked(subject: Subject, query: string, proof: BloodProofBundle | null, leader: string | null = NEW.block.leader): Asked {
  return { subject, query, proof, leader, problem: "" };
}
const look = (question: Asked) => check(question, KEY);
const states = ({ steps }: Answer) => Object.fromEntries(steps.map(({ id, ok }) => [id, ok]));

/** Puts a node there that knows these answers by their address, and writes down what it is asked. */
function listen(t: TestContext, answers: Record<string, unknown>, leader: unknown = NEW.block.leader): string[] {
  const questions: string[] = [];
  t.mock.method(globalThis, "fetch", async (address: string, init?: RequestInit) => {
    const { method, params } = init?.body ? JSON.parse(String(init.body)) : { method: "", params: "" };
    questions.push(init?.body ? `${address} ${method} ${params}` : address);
    if (method === "getSlotLeaders") return Response.json({ result: [leader] });
    return address in answers ? Response.json(answers[address]) : Response.json({ error: "nothing" }, { status: 404 });
  });
  return questions;
}

test("the site checks with the package itself, word for word", () => {
  assert.equal(read("../src/lib/verify-package.ts"), read("../../packages/verify/index.ts"), "cp packages/verify/index.ts web/src/lib/verify-package.ts");
});

test("it asks our own node for what somebody has typed, and for whose turn the slot was", async (t) => {
  const { txSignature } = NEW.transaction;
  const [tx, account, block] = [`${NODE}/v1/proof/tx/${txSignature}?v=3`, `${NODE}/v1/proof/account/${NEW.account.pubkey}?v=3`, `${NODE}/v1/proof/block/${NEW.block.slot}?v=3`];
  const questions = listen(t, { [tx]: NEW.transaction, [account]: NEW.account, [block]: NEW.block });
  const leader = `${NODE}/rpc getSlotLeaders ${NEW.block.slot},1`;

  assert.deepEqual(await ask(` ${txSignature}\n`), GOOD.tx);
  assert.deepEqual(await ask(NEW.account.pubkey), GOOD.account);
  assert.deepEqual(await ask(String(NEW.block.slot)), GOOD.block);
  assert.deepEqual(questions, [tx, leader, account, leader, block, leader]);
});

test("with nothing typed it takes a recent transaction that has a proof", async (t) => {
  const newest = "5".repeat(88);
  const older = NEW.transaction.txSignature;
  const questions = listen(t, {
    "/api/explorer/overview": { txs: [{ sig: newest }, { sig: older }, { sig: OLD.tx.txSignature }] },
    [`${NODE}/v1/proof/tx/${older}?v=3`]: NEW.transaction,
  });
  assert.deepEqual(await ask(), GOOD.tx);
  // The oldest of them first. It has none any more.
  assert.equal(questions[1], `${NODE}/v1/proof/tx/${OLD.tx.txSignature}?v=3`);
  assert.equal(questions.length, 4);
});

test("without any recent transaction it takes the newest block", async (t) => {
  const latest = { [`${NODE}/v1/proof/block/latest?v=3`]: NEW.block };
  for (const answers of [latest, { ...latest, "/api/explorer/overview": { txs: [] } }, { ...latest, "/api/explorer/overview": { txs: [{ sig: OLD.tx.txSignature }] } }]) {
    listen(t, answers);
    assert.deepEqual(await ask(), GOOD.block);
  }
});

test("a good proof holds step by step, and says in plain words what it is about", async () => {
  const [tx, account, block] = [await look(GOOD.tx), await look(GOOD.account), await look(GOOD.block)];
  for (const answer of [tx, account, block]) assert.equal(answer.outcome, "proven", answer.why);

  assert.equal(tx.title, "In the block");
  assert.match(tx.why, /Whether it worked is another question/);
  assert.deepEqual(states(tx), { seal: true, end: true, block: true, shreds: true, place: true, signers: true });
  assert.deepEqual(Object.keys(tx.claim), ["Transaction", "Paid by", "Slot"]);
  assert.equal(tx.claim.Slot, "487,000,001");

  assert.equal(account.title, "Signed by our node");
  assert.deepEqual(states(account), { balance: true, receipt: true, key: true, block: true, seal: true });
  assert.deepEqual(account.claim, { Balance: "12,345,678.9012 SOL", Owner: "System Program", Slot: "487,000,001" });

  assert.equal(block.title, "Sealed by its leader");
  assert.deepEqual(states(block), { seal: true, end: true, block: true });

  const nobody = await look(asked("account", NEW.noAccount.pubkey, NEW.noAccount));
  assert.equal(nobody.outcome, "proven", nobody.why);
  assert.deepEqual(nobody.claim, { Balance: "0 SOL", Owner: "Nobody", Slot: "487,000,001" });
  const split = await look(asked("tx", NEW.splitTransaction.txSignature, NEW.splitTransaction));
  assert.equal(split.outcome, "proven", split.why);
});

test("each step holds its values whole, as they stand in the proof", async () => {
  const held = async (subject: Subject) => Object.fromEntries((await look(GOOD[subject])).steps.map(({ id, values }) => [id, values.map(({ name, text }) => (name ? [name, text] : text))]));
  const { transaction, account, block } = NEW;
  const ofBlock = { seal: [["Leader", block.leader], ["Signature", block.fecSeal]], block: [["Slot", "487,000,001"], ["Block id", block.blockId]] };
  assert.deepEqual(await held("block"), { ...ofBlock, end: [block.lastBlockhash] });
  const { place, signers, ...tx } = await held("tx");
  assert.deepEqual(tx, { ...ofBlock, end: [block.lastBlockhash], shreds: [`${transaction.entryShreds.length} shreds, #31 to #37`] });
  assert.deepEqual(place[0], ["Transaction", transaction.txSignature]);
  assert.match(place[1][1], /^entry \d+, transaction \d+, 176 bytes$/);
  assert.equal(signers.length, 1);
  assert.deepEqual(await held("account"), {
    ...ofBlock,
    // Every digit of it, although it is more than a number in JavaScript can hold.
    balance: [["Lamports", "12,345,678,901,234,567"], ["Owner", account.owner], ["Hash", account.accountHash]],
    receipt: [account.receipt.payloadHash],
    key: [["Key", KEY], ["Signature", account.receipt.signature]],
  });
});

test("where a lie changes a value, the step says what it should be and what it is", async () => {
  const two = async (subject: Subject, id: string) => (await look(forge(GOOD[subject], id))).steps.find(({ ok }) => ok === false)!.differs;
  const { proof } = forge(GOOD.block, "blockhash");
  assert.deepEqual(await two("block", "blockhash"), { should: NEW.block.lastBlockhash, is: proof!.lastBlockhash });
  assert.deepEqual(await two("block", "slot"), { should: "487,000,001", is: "487,000,002" });
  assert.equal((await two("block", "path"))!.should, NEW.block.blockId);
  assert.equal((await two("account", "balance"))!.should, NEW.account.accountHash);
  // A signature is right or wrong, there is no other one to show.
  assert.equal(await two("block", "seal"), undefined);
  for (const subject of SUBJECTS) assert.ok((await look(GOOD[subject])).steps.every(({ differs }) => !differs));
});

test("every lie is refused, at the step that it breaks", async () => {
  const breaks: Record<Subject, Record<string, string>> = {
    tx: { memo: "place", payer: "place", start: "place", seal: "seal" },
    account: { balance: "balance", owner: "balance", slot: "balance", key: "key" },
    block: { blockhash: "end", slot: "block", path: "block", seal: "seal" },
  };
  const others = [asked("tx", NEW.splitTransaction.txSignature, NEW.splitTransaction), asked("account", NEW.noAccount.pubkey, NEW.noAccount)];
  for (const good of [...SUBJECTS.map((subject) => GOOD[subject]), ...others]) {
    const { subject } = good;
    assert.deepEqual(KINDS[subject].map(({ id }) => id), Object.keys(breaks[subject]));
    const before = structuredClone(good);
    for (const { id, name } of KINDS[subject]) {
      const answer = await look(forge(good, id));
      assert.equal(answer.outcome, "refused", `${subject}: ${name}`);
      assert.equal(answer.steps.find(({ ok }) => ok === false)?.id, breaks[subject][id], `${subject}: ${name}: ${answer.why}`);
      assert.notEqual(answer.why, "This proof does not add up.", `${subject}: ${name}`);
      if (id === "seal") assert.equal(answer.why, "This is not the seal of the leader.");
    }
    assert.deepEqual(good, before);
  }
});

test("a good proof of something else is refused", async () => {
  for (const [subject, other] of [["tx", NEW.splitTransaction.txSignature], ["account", NEW.noAccount.pubkey], ["block", String(NEW.block.slot - 1)]] as const) {
    const answer = await look({ ...GOOD[subject], query: other });
    assert.equal(answer.outcome, "refused");
    assert.equal(answer.why, "This is the proof of something else.");
    assert.equal(answer.steps.filter(({ ok }) => ok === false).length, 1);
  }
});

test("a proof of the old form is not proven, whatever is in it", async () => {
  const { tx, account } = OLD;
  const block = account.l1BlockAnchor;
  const [ofTx, ofBlock] = [OLD.leaders[tx.slot], OLD.leaders[block.slot]];
  for (const old of [asked("tx", tx.txSignature, tx, ofTx), asked("block", String(block.slot), block, ofBlock), asked("account", account.pubkey, account, ofBlock)]) {
    // Nobody has to say here which key is the one of our node.
    const answer = await check(old);
    assert.equal(answer.outcome, "not proven", `${old.subject}: ${answer.why}`);
    assert.match(answer.why, /old proof/);
    const held = Object.entries(states(answer)).filter(([, ok]) => ok !== null);
    assert.deepEqual(held, old.subject === "account" ? [["balance", true], ["receipt", true], ["key", true]] : []);
    for (const { id } of KINDS[old.subject]) assert.notEqual((await check(forge(old, id))).outcome, "proven", id);
  }
});

test("nothing is proven while nobody says who leads the slot, and another leader is refused", async () => {
  const block = { ...GOOD.block, leader: null };
  for (const subject of SUBJECTS) {
    const open = await look({ ...GOOD[subject], leader: null });
    assert.equal(open.outcome, "not proven", subject);
    assert.match(open.why, /who leads this slot/);
    assert.equal(states(open).seal, null);
    assert.ok(Object.values(states(open)).every((ok) => ok !== false));

    const other = await look({ ...GOOD[subject], leader: KEY });
    assert.equal(other.outcome, "refused", subject);
    assert.equal(other.steps.find(({ id }) => id === "seal")!.ok, false);
  }
  // A lie is a lie, whoever leads.
  for (const { id } of KINDS.block) assert.equal((await look(forge(block, id))).outcome, "refused", id);
  // Nobody but our node may sign a receipt.
  const receipt = await check(GOOD.account);
  assert.deepEqual([receipt.outcome, receipt.why], ["refused", "Another key has signed it, not that of our node."]);
});

test("a receipt in which our node is not sure says so", async () => {
  const { publicKey, privateKey } = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const key = encodeBase58(new Uint8Array(await crypto.subtle.exportKey("raw", publicKey)));
  const signed = async (change: { sure?: boolean; stale?: boolean }) => {
    const proof = { ...structuredClone(NEW.account), ...change };
    proof.accountHash = encodeBase58(await computeAccountCommitmentV2(proof));
    const digest = await sha256(encodeBloodProofReceiptV2({ ...proof, timestampMs: proof.receipt.timestampMs }));
    const signature = encodeBase58(new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, Uint8Array.from(digest))));
    proof.receipt = { ...proof.receipt, attestationPubkey: key, payloadHash: encodeBase58(digest), signature };
    const { outcome, why } = await check(asked("account", proof.pubkey, proof), key);
    return [outcome, why];
  };
  assert.deepEqual(await signed({}), ["proven", "This is word for word what our node has signed."]);
  for (const change of [{ sure: false }, { stale: true }]) assert.deepEqual(await signed(change), ["proven", "Our node has signed it, but is not sure of it."]);
});

test("where there is no answer it says why, and throws nothing", async (t) => {
  const none = async (query?: string) => {
    const { outcome, why, steps } = await check(await ask(query));
    assert.deepEqual([outcome, steps], ["no answer", []]);
    return why;
  };
  listen(t, {});
  assert.equal(await none("hello"), "That is no signature, no address and no slot.");
  assert.equal(await none("1".repeat(200)), "That is no signature, no address and no slot.");
  assert.match(await none(NEW.transaction.txSignature), /only of the last two hours/);
  assert.match(await none("487000001"), /only of the last two hours/);
  assert.match(await none(NEW.account.pubkey), /no answer about this address/);
  assert.match(await none(), /no proof to show/);
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed");
  });
  for (const query of [undefined, "487000001", NEW.account.pubkey]) assert.equal(await none(query), "Our node cannot be reached right now.");
});

test("whatever a server sends in place of a field, nothing is thrown and nothing is proven", async () => {
  for (const subject of SUBJECTS) {
    const { proof } = GOOD[subject];
    for (const field of Object.keys(proof!).filter((name) => name !== "unverified" && name !== "kind")) {
      for (const nonsense of [undefined, null, 7, "nonsense", {}, [], [null], true]) {
        const same = JSON.stringify(nonsense) === JSON.stringify((proof as unknown as Record<string, unknown>)[field]);
        const answer = await look({ ...GOOD[subject], proof: { ...proof!, [field]: nonsense } as BloodProofBundle });
        // Without its tier a proof says less, but nothing wrong.
        if (!same && !(field === "tier" && nonsense === undefined)) assert.equal(answer.outcome, "refused", `${subject}.${field} = ${JSON.stringify(nonsense)}`);
      }
    }
  }
});

test("a browser that cannot check the signatures accuses nobody", async (t) => {
  t.mock.method(crypto.subtle, "importKey", async () => {
    throw new DOMException("Unrecognized name.", "NotSupportedError");
  });
  for (const subject of SUBJECTS) {
    const { outcome, why, steps } = await look(GOOD[subject]);
    assert.deepEqual([outcome, why], ["not proven", "This browser is too old to check these signatures."]);
    assert.ok(steps.length >= 3 && steps.every(({ ok }) => ok === null));
  }
});

test("no sentence has more than twelve words, and none promises more than the proof shows", () => {
  const source = read("../src/lib/verify-page.ts");
  const sentences = source.match(/"[A-Z][^"]*\."/g)!;
  assert.ok(sentences.length >= 30, `${sentences.length} sentences`);
  for (const sentence of sentences) assert.ok(sentence.split(" ").length <= 12, sentence);
  assert.doesNotMatch(source, /succeeded|trustless|confirmed|finali[sz]ed/i);
});

test("the code runs as it stands, and comes to the same as the page", async () => {
  const run = async (question: Asked, proof: unknown) => {
    const said: string[] = [];
    const answer = async (address: string, init?: { body: string }) => {
      if (address === addressOf(question)) return Response.json(proof);
      assert.equal(address, `${NODE}/rpc`);
      assert.equal(JSON.parse(init!.body).method, "getSlotLeaders");
      return Response.json({ result: [NEW.block.leader] });
    };
    const [download, , first, ...rest] = codeOf(question).split("\n");
    assert.match(download, /^\/\/ curl -O https:\/\/raw\.githubusercontent\.com\/blood-client\/blood-client\/main\/packages\/verify\/index\.ts$/);
    assert.equal(first, 'import { BLOOD_MAINNET_ATTESTATION_PUBKEY, verifyBloodProof } from "./index.ts";');
    const body = `return (async () => {${rest.join("\n")}\n})()`;
    await new Function("BLOOD_MAINNET_ATTESTATION_PUBKEY", "verifyBloodProof", "fetch", "console", body)(KEY, verifyBloodProof, answer, { log: (...line: string[]) => said.push(line.join(" ")) });
    return said;
  };
  const words = { tx: "In the block.", account: "Signed by their node.", block: "Sealed by its leader." };
  for (const subject of SUBJECTS) {
    const good = GOOD[subject];
    const lines = await run(good, good.proof);
    assert.equal(lines.pop(), words[subject]);
    assert.ok(lines.length > 5 && lines.every((line) => line.startsWith("holds ")), lines.join("\n"));
    for (const { id } of KINDS[subject]) assert.equal((await run(good, forge(good, id).proof)).pop(), "Not shown.", `${subject}: ${id}`);
  }
  // A good proof of something else, and one of the old form
  assert.equal((await run(GOOD.tx, NEW.splitTransaction)).pop(), "Not shown.");
  assert.equal((await run(asked("tx", OLD.tx.txSignature, OLD.tx), OLD.tx)).pop(), "Not shown.");
  // Before anything has been asked it takes the newest block.
  assert.match(codeOf(null), /const wanted = "latest";/);
  assert.match(codeOf(null), /\/v1\/proof\/block\/\$\{wanted\}\?v=3`/);
});
