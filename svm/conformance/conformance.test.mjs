/**
 * Node test runner (`node --test svm/conformance/conformance.test.mjs`) verifying:
 *   1. Zero-dependency `protosol` Protobuf wire codec + XXH64 (seed 0) accuracy.
 *   2. All 62 golden `protosol`-encoded vectors decode cleanly across all 4 schemas.
 *   3. Real compiled Blood SVM binary executes the full conformance suite with 100% pass rate.
 *   4. Live `--dir` fixture directory runner loads `.fix` protobuf files and matches Blood SVM, and such a vector has
 *      to agree in everything that it says.
 *   5. `scoreboard.json` output schema and counters match execution results.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  decodeCompiledInstruction,
  decodeFeatureSet,
  decodeFixture,
  encodeFeatureSet,
  encodeFixture,
  Entrypoint,
  ErrKind,
  ProtoWriter,
  TransactionVersion,
  VoteAccountVersion,
  xxh64,
  xxh64OrZero,
} from "./proto.mjs";
import {
  compareCase,
  DEFAULT_SCOREBOARD_PATH,
  executeCasesBatch,
  runConformance,
  serializeSanitizedTx,
  solanaError,
} from "./runner.mjs";
import {
  BLAKE3_SYSCALL_FEATURE_ID,
  buildGoldenVectors,
  PUBKEY_NATIVE_LOADER,
  PUBKEY_SYSTEM,
} from "./vectors.mjs";

describe("protosol wire codec & XXH64 (proto.mjs)", () => {
  it("computes standard XXH64 (seed 0) digests matching reference vectors", () => {
    assert.equal(xxh64(Buffer.alloc(0), 0n), 0xef46db3751d8e999n);
    assert.equal(xxh64OrZero(Buffer.alloc(0)), 0n);
    assert.equal(xxh64(Buffer.from("abc", "utf8"), 0n), 0x44bc2cf5ad770999n);
    // Multi-stripe (>32 bytes) determinism check
    const payload = Buffer.alloc(128);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 13 + 7) & 0xff;
    assert.equal(xxh64(payload, 0n), xxh64(Buffer.from(payload), 0n));
    assert.notEqual(xxh64(payload, 0n), 0n);
  });

  it("round-trips packed and unpacked FeatureSet fixed64 lists", () => {
    const features = [BLAKE3_SYSCALL_FEATURE_ID, 0x0123456789abcdefn];
    const packed = encodeFeatureSet({ features });
    assert.deepEqual(decodeFeatureSet(packed).features, features);

    // Unpacked wire-type 1 repeated fixed64 (proto2/proto3 compatibility)
    const unpacked = new ProtoWriter()
      .fixed64(1, features[0])
      .fixed64(1, features[1])
      .finish();
    assert.deepEqual(decodeFeatureSet(unpacked).features, features);
  });

  it("round-trips all 4 Firedancer protosol fixture schemas", () => {
    // 1. ELFLoaderFixture
    const elfWire = encodeFixture(
      Entrypoint.ELF_LOADER,
      { elf_data: Buffer.from("\x7fELFtest"), deploy_checks: true },
      { err_code: 0, text_cnt: 42n, text_off: 176n, entry_pc: 3n, rodata_hash: 0xdec07efebe907f2cn }
    );
    const elfDec = decodeFixture(elfWire);
    assert.equal(elfDec.schema, "elf_loader");
    assert.equal(elfDec.entrypoint, Entrypoint.ELF_LOADER);
    assert.equal(elfDec.fixture.input.deploy_checks, true);
    assert.equal(elfDec.fixture.output.text_cnt, 42n);
    assert.equal(elfDec.fixture.output.rodata_hash, 0xdec07efebe907f2cn);

    // 2. ValidateVmFixture (empty output = success per vm.proto!)
    const valWire = encodeFixture(
      Entrypoint.VM_VALIDATE,
      { vm_ctx: { rodata: Buffer.alloc(16, 0x95), sbpf_version: 3 } },
      { result: 0, success: true }
    );
    const valDec = decodeFixture(valWire);
    assert.equal(valDec.schema, "vm_validate");
    assert.equal(valDec.fixture.input.vm_ctx.sbpf_version, 3);
    assert.equal(valDec.fixture.output.success, true);

    // 3. SyscallFixture (vm_interp with negative error + high registers)
    const interpWire = encodeFixture(
      Entrypoint.VM_INTERP,
      {
        vm_ctx: { sbpf_version: 2, r1: 0xfffffffffffffff9n, r2: 2n, heap_max: 32768n },
        instr_ctx: { cu_avail: 500n },
      },
      { error: -5n, error_kind: ErrKind.EBPF, r0: 0n, r1: 0xfffffffffffffffdn, cu_avail: 499n }
    );
    const interpDec = decodeFixture(interpWire);
    assert.equal(interpDec.schema, "vm_interp");
    assert.equal(interpDec.fixture.output.error, -5n);
    assert.equal(interpDec.fixture.output.error_kind, ErrKind.EBPF);
    assert.equal(interpDec.fixture.output.r1, 0xfffffffffffffffdn);

    // 4. SyscallFixture (official `sol_compat_vm_syscall_execute_v1` alias)
    const sysWire = encodeFixture(
      Entrypoint.VM_SYSCALL_EXECUTE,
      {
        vm_ctx: { r1: 0x300000000n, r2: 2n, r3: 0x300000200n },
        instr_ctx: { cu_avail: 10000n, features: { features: [BLAKE3_SYSCALL_FEATURE_ID] } },
        syscall_invocation: { function_name: "sol_blake3", heap_prefix: Buffer.from("abc") },
      },
      { r0: 0n, cu_avail: 9895n, heap_hash: 0x1122334455667788n }
    );
    const sysDec = decodeFixture(sysWire);
    assert.equal(sysDec.schema, "syscall");
    assert.equal(sysDec.fixture.input.syscall_invocation.function_name.toString("utf8"), "sol_blake3");
    assert.equal(sysDec.fixture.output.cu_avail, 9895n);
  });

  it("round-trips InstrFixture, TxnFixture (Legacy/V0/V1), and BlockFixture schemas", () => {
    const k1 = Buffer.alloc(32, 0x11);
    const k2 = Buffer.alloc(32, 0x22);
    const bh = Buffer.alloc(32, 0x33);
    const sig = Buffer.alloc(64, 0x44);

    // 1. InstrFixture
    const instrWire = encodeFixture(
      Entrypoint.INSTR_EXECUTE,
      {
        program_id: PUBKEY_SYSTEM,
        accounts: [
          { address: k1, lamports: 1_000_000n, executable: false, owner: PUBKEY_SYSTEM, data: Buffer.alloc(0) },
          { address: k2, lamports: 500n, executable: false, owner: PUBKEY_SYSTEM, data: Buffer.from("hi") },
        ],
        instr_accounts: [
          { index: 0, is_writable: true, is_signer: true },
          { index: 1, is_writable: true, is_signer: false },
        ],
        data: Buffer.from([2, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0]),
        cu_avail: 200000n,
        features: { features: [BLAKE3_SYSCALL_FEATURE_ID] },
      },
      {
        result: 0,
        custom_err: 0,
        cu_avail: 199850n,
        depleted_units: 0n,
        return_data_hash: 0xdeadbeefn,
        modified_accounts: [
          { address: k1, lamports: 999_900n, executable: false, owner: PUBKEY_SYSTEM, data_hash: 0n },
          { address: k2, lamports: 600n, executable: false, owner: PUBKEY_SYSTEM, data_hash: xxh64(Buffer.from("hi")) },
        ],
      }
    );
    const instrDec = decodeFixture(instrWire);
    assert.equal(instrDec.schema, "instr");
    assert.equal(instrDec.entrypoint, Entrypoint.INSTR_EXECUTE);
    assert.equal(instrDec.fixture.output.cu_avail, 199850n);
    assert.equal(instrDec.fixture.output.return_data_hash, 0xdeadbeefn);
    assert.equal(instrDec.fixture.output.modified_accounts[0].data_hash, 0n);
    assert.ok(instrDec.fixture.output._present.has(3));
    assert.ok(instrDec.fixture.output._present.has(4));
    assert.ok(instrDec.fixture.output._present.has(6));

    // Unpacked repeated uint32 compatibility in CompiledInstruction
    const unpackedIx = new ProtoWriter()
      .uint32(1, 2)
      .uint32(2, 0, true)
      .uint32(2, 1)
      .bytes(3, Buffer.from([9]))
      .finish();
    const decIx = decodeCompiledInstruction(unpackedIx);
    assert.equal(decIx.program_id_index, 2);
    assert.deepEqual(decIx.accounts, [0, 1]);

    // 2. TxnFixture (V1 with optional zero config field + V0 ALTs + FeeDetails + rollback)
    const txnWire = encodeFixture(
      Entrypoint.TXN_EXECUTE,
      {
        tx: {
          message: {
            header: {
              num_required_signatures: 1,
              num_readonly_signed_accounts: 0,
              num_readonly_unsigned_accounts: 1,
            },
            account_keys: [k1, k2, PUBKEY_SYSTEM],
            recent_blockhash: bh,
            instructions: [{ program_id_index: 2, accounts: [0, 1], data: Buffer.from([2, 0, 0, 0]) }],
            address_table_lookups: [{ account_key: k2, writable_indexes: [0, 3], readonly_indexes: [5] }],
            version: TransactionVersion.V1,
            v1_config: { priority_fee: 0n, compute_unit_limit: 50000, heap_size: 32768 },
          },
          message_hash: bh,
          signatures: [sig],
        },
        account_shared_data: [
          { address: k1, lamports: 100_000n, executable: false, owner: PUBKEY_SYSTEM, data: Buffer.alloc(0) },
        ],
        bank: {
          blockhash_queue: [{ blockhash: bh, lamports_per_signature: 5000n }],
          rbh_lamports_per_signature: 5000,
          fee_rate_governor: {
            target_lamports_per_signature: 10000n,
            target_signatures_per_slot: 20000n,
            min_lamports_per_signature: 5000n,
            max_lamports_per_signature: 100000n,
            burn_percent: 50,
          },
          total_epoch_stake: 999999n,
          features: { features: [BLAKE3_SYSCALL_FEATURE_ID] },
        },
      },
      {
        executed: true,
        txn_error: 9,
        instruction_error: 26,
        instruction_error_index: 0,
        custom_error: 7,
        return_data_hash: 0x1234n,
        executed_units: 150n,
        depleted_units: 10n,
        fee_details: { transaction_fee: 5000n, prioritization_fee: 250n },
        loaded_accounts_data_size: 128n,
        modified_accounts: [{ address: k1, lamports: 94_750n, executable: false, owner: PUBKEY_SYSTEM, data_hash: 0n }],
        rollback_accounts: [{ address: k1, lamports: 94_750n, executable: false, owner: PUBKEY_SYSTEM, data_hash: 0n }],
      }
    );
    const txnDec = decodeFixture(txnWire);
    assert.equal(txnDec.schema, "txn");
    assert.equal(txnDec.entrypoint, Entrypoint.TXN_EXECUTE);
    assert.equal(txnDec.fixture.input.tx.message.version, TransactionVersion.V1);
    assert.equal(txnDec.fixture.input.tx.message.v1_config.priority_fee, 0n);
    assert.equal(txnDec.fixture.input.tx.message.v1_config.compute_unit_limit, 50000);
    assert.equal(txnDec.fixture.input.tx.message.v1_config.loaded_accounts_data_size_limit, undefined);
    assert.equal(txnDec.fixture.input.tx.message.v1_config.heap_size, 32768);
    assert.deepEqual(txnDec.fixture.input.tx.message.address_table_lookups[0].writable_indexes, [0, 3]);
    assert.equal(txnDec.fixture.output.fee_details.transaction_fee, 5000n);
    assert.equal(txnDec.fixture.output.fee_details.prioritization_fee, 250n);
    assert.equal(txnDec.fixture.output.depleted_units, 10n);
    assert.ok(txnDec.fixture.output._present.has(12));
    assert.ok(txnDec.fixture.output._present.has(17));

    // 3. BlockFixture (with Inflation doubles, PrevVoteAccount, CostTracker, LeaderSchedule, StakeDelegations)
    const lt = Buffer.alloc(2048, 0x05);
    const ns16 = Buffer.alloc(16);
    ns16.writeBigUInt64LE(400_000_000n, 0);
    const lsHash = Buffer.alloc(16, 0x77);
    const blockWire = encodeFixture(
      Entrypoint.BLOCK_EXECUTE,
      {
        txns: [txnDec.fixture.input.tx],
        acct_states: [
          { address: k1, lamports: 500_000n, executable: false, owner: PUBKEY_SYSTEM, data: Buffer.from("abc") },
        ],
        bank: {
          blockhash_queue: [{ blockhash: bh, lamports_per_signature: 5000n }],
          rbh_lamports_per_signature: 5000,
          fee_rate_governor: { target_lamports_per_signature: 5000n, burn_percent: 50 },
          slot: 101n,
          parent_slot: 100n,
          capitalization: 1_000_000_000n,
          ns_per_slot: ns16,
          inflation: { initial: 0.08, terminal: 0.015, taper: 0.15, foundation: 0.05, foundation_term: 7.0 },
          block_height: 50n,
          poh: bh,
          parent_bank_hash: k2,
          parent_lt_hash: lt,
          parent_signature_count: 12n,
          features: { features: [BLAKE3_SYSCALL_FEATURE_ID] },
          vote_accounts_t_1: [
            {
              address: k1,
              node_pubkey: k2,
              stake: 50000n,
              commission_bps: 500,
              epoch_credits: [{ epoch: 10n, credits: 100n, prev_credits: 50n }],
              version: VoteAccountVersion.V4,
              inflation_rewards_collector: k1,
              block_revenue_collector: k2,
              block_revenue_commission_bps: 1000,
              pending_delegator_rewards: 42n,
            },
          ],
          vote_accounts_t_2: [],
        },
      },
      {
        has_error: false,
        slot_capitalization: 999_997_500n,
        bank_hash: bh,
        cost_tracker: { block_cost: 2067n },
        leader_schedule: {
          leaders_epoch: 11n,
          leaders_slot0: 432000n,
          leaders_slot_cnt: 432000n,
          leader_pub_cnt: 1n,
          leaders_sched_cnt: 432000n,
          leader_schedule_hash: lsHash,
        },
        stake_delegations: [
          {
            stake_account: k1,
            vote_account: k2,
            stake: 50000n,
            activation_epoch: 5n,
            deactivation_epoch: 0xffffffffffffffffn,
            credits_observed: 100n,
            lamports: 52282880n,
            data_len: 200n,
          },
        ],
      }
    );
    const blkDec = decodeFixture(blockWire);
    assert.equal(blkDec.schema, "block");
    assert.equal(blkDec.entrypoint, Entrypoint.BLOCK_EXECUTE);
    assert.equal(blkDec.fixture.input.bank.slot, 101n);
    assert.equal(blkDec.fixture.input.bank.inflation.initial, 0.08);
    assert.equal(blkDec.fixture.input.bank.inflation.terminal, 0.015);
    assert.equal(blkDec.fixture.input.bank.inflation.foundation_term, 7.0);
    assert.equal(blkDec.fixture.input.bank.vote_accounts_t_1[0].version, VoteAccountVersion.V4);
    assert.equal(blkDec.fixture.input.bank.vote_accounts_t_1[0].pending_delegator_rewards, 42n);
    assert.equal(blkDec.fixture.output.cost_tracker.block_cost, 2067n);
    assert.ok(blkDec.fixture.output.leader_schedule.leader_schedule_hash.equals(lsHash));
    assert.equal(blkDec.fixture.output.stake_delegations[0].stake, 50000n);
    assert.ok(blkDec.fixture.output._present.has(3));
    assert.ok(blkDec.fixture.output._present.has(5));
    assert.ok(blkDec.fixture.output._present.has(6));
  });
});

describe("golden conformance vectors (vectors.mjs)", () => {
  it("provides 40+ unique, valid protosol-encoded vectors across all 4 suites", () => {
    const vectors = buildGoldenVectors();
    assert.ok(vectors.length >= 40, `Expected >= 40 golden vectors, got ${vectors.length}`);

    const ids = new Set();
    const counts = { elf_loader: 0, vm_validate: 0, vm_interp: 0, syscall: 0 };
    for (const v of vectors) {
      assert.ok(!ids.has(v.id), `Duplicate vector ID: ${v.id}`);
      ids.add(v.id);
      assert.ok(Buffer.isBuffer(v.wire) && v.wire.length > 0, `Vector ${v.id} missing wire bytes`);
      const decoded = decodeFixture(v.wire);
      assert.ok(decoded.schema in counts, `Unexpected schema ${decoded.schema} for ${v.id}`);
      counts[decoded.schema]++;
    }

    assert.ok(counts.elf_loader >= 10, `Expected >= 10 ELF vectors, got ${counts.elf_loader}`);
    assert.ok(counts.vm_validate >= 10, `Expected >= 10 VM validate vectors, got ${counts.vm_validate}`);
    assert.ok(counts.vm_interp >= 15, `Expected >= 15 VM interp vectors, got ${counts.vm_interp}`);
    assert.ok(counts.syscall >= 12, `Expected >= 12 syscall/CPI vectors, got ${counts.syscall}`);
  });
});

/**
 * Vectors of ours the way that they come from outside. Ours say only what they are about, those from outside everything, so
 * here they say what comes out of the virtual machine: `{ id, schema, fixture, meta, wire, actual }`.
 */
