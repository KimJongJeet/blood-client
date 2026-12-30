import { Chapter, partsOf } from "../Chapter";
import { Code } from "../Code";
import { Table } from "../Table";
import { A, C, Callout, Figures, P } from "../Text";

const Part = partsOf("svm-state");

const mono = (text: React.ReactNode) => (
  <span className="font-mono text-[15px] text-[#ffc9a8] [overflow-wrap:anywhere]">{text}</span>
);

const VM_DISPATCH_CODE = `// svm/machine.blood — core instruction & syscall dispatch loop
pub fn Machine.run(mut m: Machine, program: Program) -> Stop {
    let text: [u64] = program.text.view_of()
    let r: [u64; 16] = m.r
    let pc = m.place
    let left = m.units
    let why: Fault = .OutOfUnits
    while left != 0 {
        left -= 1
        let w = text[pc]
        pc += 1
        let d = (w >> 8) & 15
        let s = (w >> 12) & 15
        match w.to_u8() {
            CALL => {
                m.callers.push(Caller { r6: r[6], r7: r[7], r8: r[8], r9: r[9], frame: r[10], place: pc })
                if m.callers.len() == FRAMES { why = .TooDeep; break }
                r[10] = r[10] + program.frame
                pc = w >> 32
            }
            PURE => {
                m.r = r; m.place = pc; m.units = left
                let foreign = pure_foreign(w >> 32, r[1])
                if foreign != 0 { m.settle(foreign); return .Call { name: foreign } }
                r[0] = try { m.pure(program, w >> 32)? } catch { e => return .Fault { why: e, inside: true } }
                left = m.units
            }
            HOST => {
                m.r = r; m.place = pc; m.units = left
                m.settle((w >> 32).to_u32())
                return .Call { name: (w >> 32).to_u32() }
            }
            EXIT => {
                let depth = m.callers.len()
                if depth == 0 {
                    m.r = r; m.place = pc; m.units = left
                    return .Done { result: r[0] }
                }
                let c = m.callers[depth - 1]
                m.callers.truncate(depth - 1)
                r[6] = c.r6; r[7] = c.r7; r[8] = c.r8; r[9] = c.r9; r[10] = c.frame; pc = c.place
            }
            BEHIND => { why = .Overrun; break }
            _ => { /* 64-bit, 32-bit, endian, branch, and load/store ops */ }
        }
    }
    m.r = r; m.place = pc; m.units = left
    .Fault { why, inside: false }
}`;

const ROCKSDB_KEYS_CODE = `// state/src/db.rs — RocksDB WAL ceiling, prefix Bloom config, and inverted key codecs
let max_wal_bytes: u64 = if cache_mb >= 512 {
    2 * 1024 * 1024 * 1024 // 2 GiB hard ceiling across all 8 column families
} else {
    64 * 1024 * 1024
};
db_opts.set_max_total_wal_size(max_wal_bytes);
db_opts.set_max_background_jobs(8);
db_opts.set_allow_concurrent_memtable_write(true);

// Per-CF options: LZ4 active levels, Zstd bottommost, 10-bit Bloom, 32-byte fixed prefix
opts.set_compression_type(DBCompressionType::Lz4);
opts.set_bottommost_compression_type(DBCompressionType::Zstd);
if prefix32 {
    opts.set_prefix_extractor(SliceTransform::create_fixed_prefix(32));
    opts.set_memtable_prefix_bloom_ratio(0.1);
    block_opts.set_whole_key_filtering(false);
}

#[inline]
fn owner_token_key(owner: &[u8; 32], token_account: &[u8; 32]) -> [u8; 64] {
    let mut key = [0u8; 64];
    key[0..32].copy_from_slice(owner);
    key[32..64].copy_from_slice(token_account);
    key
}

#[inline]
fn addr_sig_key(addr: &[u8; 32], slot: u64, tx_index: u32) -> [u8; 44] {
    let mut key = [0u8; 44];
    key[0..32].copy_from_slice(addr);
    key[32..40].copy_from_slice(&(!slot).to_be_bytes());
    key[40..44].copy_from_slice(&(!tx_index).to_be_bytes());
    key
}`;

