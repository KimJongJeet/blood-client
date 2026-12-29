import {
  AGREE,
  AT_ONCE,
  AWAKE_NS,
  DATAGRAM,
  ERRANDS_MAX,
  FANOUT_MAX,
  FLIGHTS_MAX,
  FLYING_MAX,
  FORGET_MS,
  HANDED_MAX,
  HASH_BLOCKS,
  LANDED_MAX,
  LEADS_NS,
  LOST_MAX,
  ms,
  OPENING_NS,
  PACKET_MAX,
  PROBES_MAX,
  RECENT_LEADERS_MAX,
  SCHEDULE_MAX,
  SCHEDULE_POST_MAX,
  seconds,
  SHUT_MAX,
  SHUT_NS,
  SOCKET_DOOR,
  SOCKET_DOOR_FORWARD,
  TALK_MAX,
  TURN,
  UPCOMING_MAX,
  VISITS_MAX,
} from "@/lib/docs/facts";
import { count } from "@/lib/format";
import { Chapter, partsOf } from "../Chapter";
import { Code } from "../Code";
import { Table } from "../Table";
import { A, C, Callout, Figures, P } from "../Text";

const Part = partsOf("quic");

const HANDSHAKE_START = `pub fn Handshake.start(host: [u8; 32], trust: Trust, random: [u8; 32], half: [u8; 32], parameters: [u8]) -> (Handshake, Vec<u8>) {
    let more = std.bytes.Bytes.with_capacity(256)
    push_extension(mut more, VERSIONS, [2, 0x03, 0x04])
    push_extension(mut more, SUPPORTED_GROUPS, [0, 2, 0x00, 0x1d])
    push_extension(mut more, SIGNATURE_KINDS, [0, 2, 0x08, 0x07])
    let share = std.bytes.Bytes.with_capacity(38)
    share.push_bytes([0, 36, 0x00, 0x1d, 0, 32])
    share.push_bytes(std.crypto.x25519_public(half))
    push_extension(mut more, KEY_SHARE, share)
    let trade = std.bytes.Bytes.with_capacity(13)
    trade.push_u16_be(SOLANA_TPU.len().to_u16())
    trade.push_bytes(SOLANA_TPU)
    push_extension(mut more, PROTOCOLS, trade)
    push_extension(mut more, QUIC_PARAMETERS, parameters)

    let body = std.bytes.Bytes.with_capacity(320)
    body.push_u16_be(TLS_1_2)
    body.push_bytes(random)
    // No session of before, one suite, no compression.
    body.push_bytes([0, 0, 2, 0x13, 0x01, 1, 0])
    body.push_u16_be(more.len().to_u16())
    body.push_bytes(more)
    let hello = std.bytes.Bytes.with_capacity(320)
    push_message(mut hello, HELLO, body)
    let said = std.crypto.Sha256.new()
    said.update(hello)
    (Handshake { client: [0; 32], server: [0; 32], parameters: [], shown: .None, host, trust, half, due: .Hello, said, root: [0; 32], asked: false }, hello.into_vec())
}`;

const STREAM_PACK = `while !l.parcels[place].left.list.is_empty() {
    if frames.len() + 32 > room { return }
    let (from, end) = l.parcels[place].left.list[0]
    let to = std.num.min(end, from + room - frames.len() - 16)
    // It says where the piece belongs and how long it is, and the last one that it is the last.
    frames.push_byte(if to == size { 0x0f } else { 0x0e })
    push_vint(mut frames, place * 4 + 2)
    push_vint(mut frames, from)
    push_vint(mut frames, to - from)
    frames.push_bytes(l.parcels[place].body[from..to])
    l.parcels[place].left.cut(from, to)
    l.parcels[place].sent = std.num.max(l.parcels[place].sent, to)
    parts.push(.Parcel { place, from, to })
}`;

