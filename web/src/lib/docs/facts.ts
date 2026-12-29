// The node's own constants under their own names, so that these pages never say a number the source does not.
// `node web/src/lib/docs/check.mjs` compares them with node/*.blood; run it after a change to the node.

// wire, contact, packet, hello
export const PACKET_MAX = 1232;
export const CLIENT_ID = 0xb10d;
export const ENTRYPOINT_PORT = 8001;
export const SOCKET_DOOR = 8;
export const SOCKET_DOOR_FORWARD = 7;

// filter
export const PARTS = 64;
export const WORDS = 116;
export const BITS = 7424;

// roster
export const ROSTER_MAX = 8192;
export const QUIET_MS = 600_000;

// main and client
export const TICK_NS = 50_000_000;
export const BURST = 512;
export const HELD_NS = 500_000;
export const WARM_NS = 1_200_000_000_000;
export const PING_GAP_NS = 60_000_000_000;
export const FILL_NS = 30_000_000_000;
export const PULL_EVERY = 4;
export const HISTORY = 60;

// helpers
export const HELPERS = 400;
export const HELPERS_WARM = 200;
export const HELPERS_NEAR = 600;
export const HELPERS_NEW = 4;
export const KNOCKS = 3;
export const SHIFT_NS = 600_000_000_000;
export const AWAY_NS = 120_000_000_000;
export const SILENT_NS = 20_000_000_000;

// ledger
export const SLOT_US = 218_000;
export const TURN = 4;
export const LANE_MAX = 32;
export const PATIENCE_NS = 3_000_000_000;
export const AHEAD = 3;
export const AGREE = 3;
export const PLAN_NS = 10_000_000;
export const WINDOW = 1024;
export const QUESTIONS = 32;
export const CHECKS = 32;
export const PAST_MAX = 32;
export const SCHEDULE_MAX = 256;

// shred
export const SHRED_SIZE = 1203;
export const SET_SIZE = 32;
export const SHREDS_MAX = 32768;
export const DATA_AT = 88;
export const STEPS = 6;
export const STEP = 20;

// quic and courier
export const DATAGRAM = 1200;
export const FLYING_MAX = 64;
export const FLIGHTS_MAX = 128;
export const AT_ONCE = 32;
export const TALK_MAX = 16384;
export const OPENING_NS = 2_000_000_000;
export const PROBES_MAX = 5;
export const FORGET_MS = 15_000;
export const LOST_MAX = 300;
export const LEADS_NS = 2_000_000_000;
export const AWAKE_NS = 60_000_000_000;
export const ERRANDS_MAX = 2048;
export const RECENT_LEADERS_MAX = 4;
export const UPCOMING_MAX = 6;
export const FANOUT_MAX = 3;
export const LANDED_MAX = 4096;
export const VISITS_MAX = 64;
export const HANDED_MAX = 10_000;
export const SHUT_NS = 600_000_000_000;
export const SHUT_MAX = 2048;
export const HASH_BLOCKS = 150;

// web
export const HEADER_MAX = 16_384;
export const RPC_POST_MAX = 262_144;
export const SCHEDULE_POST_MAX = 65_536;
export const RPC_SEED_MAX = 4_194_304;
export const REQUEST_MAX = HEADER_MAX + RPC_SEED_MAX + 16;
export const CALLERS_MAX = 2048;
export const CALLER_NS = 30_000_000_000;

/** Ticks in a second. */
export const TICKS = 1_000_000_000 / TICK_NS;
export const seconds = (ns: number) => ns / 1_000_000_000;
export const ms = (ns: number) => ns / 1_000_000;