const APPENDVEC_BTAP_CODE = `// state/src/appendvec.rs — zero-copy 136-byte Agave AppendVec record framing
pub const STORE_META_OVERHEAD: usize = 136; // 48B StoredMeta + 56B AccountMeta + 32B hash
pub const APPEND_VEC_ALIGNMENT: usize = 8;

#[inline(always)]
pub const fn calculate_stored_size(data_len: usize) -> usize {
    (STORE_META_OVERHEAD + data_len + (APPEND_VEC_ALIGNMENT - 1)) & !(APPEND_VEC_ALIGNMENT - 1)
}

// state/src/tap.rs — BTAP v1 binary frame decoded off blood-node /tap
pub const BTAP_MAGIC: &[u8; 4] = b"BTAP";
pub const BTAP_VERSION: u8 = 1;
const BTAP_MIN_PAYLOAD_LEN: usize = 1 + 8 + 8 + 8 + 32 + 4; // ver, slot, parent, time, hash, tx_count`;

const SEED_HYDRATION_CODE = `// svm/state_rpc.blood — freshness-preserving write-through binary seeding
pub fn apply_rpc_seed(mut store: Store, body: [u8]) -> (u64, Vec<Key>, Vec<u8>) {
    let .Some((slot, count)) = rpc_seed_validate(body) else {
        return (0, [], std.bytes.of_str("{\\"ok\\":false,\\"seeded\\":0,\\"slot\\":0}"))
    }
    let r = std.bytes.Reader.new(body)
    let _ = r.u64_le() // authoritative snapshot or RPC context slot
    let _ = r.u16_le() // count <= RPC_SEED_BATCH_MAX (100)
    let seeded_keys: Vec<Key> = Vec.with_capacity(count)

    for _ in 0..count {
        let .Some(kb) = r.take(32) else { break }
        let key = key_at(kb, 0)
        let .Some(present) = r.u8() else { break }
        if present == 0 {
            if key != INSTRUCTIONS && (!store.knows(key) || store.is_stale(key) || store.changed(key) <= slot) {
                store.put_empty_at(key, slot)
                if store.knows(key) { seeded_keys.push(key) }
            }
            continue
        }
        let .Some(ob) = r.take(32) else { break }
        let .Some(lamports) = r.u64_le() else { break }
        let .Some(exec_b) = r.u8() else { break }
        let .Some(dl) = r.u32_le() else { break }
        let .Some(data_slice) = r.take(dl.to_u64()) else { break }

        if key != INSTRUCTIONS && (!store.knows(key) || store.is_stale(key) || store.changed(key) <= slot) {
            if lamports == 0 {
                store.put_empty_at(key, slot)
            } else {
                store.put_at(key, Account { owner: key_at(ob, 0), lamports, data: data_slice.to_vec(), executable: exec_b == 1 }, slot)
            }
            if store.knows(key) { seeded_keys.push(key) }
        }
    }
    // Caller (svm/line.blood) immediately runs Live.replay_recent(slot, seeded_keys) if slot < market.slot
    (slot, move seeded_keys, out.into_vec())
}`;