export function QuicWritePath() {
  return (
    <Chapter slug="quic">
      <Part id="architecture">
        <P>
          Most Solana apps treat transaction submission as an HTTP POST to a managed RPC vendor, where requests queue behind shared rate limits before being
          proxied onward to validators. Blood Client removes that middleman completely. Every signed wire transaction moves along a deterministic five-stage
          pipeline straight into validator TPU QUIC sockets:
        </P>
        <P>
          <C>Wallet Sign</C> → <C>POST /api/send</C> → <C>0-RPC Dry-Run</C> → <C>blood-node /send</C> → <C>Direct QUIC TPU Streams</C>.
        </P>
        <P>
          At <C>/api/send</C>, the web edge validates packet size ({count(PACKET_MAX)} bytes maximum) and program allowlists, optionally runs a strictly 0-RPC
          local simulation inside Blood&apos;s <C>svm/</C> sBPF runtime (hydrating cold accounts directly from the Amsterdam Level 3 RocksDB NVMe store within
          a 2,500 ms budget), and forwards the raw signed bytes to <C>blood-node</C> over <C>POST /send</C> authenticated with constant-time{" "}
          <C>x-send-key</C> verification. Inside the single-threaded node, <C>courier.blood</C> verifies every Ed25519 signature on the wire transaction and
          pushes it onto open RFC 9000 QUIC streams straight to the active leader&apos;s <C>tpu_quic</C> port.
        </P>
        <Table
          label="Comparison of Solana transaction submission paths"
          head={["Path", "Transport", "External RPC", "MEV & mempool posture", "Best for"]}
          named={[1, 2]}
          widths="156px minmax(0,1fr) 110px minmax(0,1.1fr) minmax(0,1fr)"
          rows={[
            [
              "Direct QUIC",
              <>
                Single-hop Prophet QUIC v1 over UDP directly to validator <C>tpu_quic</C> (tag {SOCKET_DOOR}) with{" "}
                <C>tpu_forwards_quic</C> (tag {SOCKET_DOOR_FORWARD}) fallback
              </>,
              "0 calls",
              "Pre-warmed T..T+3 leader sockets with forward fan-out; no third-party RPC queue or vendor throttle.",
              "Standard swaps, transfers, and 0%-fee Blood RPC sends.",
            ],
            [
              "Jito MEV Shield",
              <>Amsterdam native relay over keep-alive HTTPS to Jito Block Engine (<C>bundleOnly=true</C>)</>,
              "0 calls",
              "Private bundle-only auction; strictly never falls back to public QUIC or legacy RPC.",
              "Sandwich-sensitive DEX execution and atomic bundles.",
            ],
            [
              "Legacy Public RPC",
              <>HTTPS JSON-RPC <C>sendTransaction</C> to upstream RPC cluster</>,
              "1+ calls",
              "Forwarded through shared public RPC nodes and upstream TPU proxies.",
              "Emergency fallback only when local direct-QUIC intake is unavailable.",
            ],
          ]}
        />
      </Part>

      <Part id="handshake">
        <P>
          Solana validators accept transactions over QUIC version 1 (RFC 9000) secured by TLS 1.3 (RFC 8446 / RFC 9001). Blood Client implements the entire
          protocol stack from scratch across <C>node/handshake.blood</C>, <C>node/certificate.blood</C>, <C>node/protect.blood</C>, and{" "}
          <C>node/aes.blood</C>—zero OpenSSL, zero BoringSSL, zero rustls.
        </P>
        <P>
          The TLS 1.3 state machine offers and enforces the single cryptographic suite every Solana validator speaks: <C>TLS_AES_128_GCM_SHA256</C> (
          <C>0x1301</C>), <C>X25519</C> (<C>0x001d</C>) ephemeral ECDHE key exchange, <C>Ed25519</C> (<C>0x0807</C>) certificate signatures, and ALPN{" "}
          <C>solana-tpu</C> (<C>\x0asolana-tpu</C>). If a peer negotiates any other cipher suite, curve, or application protocol, the handshake aborts
          immediately with TLS alert <C>0x12a</C> (bad certificate) and closes the connection.
        </P>
        <Code code={HANDSHAKE_START} file="node/handshake.blood" lang="blood" />
        <P>
          Solana&apos;s <C>tpu-quic</C> layer does not use WebPKI certificate authorities. Instead, both peers present minimal self-signed DER X.509 v3
          certificates wrapping a raw 32-byte Ed25519 public key under OID <C>1.3.101.112</C>. When a leader requests client authentication,{" "}
          <C>own_certificate</C> in <C>node/certificate.blood</C> constructs a valid DER certificate on the fly—valid from 1970 to 4096 with SAN{" "}
          <C>localhost</C>—and signs the TLS 1.3 <C>CertificateVerify</C> transcript with the node&apos;s Ed25519 identity key.
        </P>
        <P>
          On the server side, <C>handshake.blood</C> supports two trust modes. Strict <C>Trust.Itself</C> pins the certificate&apos;s Ed25519 key to the
          validator&apos;s gossip identity and quarantines mismatches in <C>shut</C> for {seconds(SHUT_NS)} seconds. In production, <C>main.blood</C> selects{" "}
          <C>Trust.Door</C>—the same posture as Solana&apos;s own TPU client—because most mainnet leaders terminate QUIC at a block-builder or proxy door with
          its own Ed25519 key, while the socket address itself is authenticated by the validator&apos;s signed gossip <C>ContactInfo</C>.
        </P>
        <P>
          Key derivation follows RFC 9001 HKDF-SHA-256 labels (<C>client in</C> / <C>server in</C> from the RFC 9001 initial salt, then <C>c hs traffic</C> /{" "}
          <C>s hs traffic</C>, and finally <C>c ap traffic</C> / <C>s ap traffic</C>). Packet payloads are sealed with AES-128-GCM (16-byte authentication tag),
          while RFC 9001 Section 5.4 header protection (<C>quic hp</C>) runs on a bespoke constant-time bitsliced AES-128 block cipher in{" "}
          <C>node/aes.blood</C>—operating across eight <C>u16</C> bit-planes in GF(2⁸) with zero secret-indexed S-box table lookups.
        </P>
      </Part>

      <Part id="schedule">
        <P>
          Under <strong>Prophet QUIC</strong>, Blood Client derives the exact epoch leader schedule locally with zero external RPC calls. Rather than guessing
          epoch-boundary stakes from live mutable accounts, <C>blood-state</C> (<C>state/src/snapshot.rs</C> + <C>state/src/manifest.rs</C>) streams a P2P
          gossip peer&apos;s <C>incremental-snapshot</C> archive in memory (~25–35 MB compressed stream, zero temp disk, zero external RPC), reads the{" "}
          <C>BankFields</C> manifest at <C>snapshots/&lt;slot&gt;/&lt;slot&gt;</C>, and extracts frozen <C>VersionedEpochStakes</C> directly. Before accepting
          the stake table, <C>manifest.rs</C> verifies dual 0-lamport checksums (<C>sum(vote_stakes) == total_stake == sum(node_stakes)</C>) so a partial or
          corrupted stream is rejected outright.
        </P>
        <P>
          Inside <C>state/src/schedule.rs</C>, those verified frozen stakes feed Solana&apos;s deterministic SIMD-0180 vote-keyed <C>ChaCha20</C> +{" "}
          <C>WeightedIndex</C> generator to produce all <C>108,000</C> four-slot turns for the epoch (<C>chacha20-manifest</C>). Every lookahead window is
          synced over loopback to <C>blood-node</C> via <C>POST /internal/schedule</C> using the compact binary <C>BSCH</C> v1 frame format (bounded at{" "}
          {count(SCHEDULE_POST_MAX)} bytes and up to {count(SCHEDULE_MAX)} upcoming {TURN}-slot turns per frame).
        </P>
        <P>
          Each schedule starts in live self-audit mode against cryptographically verified blocks from <C>/live</C> until observed on-chain leader signatures
          match the computed epoch turns, then flips <C>strict: true</C>. In strict mode, <C>node/ledger.blood</C> resolves the active leader in{" "}
          <C>0.00 ms</C> via an O(1) schedule lookup and drops shreds signed by any non-scheduled key immediately at the gate (<C>strict_rejects</C>)—eliminating
          the legacy <C>AGREE</C> ({AGREE}) helper claim wait and <C>hunt_some()</C> Ed25519 brute-force search across the gossip roster. If a frame is absent
          or stale during cold boot, <C>ledger.blood</C> degrades gracefully back to live gossip signature discovery so block ingestion never stalls.
        </P>
        <P>
          Each scheduled validator&apos;s primary TPU QUIC endpoint is extracted from its signed gossip <C>ContactInfo</C> record under socket tag{" "}
          <C>SOCKET_DOOR</C> ({SOCKET_DOOR}) in <C>node/contact.blood</C>, with automatic fallback to <C>SOCKET_TPU_FORWARDS_QUIC</C> (
          <C>SOCKET_DOOR_FORWARD</C>, tag {SOCKET_DOOR_FORWARD}) when direct TPU is absent or unreachable. Every target passes <C>is_public()</C> validation so
          private, loopback, or privileged ports below 1024 are never dialed. Whenever the courier is awake ({seconds(AWAKE_NS)} seconds after any authenticated{" "}
          <C>GET /blockhash</C> or <C>POST /send</C>), <C>node/courier.blood</C> proactively pre-warms {UPCOMING_MAX}/{UPCOMING_MAX} 1-RTT QUIC lines to the
          next {UPCOMING_MAX} scheduled turns (<C>T</C>, <C>T+1</C>, <C>T+2</C>, <C>T+3</C>) before their slots open.
        </P>
        <P>
          On <C>Courier.take</C>, the node verifies every Ed25519 signature on the wire transaction locally in <C>read_errand</C> and dispatches immediately
          onto the current turn leader&apos;s already-open QUIC stream (<C>send_warm_leader</C>). Across {ms(LEADS_NS)} ms turn boundaries and missed slots,{" "}
          <C>fan_out_errand</C> fans waiting transactions forward onto pre-warmed upcoming leaders (<C>T+1</C>, <C>T+2</C>) alongside up to {FANOUT_MAX}{" "}
          additional warm lines from the {RECENT_LEADERS_MAX}-leader ring, rebroadcasting across turn rolls until confirmation or blockhash expiry (
          {HASH_BLOCKS} blocks).
        </P>
        <P>
          Every verified block leaving <C>ledger.blood</C> feeds straight into <C>Courier.read</C>, which matches 64-byte transaction signatures against waiting
          errands, records exact landing slot and millisecond latency (<C>Fate.Read</C>), caches up to {count(LANDED_MAX)} landed signatures for instant{" "}
          <C>signatureSubscribe</C> WebSocket delivery, and serves per-signature status at <C>GET /sent/&lt;signature&gt;</C>. If a block is later orphaned on
          a fork, <C>Courier.forget</C> cleanly re-queues any affected errand.
        </P>
      </Part>

      <Part id="packet">
        <P>
          Each peer connection in <C>node/quic.blood</C> is a pure state machine (<C>Line</C>) spanning three encryption spaces: <C>AT_FIRST</C> (Initial long
          headers <C>0xc1</C>, padded to {count(DATAGRAM)} bytes and supporting RFC 9001 Retry token validation), <C>AT_HANDSHAKE</C> (<C>0xe1</C>), and{" "}
          <C>AT_LAST</C> (minimal <C>0x41</C> 1-RTT short headers with 2-byte encoded packet numbers). Every outgoing datagram is bounded at {count(DATAGRAM)}{" "}
          bytes and coalesces handshake packets with early 1-RTT frames where space allows.
        </P>
        <P>
          Solana&apos;s TPU QUIC contract carries exactly one serialized transaction per client-initiated unidirectional stream (stream IDs{" "}
          <C>place * 4 + 2</C>: <C>2</C>, <C>6</C>, <C>10</C>, …). In <C>fill_parcels</C>, each queued <C>Parcel</C> is sliced into <C>STREAM</C> frames (
          <C>0x0e</C> with length + offset, or <C>0x0f</C> with the <C>FIN</C> bit set on the final chunk) while respecting peer <C>MAX_DATA</C> (<C>0x10</C>)
          and <C>MAX_STREAMS</C> (<C>0x13</C>) credits. Because <C>own_terms</C> advertises zero server-initiated stream credit, a hostile peer can never open
          inbound streams against the node.
        </P>
        <Code code={STREAM_PACK} file="node/quic.blood" lang="blood" />
        <P>
          Delivery tracking runs on sorted non-overlapping byte intervals (<C>node/spans.blood</C>) and bounded flight records. Acknowledgements update a
          smoothed RTT estimator (<C>(3 · rtt + sample) / 4</C>), declare loss after three out-of-order packets or <C>1.125 · rtt</C>, re-queue only unacked
          byte spans, answer <C>PATH_CHALLENGE</C> (<C>0x1a</C>) with <C>PATH_RESPONSE</C> (<C>0x1b</C>), honour <C>STOP_SENDING</C> (<C>0x05</C>) with{" "}
          <C>RESET_STREAM</C> (<C>0x04</C>), and transmit explicit <C>CONNECTION_CLOSE</C> (<C>0x1c</C> / <C>0x1d</C>) farewell packets on rotation or timeout.
        </P>
        <Table
          label="Bounded QUIC and courier resource limits in node/quic.blood and node/courier.blood"
          head={["Limit", "Value", "Enforcement"]}
          named={[1]}
          widths="230px 124px minmax(0,1fr)"
          rows={[
            ["QUIC datagram size", `${count(DATAGRAM)} bytes`, "All Initial packets are padded to this floor; no outgoing datagram exceeds it."],
            ["Concurrent leader lines", `${VISITS_MAX} / node`, `When full, the least-recently-used turn line is gracefully closed. Each line rotates after ${HANDED_MAX} parcels.`],
            ["Tracked write errands", count(ERRANDS_MAX), "Completed errands are evicted first; two-leader stale errands next; otherwise returns 503."],
            ["In-flight datagrams", `${FLYING_MAX} / space`, `At most ${AT_ONCE} datagrams emitted per burst and ${FLIGHTS_MAX} flight records retained.`],
            ["Handshake buffer cap", `${count(TALK_MAX)} bytes`, "Peers exceeding the TLS CRYPTO reassembly cap are closed with PROTOCOL_VIOLATION."],
            ["Loss & probe ceilings", `${LOST_MAX} lost / ${PROBES_MAX} probes`, `Connections timing out past ${seconds(OPENING_NS)} s opening or ${FORGET_MS / 1000} s idle are terminated.`],
            ["Bad-key quarantine", `${count(SHUT_MAX)} keys`, `Under strict key pinning, mismatched peers are quarantined for ${seconds(SHUT_NS)} seconds.`],
          ]}
        />
      </Part>

      <Part id="telemetry">
        <Figures
          items={[
            ["0.00 ms", "Prophet leader lookup"],
            [`${UPCOMING_MAX}/${UPCOMING_MAX} warm`, "T..T+3 pre-warmed QUIC lines"],
            ["108,000", "SIMD-0180 turns / epoch"],
            ["0", "external RPC calls"],
          ]}
        />
        <P>
          Each standalone Blood Node process maintains up to {VISITS_MAX} concurrent warm validator QUIC lines while Prophet QUIC keeps{" "}
          {UPCOMING_MAX}/{UPCOMING_MAX} scheduled leader turns (<C>T..T+3</C>) pre-warmed ahead of block production. Live telemetry streams out of{" "}
          <C>blood-node</C> via the <C>prophet</C> block in <C>/live</C> (<C>epoch</C>, <C>turns</C>, <C>strict</C>, <C>hits</C>, <C>misses</C>,{" "}
          <C>strict_rejects</C>, <C>fallback_hunts</C>, <C>prewarmed</C>, <C>prewarm_hits</C>, <C>forward_fanouts</C>, <C>upcoming_warm</C>) and{" "}
          <C>GET /schedule</C>. Simultaneously, <C>blood-state</C> publishes its active schedule source (<C>chacha20-manifest</C> from P2P frozen{" "}
          <C>VersionedEpochStakes</C>), dual-checksummed stake totals, validator counts, and live <C>/live</C> self-audit accuracy (<C>accuracy_bps</C>) at{" "}
          <C>GET /state/schedule</C>. The web tier merges both feeds at <C>GET /api/schedule</C> with <C>X-Blood-Rpc-Calls: 0</C>.
        </P>
        <Callout look="rule" title="Write-path invariants that never bend">
          The node never transmits an invalid transaction: <C>read_errand</C> checks wire framing and every Ed25519 signature before queuing. It never dials a
          private IP or port below 1024, never allocates unbounded TLS or retransmit state, rejects any manifest failing dual 0-lamport stake checksums (
          <C>sum(vote_stakes) == total_stake == sum(node_stakes)</C>), flips Prophet <C>strict: true</C> only after live <C>/live</C> block self-audit confirms
          the SIMD-0180 epoch schedule, and never falls back to public QUIC or public RPC when <C>jito: true</C> MEV Shield protection is requested.
        </Callout>
        <P>
          Explore the full Blood RPC 2.0 surface on <A href="/rpc">RPC</A>, read how private bundle-only execution routes through Amsterdam in{" "}
          <A href="/docs/jito-mev">Jito MEV Shield</A>, or inspect every network and memory bound in <A href="/docs/limits">Limits</A>.
        </P>
      </Part>
    </Chapter>
  );
}