function vectorsFromOutside(ids) {
  const golden = buildGoldenVectors();
  const cases = ids.map((id) => {
    const vector = golden.find((v) => v.id === id);
    assert.ok(vector, `Missing sample vector ${id}`);
    return { id, meta: {}, ...decodeFixture(vector.wire) };
  });
  return executeCasesBatch(cases).map((actual, i) => {
    const { id, entrypoint, fixture } = cases[i];
    const [error_kind, error] = actual.kind === "syscall" ? solanaError(actual) : [];
    const output = {
      elf_loader: () => actual,
      vm_validate: () => ({ result: actual.result, success: actual.success }),
      vm_interp: () => fixture.output,
      syscall: () => ({
        error_kind,
        error,
        r0: error_kind ? 0n : actual.r0,
        cu_avail: actual.cu_avail,
        depleted_units: actual.depleted_units,
        heap_hash: actual.heap_hash,
        stack_hash: actual.stack_hash,
        rodata_hash: actual.rodata_hash,
        input_data_regions: actual.regions,
      }),
    }[actual.kind]();
    const wire = encodeFixture(entrypoint, fixture.input, output);
    return { id, meta: {}, wire, actual, ...decodeFixture(wire) };
  });
}

describe("Blood SVM conformance runner (runner.mjs)", () => {
  it("executes all golden vectors against real Blood SVM with 100% pass rate and writes scoreboard.json", () => {
    const sb = runConformance({
      outPath: DEFAULT_SCOREBOARD_PATH,
      writeScoreboard: true,
      quiet: true,
    });

    assert.equal(sb.summary.failed, 0, `Unexpected conformance failures:\n${JSON.stringify(sb.failures, null, 2)}`);
    assert.equal(sb.summary.passed, sb.summary.total);
    assert.ok(sb.summary.total >= 60, `Expected >= 60 total vectors, got ${sb.summary.total}`);
    assert.equal(sb.summary.passRatePct, 100);

    // Verify scoreboard.json on disk matches returned summary
    const onDisk = JSON.parse(readFileSync(DEFAULT_SCOREBOARD_PATH, "utf8"));
    assert.equal(onDisk.summary.passed, sb.summary.passed);
    assert.equal(onDisk.summary.failed, 0);
    assert.equal(onDisk.summary.total, sb.summary.total);
    assert.equal(onDisk.suites.elf_loader.failed, 0);
    assert.equal(onDisk.suites.vm_validate.failed, 0);
    assert.equal(onDisk.suites.vm_interp.failed, 0);
    assert.equal(onDisk.suites.syscall.failed, 0);
  });

  it("supports live --dir loading of raw .fix protosol files on disk", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "blood-svm-conformance-"));
    try {
      // Pick one vector from each of the 4 schemas and materialize as `.fix` files
      const sample = vectorsFromOutside([
        "elf/v3-strict-rodata-entry-offset-ok",
        "validate/reject-jump-into-lddw-second-word",
        "interp/callx-unaligned-truncation-v3",
        "syscall/sha256-multi-slice-abc",
        "syscall/blake3-multichunk-2049b-tree",
        "syscall/cpi-invoke-signed-c-pda-signer",
      ]);
      sample.forEach((v, idx) => {
        writeFileSync(join(tmpDir, `${idx}_${v.id.replace(/\//g, "_")}.fix`), v.wire);
      });

      const sb = runConformance({
        dir: tmpDir,
        writeScoreboard: false,
        quiet: true,
      });
      assert.equal(sb.summary.total, sample.length);
      assert.equal(sb.summary.passed, sample.length, JSON.stringify(sb.failures, null, 2));
      assert.equal(sb.summary.failed, 0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("holds a vector from outside to everything that it says", () => {
    const [program, noProgram, call, refusal] = vectorsFromOutside([
      "elf/v3-strict-rodata-entry-offset-ok",
      "elf/reject-lenient-bad-reloc-type",
      "syscall/cpi-invoke-signed-c-pda-signer",
      "syscall/memcpy-overlap-fault",
    ]);
    /** The vector with another output has to disagree, and only in the thing that was changed. */
    const disagrees = (item, name, change) => {
      const output = structuredClone(item.fixture.output);
      change(output);
      const differences = compareCase({ ...item, fixture: { ...item.fixture, output } }, item.actual);
      assert.equal(differences.length, 1, `${item.id}, ${name}: ${JSON.stringify(differences)}`);
      assert.ok(differences[0].startsWith(name), differences[0]);
    };
    for (const item of [program, noProgram, call, refusal]) assert.deepEqual(compareCase(item, item.actual), [], item.id);

    for (const name of ["rodata_hash", "text_cnt", "text_off", "entry_pc", "calldests_hash"]) {
      for (const item of [program, noProgram]) disagrees(item, name, (o) => (o[name] += 1n));
    }
    disagrees(program, "err_code", (o) => (o.err_code = 1));
    disagrees(noProgram, "err_code", (o) => (o.err_code = 1));
    disagrees(noProgram, "err_code", (o) => (o.err_code = 0));
    disagrees(program, "field 7", (o) => o._present.add(7));

    for (const item of [call, refusal]) {
      for (const name of ["r0", "cu_avail", "depleted_units", "heap_hash", "stack_hash", "rodata_hash"]) {
        disagrees(item, name, (o) => (o[name] += 1n));
      }
    }
    disagrees(call, "input_data_regions", (o) => o.input_data_regions.pop());
    disagrees(call, "region 1 offset", (o) => (o.input_data_regions[1].offset += 1n));
    disagrees(call, "region 1 is_writable", (o) => (o.input_data_regions[1].is_writable = !o.input_data_regions[1].is_writable));
    disagrees(call, "region 1 content_hash", (o) => (o.input_data_regions[1].content_hash += 1n));
    assert.notDeepEqual([refusal.fixture.output.error_kind, refusal.fixture.output.error], [0, 0n]);
    disagrees(refusal, "error", (o) => (o.error += 1n));
    disagrees(refusal, "error", (o) => (o.error_kind = 1));
    disagrees(call, "field 10", (o) => o._present.add(10));
  });

  it("strictly checks every field and mutation on instr, txn, and block outputs", () => {
    const k1 = Buffer.alloc(32, 0xaa);
    const k2 = Buffer.alloc(32, 0xbb);
    const bh = Buffer.alloc(32, 0xcc);
    const lsHash = Buffer.alloc(16, 0xdd);

    const checkMut = (schema, baseOutput, actual, name, change) => {
      const output = structuredClone(baseOutput);
      change(output);
      const diffs = compareCase({ id: `mut/${schema}/${name}`, schema, meta: {}, fixture: { output } }, actual);
      assert.equal(diffs.length, 1, `${schema}/${name}: ${JSON.stringify(diffs)}`);
      assert.ok(diffs[0].startsWith(name), `${schema}/${name}: got ${diffs[0]}`);
    };

    // --- instr (success) ---
    const instrOkOut = {
      result: 0,
      custom_err: 0,
      cu_avail: 199850n,
      depleted_units: 0n,
      return_data_hash: 0x1234n,
      modified_accounts: [
        { address: k1, lamports: 900n, owner: PUBKEY_SYSTEM, executable: false, data_hash: 0n },
        { address: k2, lamports: 100n, owner: PUBKEY_SYSTEM, executable: false, data_hash: 0x5555n },
      ],
      _present: new Set([3, 4, 6]),
    };
    const instrOkAct = structuredClone(instrOkOut);
    assert.deepEqual(compareCase({ schema: "instr", meta: {}, fixture: { output: instrOkOut } }, instrOkAct), []);
    checkMut("instr", instrOkOut, instrOkAct, "result", (o) => (o.result = 2));
    checkMut("instr", instrOkOut, instrOkAct, "custom_err", (o) => (o.custom_err = 9));
    checkMut("instr", instrOkOut, instrOkAct, "cu_avail", (o) => (o.cu_avail += 1n));
    checkMut("instr", instrOkOut, instrOkAct, "depleted_units", (o) => (o.depleted_units = 5n));
    checkMut("instr", instrOkOut, instrOkAct, "return_data_hash", (o) => (o.return_data_hash += 1n));
    checkMut("instr", instrOkOut, instrOkAct, "modified_accounts[", (o) => (o.modified_accounts[0].lamports += 1n));
    checkMut("instr", instrOkOut, instrOkAct, "modified_accounts[", (o) => (o.modified_accounts[0].owner = k2));
    checkMut("instr", instrOkOut, instrOkAct, "modified_accounts[", (o) => (o.modified_accounts[0].executable = true));
    checkMut("instr", instrOkOut, instrOkAct, "modified_accounts[", (o) => (o.modified_accounts[1].data_hash += 1n));
    checkMut("instr", instrOkOut, instrOkAct, "field 99", (o) => o._present.add(99));

    // --- instr (error: ignores modified_accounts, checks result non-zero, custom_err, cu_avail, depleted_units) ---
    const instrErrOut = {
      result: 26,
      custom_err: 42,
      cu_avail: 0n,
      depleted_units: 500n,
      return_data_hash: 0n,
      modified_accounts: [{ address: k1, lamports: 1n, owner: PUBKEY_SYSTEM, executable: false, data_hash: 0n }],
      _present: new Set([1, 2, 3, 4, 7]),
    };
    const instrErrAct = { ...structuredClone(instrErrOut), result: 26, modified_accounts: [] };
    assert.deepEqual(compareCase({ schema: "instr", meta: {}, fixture: { output: instrErrOut } }, instrErrAct), []);
    checkMut("instr", instrErrOut, instrErrAct, "result", (o) => (o.result = 0));
    checkMut("instr", instrErrOut, { ...instrErrAct, result: 31, custom_err: 0 }, "result", (o) => (o.custom_err = 0));
    checkMut("instr", instrErrOut, instrErrAct, "custom_err", (o) => (o.custom_err = 43));
    checkMut("instr", instrErrOut, instrErrAct, "cu_avail", (o) => (o.cu_avail = 1n));
    checkMut("instr", instrErrOut, instrErrAct, "depleted_units", (o) => (o.depleted_units = 499n));

    // --- txn ---
    const txnOut = {
      executed: true,
      txn_error: 9,
      instruction_error: 26,
      instruction_error_index: 1,
      custom_error: 7,
      return_data_hash: 0xabcd01n,
      executed_units: 300n,
      depleted_units: 50n,
      fee_details: { transaction_fee: 5000n, prioritization_fee: 100n, _present: new Set([1, 2]) },
      loaded_accounts_data_size: 256n,
      modified_accounts: [{ address: k1, lamports: 95_000n, owner: PUBKEY_SYSTEM, executable: false, data_hash: 0n }],
      rollback_accounts: [{ address: k1, lamports: 95_000n, owner: PUBKEY_SYSTEM, executable: false, data_hash: 0n }],
      _present: new Set([1, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17]),
    };
    const txnAct = structuredClone(txnOut);
    assert.deepEqual(compareCase({ schema: "txn", meta: {}, fixture: { output: txnOut } }, txnAct), []);
    checkMut("txn", txnOut, txnAct, "executed", (o) => (o.executed = false));
    checkMut("txn", txnOut, txnAct, "txn_error", (o) => (o.txn_error = 8));
    checkMut("txn", txnOut, txnAct, "instruction_error", (o) => (o.instruction_error = 3));
    checkMut("txn", txnOut, txnAct, "instruction_error_index", (o) => (o.instruction_error_index = 2));
    checkMut("txn", txnOut, txnAct, "custom_error", (o) => (o.custom_error = 8));
    checkMut("txn", txnOut, txnAct, "return_data_hash", (o) => (o.return_data_hash += 1n));
    checkMut("txn", txnOut, txnAct, "executed_units", (o) => (o.executed_units += 1n));
    checkMut("txn", txnOut, txnAct, "depleted_units", (o) => (o.depleted_units += 1n));
    checkMut("txn", txnOut, txnAct, "fee_details.transaction_fee", (o) => (o.fee_details.transaction_fee += 1n));
    checkMut("txn", txnOut, txnAct, "fee_details.prioritization_fee", (o) => (o.fee_details.prioritization_fee += 1n));
    checkMut("txn", txnOut, txnAct, "loaded_accounts_data_size", (o) => (o.loaded_accounts_data_size += 1n));
    checkMut("txn", txnOut, txnAct, "modified_accounts[", (o) => (o.modified_accounts[0].lamports += 1n));
    checkMut("txn", txnOut, txnAct, "rollback_accounts[", (o) => (o.rollback_accounts[0].lamports += 1n));
    checkMut("txn", txnOut, txnAct, "field 20", (o) => o._present.add(20));

    // --- block ---
    const blkOut = {
      has_error: false,
      slot_capitalization: 1000n,
      bank_hash: bh,
      cost_tracker: { block_cost: 2067n, _present: new Set([1]) },
      leader_schedule: {
        leaders_epoch: 10n,
        leaders_slot0: 100n,
        leaders_slot_cnt: 432000n,
        leader_pub_cnt: 2n,
        leaders_sched_cnt: 432000n,
        leader_schedule_hash: lsHash,
        _present: new Set([1, 2, 3, 4, 5, 6]),
      },
      stake_delegations: [
        {
          stake_account: k1,
          vote_account: k2,
          stake: 500n,
          activation_epoch: 1n,
          deactivation_epoch: 99n,
          credits_observed: 12n,
          lamports: 1000n,
          data_len: 200n,
          _present: new Set([1, 2, 3, 4, 5, 6, 7, 8]),
        },
      ],
      _present: new Set([2, 3, 4, 5, 6]),
    };
    const blkAct = structuredClone(blkOut);
    assert.deepEqual(compareCase({ schema: "block", meta: {}, fixture: { output: blkOut } }, blkAct), []);
    checkMut("block", blkOut, blkAct, "has_error", (o) => (o.has_error = true));
    checkMut("block", blkOut, blkAct, "slot_capitalization", (o) => (o.slot_capitalization += 1n));
    checkMut("block", blkOut, blkAct, "bank_hash", (o) => (o.bank_hash = Buffer.alloc(32, 0x01)));
    checkMut("block", blkOut, blkAct, "cost_tracker.block_cost", (o) => (o.cost_tracker.block_cost += 1n));
    checkMut("block", blkOut, blkAct, "leader_schedule.leaders_epoch", (o) => (o.leader_schedule.leaders_epoch += 1n));
    checkMut("block", blkOut, blkAct, "leader_schedule.leader_schedule_hash", (o) => (o.leader_schedule.leader_schedule_hash = Buffer.alloc(16, 0x02)));
    checkMut("block", blkOut, blkAct, "stake_delegations[0].stake", (o) => (o.stake_delegations[0].stake += 1n));
    checkMut("block", blkOut, blkAct, "field 12", (o) => o._present.add(12));
  });

  it("executes KIND_INSTR, KIND_TXN, and KIND_BLOCK end-to-end through the native Blood SVM binary", () => {
    const payer = Buffer.alloc(32, 0x31);
    const dest = Buffer.alloc(32, 0x32);
    const bh = Buffer.alloc(32, 0x33);
    const parentBh = Buffer.alloc(32, 0x34);
    const sig = Buffer.alloc(64, 0x35);
    const transferData = Buffer.alloc(12);
    transferData.writeUInt32LE(2, 0); // System::Transfer
    transferData.writeBigUInt64LE(500_000n, 4);

    // 1. KIND_INSTR: System::Transfer 500_000 lamports
    const instrWire = encodeFixture(
      Entrypoint.INSTR_EXECUTE,
      {
        program_id: PUBKEY_SYSTEM,
        accounts: [
          { address: payer, lamports: 5_000_000n, executable: false, owner: PUBKEY_SYSTEM, data: Buffer.alloc(0) },
          { address: dest, lamports: 1_000_000n, executable: false, owner: PUBKEY_SYSTEM, data: Buffer.alloc(0) },
          { address: PUBKEY_SYSTEM, lamports: 1n, executable: true, owner: PUBKEY_NATIVE_LOADER, data: Buffer.from("solana_system_program") },
        ],
        instr_accounts: [
          { index: 0, is_writable: true, is_signer: true },
          { index: 1, is_writable: true, is_signer: false },
        ],
        data: transferData,
        cu_avail: 200_000n,
      },
      {
        result: 0,
        custom_err: 0,
        cu_avail: 199_850n,
        depleted_units: 0n,
        return_data_hash: 0n,
        modified_accounts: [
          { address: payer, lamports: 4_500_000n, executable: false, owner: PUBKEY_SYSTEM, data_hash: 0n },
          { address: dest, lamports: 1_500_000n, executable: false, owner: PUBKEY_SYSTEM, data_hash: 0n },
          {
            address: PUBKEY_SYSTEM,
            lamports: 1n,
            executable: true,
            owner: PUBKEY_NATIVE_LOADER,
            data_hash: xxh64(Buffer.from("solana_system_program")),
          },
        ],
      }
    );

    // 2. KIND_TXN: Legacy System::Transfer transaction
    const sanitizedTx = {
      message: {
        header: {
          num_required_signatures: 1,
          num_readonly_signed_accounts: 0,
          num_readonly_unsigned_accounts: 1,
        },
        account_keys: [payer, dest, PUBKEY_SYSTEM],
        recent_blockhash: bh,
        instructions: [{ program_id_index: 2, accounts: [0, 1], data: transferData }],
        address_table_lookups: [],
        version: TransactionVersion.LEGACY,
      },
      message_hash: bh,
      signatures: [sig],
    };
    assert.ok(serializeSanitizedTx(sanitizedTx).length > 0);
    const txnWire = encodeFixture(
      Entrypoint.TXN_EXECUTE,
      {
        tx: sanitizedTx,
        account_shared_data: [
          { address: payer, lamports: 5_000_000n, executable: false, owner: PUBKEY_SYSTEM, data: Buffer.alloc(0) },
          { address: dest, lamports: 1_000_000n, executable: false, owner: PUBKEY_SYSTEM, data: Buffer.alloc(0) },
          { address: PUBKEY_SYSTEM, lamports: 1n, executable: true, owner: PUBKEY_NATIVE_LOADER, data: Buffer.from("solana_system_program") },
        ],
        bank: {
          blockhash_queue: [{ blockhash: bh, lamports_per_signature: 5000n }],
          rbh_lamports_per_signature: 5000,
          fee_rate_governor: { target_lamports_per_signature: 5000n, burn_percent: 50 },
        },
      },
      {
        executed: true,
        txn_error: 0,
        instruction_error: 0,
        instruction_error_index: 0,
        custom_error: 0,
        return_data_hash: 0n,
        executed_units: 150n,
        depleted_units: 0n,
        fee_details: { transaction_fee: 5000n, prioritization_fee: 0n },
        loaded_accounts_data_size: 213n,
        modified_accounts: [
          { address: payer, lamports: 4_495_000n, executable: false, owner: PUBKEY_SYSTEM, data_hash: 0n },
          { address: dest, lamports: 1_500_000n, executable: false, owner: PUBKEY_SYSTEM, data_hash: 0n },
        ],
        rollback_accounts: [],
      }
    );

    // 3. KIND_BLOCK: Single-tx block
    const blkWire = encodeFixture(
      Entrypoint.BLOCK_EXECUTE,
      {
        txns: [sanitizedTx],
        acct_states: [
          { address: payer, lamports: 5_000_000n, executable: false, owner: PUBKEY_SYSTEM, data: Buffer.alloc(0) },
          { address: dest, lamports: 1_000_000n, executable: false, owner: PUBKEY_SYSTEM, data: Buffer.alloc(0) },
          { address: PUBKEY_SYSTEM, lamports: 1n, executable: true, owner: PUBKEY_NATIVE_LOADER, data: Buffer.from("solana_system_program") },
        ],
        bank: {
          blockhash_queue: [{ blockhash: bh, lamports_per_signature: 5000n }],
          rbh_lamports_per_signature: 5000,
          fee_rate_governor: { target_lamports_per_signature: 5000n, burn_percent: 50 },
          slot: 2n,
          parent_slot: 1n,
          capitalization: 6_000_001n,
          poh: bh,
          parent_bank_hash: parentBh,
          parent_lt_hash: Buffer.alloc(2048),
        },
      },
      { has_error: false, slot_capitalization: 5_997_501n, bank_hash: Buffer.alloc(32) }
    );

    const cases = [
      { id: "e2e/instr", meta: {}, ...decodeFixture(instrWire) },
      { id: "e2e/txn", meta: {}, ...decodeFixture(txnWire) },
      { id: "e2e/block", meta: {}, ...decodeFixture(blkWire) },
    ];
    const [actInstr, actTxn, actBlk] = executeCasesBatch(cases);

    assert.deepEqual(compareCase(cases[0], actInstr), []);
    assert.deepEqual(compareCase(cases[1], actTxn), []);
    assert.equal(actBlk.has_error, false);
    assert.equal(actBlk.slot_capitalization, 5_997_501n);
    assert.equal(actBlk.bank_hash.length, 32);
    assert.ok(!actBlk.bank_hash.equals(Buffer.alloc(32)), "computed bank_hash must be non-zero");
  });
});