export async function SvmAndState() {
  return (
    <Chapter slug="svm-state">
      <Part id="tiers">
        <P>
          Blood Client separates network consensus ingestion, in-memory virtual machine execution, and full-chain disk persistence into three dedicated processes on the same bare-metal host. Every read, quote, priority fee estimate, and local transaction simulation traverses those three local tiers before an external Solana RPC endpoint is ever considered.
        </P>
        <Table
          label="Three-tier Blood-first data plane"
          head={["Tier", "Backing Store", "Core Responsibilities", "Primary Internal Paths"]}
          named={[1, 2, 3]}
          widths="minmax(0,0.85fr) minmax(0,1fr) minmax(0,1.35fr) minmax(0,1fr)"
          rows={[
            [
              <>Tier 1: <C>blood-node</C></>,
              "Single-threaded Blood RAM ring",
              "Gossip roster, Turbine and repair shred assembly, Merkle and Ed25519 verification, authoritative live slot head, rolling blockhash cache, and direct QUIC TPU writes to scheduled slot leaders.",
              <>{mono("/live")}, {mono("/hash")}, {mono("/tap")}, {mono("/send")}</>,
            ],
            [
              <>Tier 2: <C>blood-svm</C></>,
              "Pure-Blood RAM (up to 4M accounts / 16 GiB data weight on bare metal)",
              "In-process sBPF virtual machine, tracked bonding curves and AMM pools, 20-slot rolling priority fee oracle, funding and spoof forensics, plus non-mutating simulateTransaction and simulateBundle.",
              <>{mono("/market/rpc/*")}, {mono("/market/explorer/*")}, {mono("/market/candles/*")}</>,
            ],
            [
              <>Tier 3: <C>blood-state</C></>,
              "Rust / RocksDB on Enterprise U.2 NVMe (8 column families)",
              "Full mainnet state archive (1.25B+ accounts, 771M+ SPL and Token-2022 accounts, 58M+ verified address signatures), cold-account hydration backing, and native WebSocket Geyser fanout.",
              <>{mono("/state/account/:pk")}, {mono("/state/accounts")}, {mono("/state/tokens/:owner")}, {mono("/ws")}</>,
            ],
          ]}
        />
        <P>
          Server routes resolve chain state through <C>web/src/lib/blood-chain.ts</C> and <C>web/src/lib/blood-rpc.ts</C> in strict locality order: <C>blood-svm</C> RAM first, Level 3 <C>blood-state</C> NVMe second, a bounded in-process hybrid LRU cache (<C>2,000</C> entries, <C>10 s</C> TTL) third, and an external RPC failover only when every local tier either lacks the pubkey or holds a slot marked stale. Batch helpers chunk automatically at <C>100</C> accounts per <C>getMultipleAccounts</C> call and <C>256</C> signatures per <C>getSignatureStatuses</C> call while preserving exact input ordering and telemetry counts (<C>rpcCalls</C>).
        </P>
        <P>
          Two pure-byte fast paths eliminate unnecessary network hops on hot swap routes. <C>decodeMintSupplyBytes</C> in <C>web/src/lib/blood-chain-pure.ts</C> parses the raw little-endian <C>u64</C> supply at byte offset <C>36</C> and decimals at byte <C>44</C> directly from 82-byte SPL Token or TLV Token-2022 mint accounts already held in RAM or NVMe, replacing <C>getTokenSupply</C> RPC calls. For quote reads, <C>bloodReadQuoteAccounts</C> intercepts Solana&apos;s native Wrapped SOL mint (<C>So111...1112</C>) and serves its immutable 82-byte mint payload (<C>IMMUTABLE_WSOL_MINT_DATA_BASE64</C>, <C>decimals = 9</C>, initialized, no mint or freeze authority) straight from memory at <C>0 RPC</C>, preventing spurious stale-account fallbacks during heavy WSOL slot contention.
        </P>
      </Part>

      <Part id="sbpf">
        <P>
          The execution engine under <C>svm/</C> runs mainnet Solana programs in pure Blood without linking Agave, <C>solana-rbpf</C>, or any Solana Rust SDK crate. When a program account is invoked for the first time, <C>read_program</C> in <C>svm/elf.blood</C> parses the 64-bit little-endian ELF binary across sBPF versions <C>0</C> through <C>3</C>: strict version 3 binaries (<C>read_strict</C>) place optional read-only data at virtual address <C>0</C> and executable text at <C>0x1_0000_0000</C> with zero dynamic tables, while versions 0 through 2 (<C>read_lenient</C>) validate non-overlapping sections, reject writable <C>.data</C> and <C>.bss</C> segments, resolve call relocations, and lower every 8-byte instruction word once into a pre-verified opcode stream terminated by a <C>BEHIND</C> overrun sentinel.
        </P>
        <Table
          label="Blood sBPF virtual machine address space and execution bounds"
          head={["Region / Limit", "Base Address or Bound", "Implementation Detail"]}
          named={[1, 2]}
          widths="minmax(0,0.9fr) minmax(0,1fr) minmax(0,1.6fr)"
          rows={[
            ["Program text", mono("TEXT_AT = 0x1_0000_0000"), "Pre-lowered Vec<u64> words; Murmur3 syscall hashes are resolved at load time into PURE or HOST opcodes."],
            ["Call stack", mono("STACK_AT = 0x2_0000_0000"), "64 frames of 4 KiB (256 KiB ceiling). Starts at 4 frames (16 KiB) and doubles lazily via Machine.deepen."],
            ["Program heap", mono("HEAP_AT = 0x3_0000_0000"), "Bump-allocated via sol_alloc_free_ with 8-byte alignment under strict loaders; 8 CU per extra 32 KiB frame."],
            ["Serialized input", mono("INPUT_AT = 0x4_0000_0000"), "Binary-searched Piece stretches with hot-stretch near caching, 10 MiB per-account cap, and 20 MiB tx realloc budget."],
            ["Register file", mono("r: [u64; 16]"), "Registers r0–r10 mapped into a 16-slot array for mask-free 4-bit indexing (r1 = INPUT_AT, r2 = ix data, r10 = frame)."],
            ["CPI & trace caps", mono("DEPTH_MOST = 5, TRACE_MOST = 64"), "Enforces Solana reentrancy rules (self-CPI allowed, mutual reentrancy rejected) and 128-bit lamport conservation (Run.surplus)."],
          ]}
        />
        <P>
          Compute metering happens inside the hot fetch loop in <C>svm/machine.blood</C>: every instruction decrements <C>left</C> and faults <C>OutOfUnits</C> at zero, while syscalls charge exact Agave-equivalent compute units via <C>Machine.charge</C> (<C>100</C> CU for logs and sysvars, <C>946</C> CU base for CPI plus <C>length / 250</C> per serialized byte, <C>1,500</C> CU per PDA bump iteration, <C>85</C> CU base for SHA-256, Keccak-256, and SHA-512, and Curve25519/Ristretto point operations). Syscalls split into two layers: 13 memory and cryptographic calls in <C>svm/pure.blood</C> (<C>sol_memcpy_</C>, <C>sol_memmove_</C>, <C>sol_memset_</C>, <C>sol_memcmp_</C>, hashing, PDA derivation, curve ops, and <C>sol_alloc_free_</C>) run inline inside <C>Machine.run</C>, whereas runtime calls in <C>svm/syscalls.blood</C> (<C>Run.serve</C>) and <C>svm/calls.blood</C> (<C>Run.call</C>) yield <C>Stop.Call</C> to handle <C>sol_invoke_signed_rust</C>, <C>sol_invoke_signed_c</C>, <C>1,024</C>-byte return data, sibling instruction introspection, and sysvar copies (<C>CLOCK</C>, <C>RENT</C>, <C>SCHEDULE</C>, <C>REWARDS</C>, <C>RESTART</C>).
        </P>
        <Code code={VM_DISPATCH_CODE} file="svm/machine.blood" lang="blood" />
        <P>
          Native <C>SystemProgram</C> and <C>ComputeBudget</C> instructions bypass the bytecode interpreter altogether through <C>Run.native</C> in <C>svm/system.blood</C> at <C>150</C> CU each. For non-DEX block traffic, <C>try_apply_native_fastpath</C> in <C>svm/state_rpc.blood</C> stages writable copies of <C>SystemProgram.Transfer</C>, <C>SPL Token</C>, and plain or <C>ImmutableOwner</C> <C>Token-2022</C> transfers, <C>SyncNative</C>, and <C>CloseAccount</C> instructions (bailing out cleanly if transfer fees, hooks, non-transferable, or pausable TLV extensions appear), charging exact transaction fees and committing atomically so wallet balances remain exact across slots without spinning up the full sBPF loop.
        </P>
        <P>
          Both <C>Bank.simulate</C> and sequential multi-transaction <C>Bank.simulate_bundle</C> (up to 5 transactions in <C>svm/bank.blood</C>) execute with <C>generous = false</C> and <C>logging = true</C>, snapshot pre-bundle account state in <C>BundleOrig</C>, restore <C>Store</C> completely after the run, and return exact <C>unitsConsumed</C>, <C>loadedAccountsDataSize</C>, <C>logs</C>, <C>returnData</C>, grouped <C>innerInstructions</C>, and explicit <C>missing</C> and <C>stale</C> pubkey lists when cold state is required.
        </P>
      </Part>

      <Part id="rocksdb">
        <Figures
          items={[
            ["1.25B+", "indexed mainnet accounts"],
            ["771M+", "SPL & Token-2022 accounts"],
            ["58M+", "verified address signatures"],
            ["2 GiB", "hard RocksDB WAL cap"],
          ]}
        />
        <P>
          Level 3 <C>blood-state</C> (<C>state/src/db.rs</C>) is a multi-threaded Rust service wrapping RocksDB across eight purpose-built column families on Enterprise U.2 NVMe. Accounts, token entries, blocks, and transactions are serialized with compact <C>bincode</C> outside <C>StateDb.write_lock</C> so CPU-heavy encoding scales across cores before acquiring the single-writer batch commit lock.
        </P>
        <Table
          label="Level 3 RocksDB column families and key encoding"
          head={["Column Family", "Key Layout", "Value Encoding", "Query Path / RPC Served", "Tuning & Scale"]}
          named={[1, 2, 3, 4]}
          widths="minmax(0,0.82fr) minmax(0,1.05fr) minmax(0,0.95fr) minmax(0,1.25fr) minmax(0,0.88fr)"
          rows={[
            [
              mono("accounts"),
              mono("pubkey[32]"),
              <>bincode <C>StoredAccount</C> (slot, lamports, owner, exec, flags, data)</>,
              <><C>getAccountInfo</C>, <C>getMultipleAccounts</C>, <C>getBalance</C>, ALT lookup</>,
              "1.25B+ keys; 256 MiB WB, 10-bit Bloom",
            ],
            [
              mono("owner_tokens"),
              mono("owner[32] || token_acc[32]"),
              <>bincode <C>OwnerTokenEntry</C> (token_acc, mint, amount, program tag, slot)</>,
              <><C>getTokenAccountsByOwner</C>, Wallet X-Ray portfolio</>,
              "771M+ keys; 32B prefix extractor + prefix Bloom",
            ],
            [
              mono("owner_by_token"),
              mono("token_acc[32]"),
              mono("owner[32]"),
              "Ghost-free owner reassignment and zero-lamport close deletes",
              "64 MiB WB, 10-bit whole-key Bloom",
            ],
            [
              mono("blocks"),
              mono("slot.to_be_bytes()[8]"),
              <>bincode <C>StoredBlock</C> (slot, blockhash, parent, time, tx_count, sigs)</>,
              <><C>getBlock</C>, <C>/state/block/:slot</C></>,
              "64 MiB WB, ordered by ascending slot",
            ],
            [
              mono("txs"),
              mono("signature[64]"),
              <>bincode <C>StoredTx</C> (sig, slot, tx_index, fee, err, keys, raw bytes)</>,
              <><C>getTransaction</C>, <C>getSignatureStatuses</C>, cursor seek</>,
              "256 MiB WB, 10-bit Bloom, multi_get_cf",
            ],
            [
              mono("addr_sigs"),
              mono("addr[32] || (!slot)[8] || (!tx_idx)[4]"),
              <>bincode <C>AddrSigEntry</C> (sig, slot, tx_index, block_time, err)</>,
              <><C>getSignaturesForAddress</C> with <C>before</C> / <C>until</C> cursors</>,
              "58M+ keys; 32B prefix extractor, newest-first scan",
            ],
            [
              mono("dirty_slots"),
              mono("slot[8] || seq[8]"),
              "Packed deduplicated 32-byte writable pubkeys",
              "Live block mutations queued during snapshot load for reconciliation",
              "16 MiB WB, pruned after cutover",
            ],
            [
              mono("meta"),
              mono("ASCII metadata key"),
              mono("u8 / u64 LE"),
              "Snapshot readiness, watermarks, and /state/health counters",
              "16 MiB WB, synced on snapshot cutover",
            ],
          ]}
        />
        <P>
          Secondary indexes remain strictly ghost-free on every write. Inside <C>write_accounts_internal</C>, <C>StateDb</C> batch-reads <C>owner_by_token</C> alongside <C>accounts</C>: whenever an SPL or Token-2022 account changes owner (via <C>SetAuthority</C>) or closes to zero lamports, the old <C>owner_tokens</C> key is deleted in the same atomic <C>WriteBatch</C> that writes the updated account. For signature history, inverting <C>!slot</C> and <C>!tx_index</C> in big-endian lets <C>get_signatures_for_address</C> run a fast forward prefix iterator bounded by <C>next_prefix_32</C>, jumping straight to a <C>before</C> cursor in <C>O(log N)</C> by looking up its <C>(slot, tx_index)</C> in <C>txs</C>.
        </P>
        <Code code={ROCKSDB_KEYS_CODE} file="state/src/db.rs" lang="rust" />
        <P>
          All column families share a single LRU block cache (default <C>4,096 MiB</C> via <C>STATE_CACHE_MB</C>) with L0 index and filter blocks pinned in RAM, <C>LZ4</C> compression on upper levels for low-latency writes, and <C>Zstd</C> on the bottommost level for NVMe density.
        </P>
      </Part>

      <Part id="ingestion">
        <P>
          Bootstrapping a billion-plus account store without staging hundreds of gigabytes of temporary archive files requires streaming straight from HTTP into RocksDB. In <C>state/src/snapshot.rs</C>, peer discovery selects the lowest-RTT reachable snapshot hosts from <C>SNAPSHOT_URL</C>, <C>blood-node</C>&apos;s <C>/nodes</C> roster, or <C>SNAPSHOT_PEERS</C>, runs up to <C>40</C> concurrent 3-second <C>HEAD</C> probes (<C>20</C> in flight) to keep peers within <C>25,000</C> slots of the freshest snapshot, and runs a 1-second download throughput benchmark across the top <C>10</C> candidates.
        </P>
        <P>
          Once ranked, <C>stream_download_and_ingest</C> pipes the compressed HTTP response body through a bounded 256-chunk async-to-sync <C>ChannelReader</C> and a 1 MiB buffered reader directly into multi-frame <C>Zstd</C> or <C>MultiBzDecoder</C>, then through <C>tar::Archive</C> into <C>parse_appendvec_reader</C> (<C>state/src/appendvec.rs</C>). Peak temporary disk usage is <C>0 bytes</C>, and per-file RAM stays below Solana&apos;s <C>10 MiB</C> max account size even on multi-gigabyte compacted AppendVec files. Each <C>accounts/&lt;slot&gt;.&lt;id&gt;</C> entry is decoded against Agave&apos;s exact 136-byte fixed <C>STORE_META_OVERHEAD</C> header and 8-byte alignment rules, terminating cleanly at trailing zero-filled AppendVec capacity.
        </P>
        <P>
          Parsed accounts flush into RocksDB in <C>8,192</C>-account batches via <C>StateDb::bulk_put_snapshot_batch</C> with <C>disable_wal = true</C> and strict slot monotonicity (<C>stored_slot &gt; item.acct.slot</C> writes are skipped so out-of-order AppendVecs never clobber newer slots). Because live mainnet blocks continue arriving while the snapshot streams, <C>tap.rs</C> logs every writable pubkey from slots observed during bootstrap into <C>dirty_slots</C>. At archive EOF, <C>reconcile_dirty_since(snap_slot)</C> marks any snapshot account touched in a slot strictly greater than <C>snap_slot</C> as <C>stale = true</C>, flushes bulk SSTs, syncs <C>snapshot_ready = 1</C>, and switches cleanly into live mode.
        </P>
        <Code code={APPENDVEC_BTAP_CODE} file="state/src/appendvec.rs & state/src/tap.rs" lang="rust" />
        <P>
          In steady-state operation, <C>run_tap_loop</C> (<C>state/src/tap.rs</C>) holds a persistent binary <C>BTAP</C> v1 stream open to <C>blood-node</C>&apos;s <C>/tap</C> endpoint with zero external RPC polling. Every verified block frame is decoded in parallel across CPU cores via <C>rayon</C> (resolving v0 Address Lookup Tables locally out of <C>StateDb</C>), persisted atomically into <C>blocks</C>, <C>txs</C>, and <C>addr_sigs</C>, and passed through <C>try_compute_fast_path_with_overlay</C> (<C>state/src/solana.rs</C>) to apply exact native SOL and SPL/Token-2022 state deltas in block order. Exotic smart-contract writable keys are marked stale and pushed onto a bounded <C>4,096</C>-key <C>StaleHydrationQueue</C> that drains fresh post-execution bytes from local <C>blood-svm</C> (<C>POST /market/rpc/accounts</C>, 100 keys per batch) while fanning out live <C>slot</C>, <C>block</C>, <C>signature</C>, <C>account</C>, <C>logs</C>, and <C>program</C> notifications over <C>/ws</C>.
        </P>
      </Part>

      <Part id="hydration">
        <P>
          Hot RAM in <C>blood-svm</C> holds the active trading working set, while Level 3 NVMe holds the full billion-account universe. Whenever <C>POST /market/rpc/simulate</C> or <C>POST /market/rpc/simulate-bundle</C> returns <C>sure: false</C> with <C>missing</C> or <C>stale</C> pubkeys (up to <C>100</C> keys), the Blood RPC dispatcher (<C>web/src/lib/blood-rpc.ts</C>) runs an automatic one-shot cold-account hydration cycle before retrying local simulation.
        </P>
        <P>
          The dispatcher first batch-queries Level 3 NVMe (<C>POST /state/accounts</C>) and collects every fresh (<C>known &amp;&amp; sure &amp;&amp; !stale</C>) account at <C>0 RPC</C>, falling back to upstream <C>getMultipleAccounts</C> solely for keys absent or stale on NVMe as well. Resolved records are packed via <C>encodeSeedBatch</C> into a compact binary payload: an 8-byte little-endian <C>slot</C>, a 2-byte little-endian <C>count</C>, and up to <C>100</C> records (<C>key[32]</C>, <C>present[1]</C>, and when present, <C>owner[32]</C>, <C>lamports[8]</C>, <C>executable[1]</C>, <C>data_len[4]</C>, and raw account bytes).
        </P>
        <Code code={SEED_HYDRATION_CODE} file="svm/state_rpc.blood" lang="blood" />
        <P>
          <C>POST /market/rpc/seed</C> validates the entire binary buffer in <C>rpc_seed_validate</C> before mutating <C>Store</C>, skips any key already held at a strictly newer non-stale slot, and returns the accepted <C>seeded_keys</C>. Immediately afterward in <C>svm/line.blood</C>, if <C>seed_slot &lt; l.market.slot</C>, <C>Live.replay_recent(seed_slot, keys)</C> replays buffered verified blocks from the bounded replay ring (<C>16</C> slots / <C>12 MB</C> standard; <C>128</C> slots / <C>128 MB</C> on <C>SVM_BARE_METAL=1</C>) over those newly seeded keys so cold accounts advance deterministically to the live slot head before the simulation retries. Any upstream-fetched account also writes through asynchronously to <C>POST /state/seed</C> so every subsequent reader hits Level 3 NVMe at <C>0 RPC</C>.
        </P>
        <P>
          Sustained mainnet traffic (<C>1,500–3,000 TPS</C>) writes heavily into <C>accounts</C>, <C>txs</C>, and <C>addr_sigs</C> while low-volume column families such as <C>dirty_slots</C> and <C>meta</C> rarely fill a memtable on their own. Without a hard WAL ceiling, RocksDB would pin old write-ahead logs across multi-week uptimes and exhaust NVMe space. Setting <C>set_max_total_wal_size(2 GiB)</C> alongside tiered write buffers (<C>256 MiB</C> primary, <C>64 MiB</C> secondary, <C>16 MiB</C> small, up to 4 buffers each) and <C>8</C> background compaction jobs forces quiet column families to flush cleanly whenever aggregate WAL usage reaches <C>2 GiB</C>, keeping disk footprint predictable under continuous mainnet load.
        </P>
        <Callout look="rule" title="Monotonic freshness across every tier">
          No snapshot AppendVec batch, write-through <C>/market/rpc/seed</C> or <C>/state/seed</C> write, or background SVM hydration pass may overwrite a strictly newer non-stale slot. Whenever a cold account enters <C>blood-svm</C> behind the chain tip, buffered slots replay forward over that key before local simulation executes.
        </Callout>
        <P>
          Continue to <A href="/docs/rpc-api">Blood RPC API</A> for the full JSON-RPC 2.0 and WebSocket surface backed by these three tiers, <A href="/docs/jito-mev">Jito &amp; MEV Execution</A> for bundle simulation and submission, or <A href="/docs/sbpf">Blood to sBPF</A> for how Blood compiles on-chain Solana programs into sBPF v3 bytecode.
        </P>
      </Part>
    </Chapter>
  );
}
