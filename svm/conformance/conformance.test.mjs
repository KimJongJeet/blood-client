/**
 * Node test runner (`node --test svm/conformance/conformance.test.mjs`) verifying:
 *   1. Zero-dependency `protosol` Protobuf wire codec + XXH64 (seed 0) accuracy.
 *   2. All 62 golden `protosol`-encoded vectors decode cleanly across all 4 schemas.
 *   3. Real compiled Blood SVM binary executes the full conformance suite with 100% pass rate.
 *   4. Live `--dir` fixture directory runner loads `.fix` protobuf files and matches Blood SVM.
 *   5. `scoreboard.json` output schema and counters match execution results.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  decodeFeatureSet,
  decodeFixture,
  encodeFeatureSet,
  encodeFixture,
  Entrypoint,
  ErrKind,
  ProtoWriter,
  xxh64,
  xxh64OrZero,
} from "./proto.mjs";
import { DEFAULT_SCOREBOARD_PATH, runConformance } from "./runner.mjs";
import { BLAKE3_SYSCALL_FEATURE_ID, buildGoldenVectors } from "./vectors.mjs";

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
      const golden = buildGoldenVectors();
      // Pick one vector from each of the 4 schemas and materialize as `.fix` files
      const sample = [
        golden.find((v) => v.id === "elf/v3-strict-rodata-entry-offset-ok"),
        golden.find((v) => v.id === "validate/reject-jump-into-lddw-second-word"),
        golden.find((v) => v.id === "interp/callx-unaligned-truncation-v3"),
        golden.find((v) => v.id === "syscall/sha256-multi-slice-abc"),
        golden.find((v) => v.id === "syscall/blake3-multichunk-2049b-tree"),
        golden.find((v) => v.id === "syscall/cpi-invoke-signed-c-pda-signer"),
      ];
      sample.forEach((v, idx) => {
        assert.ok(v, `Missing sample vector at ${idx}`);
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
});
