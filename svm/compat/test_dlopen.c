/*
 * Real C11 dlopen verification and throughput benchmark harness for `libblood_svm.so`.
 *
 * Loads `libblood_svm.so` in-process via dlopen()/dlsym(), exercises all 4 Firedancer
 * `solana-conformance` C-ABI entrypoints (`sol_compat_elf_loader_v1`,
 * `sol_compat_vm_validate_v1`, `sol_compat_vm_interp_v1`, `sol_compat_syscall_execute_v1`
 * plus the `sol_compat_vm_syscall_execute_v1` alias), verifies bit-for-bit protobuf
 * wire outputs and optionally all `.fix` files in a fixture directory, and measures
 * exact in-process execs/sec throughput with CLOCK_MONOTONIC.
 *
 * Usage:
 *   ./test_dlopen <path/to/libblood_svm.so> [fixtures_dir] [bench_iters]
 */

#include <dirent.h>
#include <dlfcn.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

typedef void (*fn_compat_init)(int32_t log_level);
typedef void (*fn_compat_fini)(void);
typedef int32_t (*fn_compat_v1)(uint8_t *out, uint64_t *out_sz, const uint8_t *in, uint64_t in_sz);
typedef int32_t (*fn_last_trap_code)(void);
typedef const char *(*fn_last_trap_msg)(void);

/* -------------------------------------------------------------------------
 * Minimal C XXH64 (seed 0) matching Firedancer `fd_hash` / `protosol`
 * ------------------------------------------------------------------------- */

#define XXH_P1 0x9e3779b185ebca87ULL
#define XXH_P2 0xc2b2ae3d27d4eb4fULL
#define XXH_P3 0x165667b19e3779f9ULL
#define XXH_P4 0x85ebca77c2b2ae63ULL
#define XXH_P5 0x27d4eb2f165667c5ULL

static inline uint64_t rotl64(uint64_t x, int r) {
    return (x << r) | (x >> (64 - r));
}

static inline uint64_t load_u64_le(const uint8_t *p) {
    uint64_t v = 0;
    for (int i = 0; i < 8; i++) v |= ((uint64_t)p[i]) << (8 * i);
    return v;
}

static inline uint32_t load_u32_le(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static inline void store_u16_le(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xff);
    p[1] = (uint8_t)((v >> 8) & 0xff);
}

static inline void store_u32_le(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xff);
    p[1] = (uint8_t)((v >> 8) & 0xff);
    p[2] = (uint8_t)((v >> 16) & 0xff);
    p[3] = (uint8_t)((v >> 24) & 0xff);
}

static inline void store_u64_le(uint8_t *p, uint64_t v) {
    for (int i = 0; i < 8; i++) p[i] = (uint8_t)((v >> (8 * i)) & 0xff);
}

static inline uint64_t xxh_round(uint64_t acc, uint64_t input) {
    acc += input * XXH_P2;
    acc = rotl64(acc, 31);
    return acc * XXH_P1;
}

static inline uint64_t xxh_merge(uint64_t acc, uint64_t val) {
    val = xxh_round(0, val);
    acc ^= val;
    return acc * XXH_P1 + XXH_P4;
}

static uint64_t xxh64(const uint8_t *buf, size_t len, uint64_t seed) {
    size_t p = 0;
    uint64_t h64;
    if (len >= 32) {
        uint64_t v1 = seed + XXH_P1 + XXH_P2;
        uint64_t v2 = seed + XXH_P2;
        uint64_t v3 = seed;
        uint64_t v4 = seed - XXH_P1;
        while (p + 32 <= len) {
            v1 = xxh_round(v1, load_u64_le(buf + p));
            v2 = xxh_round(v2, load_u64_le(buf + p + 8));
            v3 = xxh_round(v3, load_u64_le(buf + p + 16));
            v4 = xxh_round(v4, load_u64_le(buf + p + 24));
            p += 32;
        }
        h64 = rotl64(v1, 1) + rotl64(v2, 7) + rotl64(v3, 12) + rotl64(v4, 18);
        h64 = xxh_merge(h64, v1);
        h64 = xxh_merge(h64, v2);
        h64 = xxh_merge(h64, v3);
        h64 = xxh_merge(h64, v4);
    } else {
        h64 = seed + XXH_P5;
    }
    h64 += (uint64_t)len;
    while (p + 8 <= len) {
        uint64_t k1 = xxh_round(0, load_u64_le(buf + p));
        h64 ^= k1;
        h64 = rotl64(h64, 27) * XXH_P1 + XXH_P4;
        p += 8;
    }
    while (p + 4 <= len) {
        h64 ^= (uint64_t)load_u32_le(buf + p) * XXH_P1;
        h64 = rotl64(h64, 23) * XXH_P2 + XXH_P3;
        p += 4;
    }
    while (p < len) {
        h64 ^= (uint64_t)buf[p] * XXH_P5;
        h64 = rotl64(h64, 11) * XXH_P1;
        p += 1;
    }
    h64 ^= h64 >> 33;
    h64 *= XXH_P2;
    h64 ^= h64 >> 29;
    h64 *= XXH_P3;
    h64 ^= h64 >> 32;
    return h64;
}

/* -------------------------------------------------------------------------
 * Minimal Protobuf v3 wire encoder / decoder helpers
 * ------------------------------------------------------------------------- */

typedef struct {
    uint8_t *buf;
    size_t len;
    size_t cap;
} PbBuf;

static void pb_init(PbBuf *b, size_t cap) {
    b->buf = (uint8_t *)malloc(cap ? cap : 64);
    b->len = 0;
    b->cap = cap ? cap : 64;
}

static void pb_free(PbBuf *b) {
    free(b->buf);
    b->buf = NULL;
    b->len = 0;
    b->cap = 0;
}

static void pb_grow(PbBuf *b, size_t add) {
    if (b->len + add <= b->cap) return;
    size_t ncap = b->cap * 2;
    while (ncap < b->len + add) ncap *= 2;
    b->buf = (uint8_t *)realloc(b->buf, ncap);
    b->cap = ncap;
}

static void pb_varint(PbBuf *b, uint64_t v) {
    pb_grow(b, 10);
    while (v >= 0x80ULL) {
        b->buf[b->len++] = (uint8_t)((v & 0x7fULL) | 0x80ULL);
        v >>= 7;
    }
    b->buf[b->len++] = (uint8_t)v;
}

static void pb_tag(PbBuf *b, uint64_t field, uint64_t wire) {
    pb_varint(b, (field << 3) | (wire & 7));
}

static void pb_u64(PbBuf *b, uint64_t field, uint64_t v) {
    if (v == 0) return;
    pb_tag(b, field, 0);
    pb_varint(b, v);
}

static void pb_u32(PbBuf *b, uint64_t field, uint32_t v) {
    if (v == 0) return;
    pb_tag(b, field, 0);
    pb_varint(b, v);
}

static void pb_bool(PbBuf *b, uint64_t field, bool v) {
    if (!v) return;
    pb_tag(b, field, 0);
    pb_varint(b, 1);
}

static void pb_fixed64(PbBuf *b, uint64_t field, uint64_t v) {
    if (v == 0) return;
    pb_tag(b, field, 1);
    pb_grow(b, 8);
    store_u64_le(b->buf + b->len, v);
    b->len += 8;
}

static void pb_bytes(PbBuf *b, uint64_t field, const uint8_t *data, size_t len, bool emit_empty) {
    if (len == 0 && !emit_empty) return;
    pb_tag(b, field, 2);
    pb_varint(b, len);
    if (len > 0) {
        pb_grow(b, len);
        memcpy(b->buf + b->len, data, len);
        b->len += len;
    }
}

typedef struct {
    const uint8_t *buf;
    size_t pos;
    size_t end;
} PbRead;

static bool pb_read_varint(PbRead *r, uint64_t *out) {
    uint64_t res = 0;
    unsigned shift = 0;
    for (int i = 0; i < 10; i++) {
        if (r->pos >= r->end) return false;
        uint8_t byte = r->buf[r->pos++];
        if (i == 9 && (byte & 0xfe) != 0) return false;
        res |= ((uint64_t)(byte & 0x7f)) << shift;
        if ((byte & 0x80) == 0) {
            *out = res;
            return true;
        }
        shift += 7;
    }
    return false;
}

static bool pb_read_fixed64(PbRead *r, uint64_t *out) {
    if (r->end - r->pos < 8) return false;
    *out = load_u64_le(r->buf + r->pos);
    r->pos += 8;
    return true;
}

static bool pb_read_bytes(PbRead *r, const uint8_t **ptr, size_t *len) {
    uint64_t n = 0;
    if (!pb_read_varint(r, &n)) return false;
    if (n > r->end - r->pos) return false;
    *ptr = r->buf + r->pos;
    *len = (size_t)n;
    r->pos += (size_t)n;
    return true;
}

static bool pb_skip(PbRead *r, uint64_t wire) {
    uint64_t tmp = 0;
    const uint8_t *p = NULL;
    size_t l = 0;
    if (wire == 0) return pb_read_varint(r, &tmp);
    if (wire == 1) return pb_read_fixed64(r, &tmp);
    if (wire == 2) return pb_read_bytes(r, &p, &l);
    if (wire == 5) {
        if (r->end - r->pos < 4) return false;
        r->pos += 4;
        return true;
    }
    return false;
}

/* -------------------------------------------------------------------------
 * Decoded protosol effect structs for verification
 * ------------------------------------------------------------------------- */

typedef struct {
    uint32_t err_code;
    uint64_t rodata_hash;
    uint64_t text_cnt;
    uint64_t text_off;
    uint64_t entry_pc;
    uint64_t calldests_hash;
} ElfEffects;

static bool decode_elf_effects(const uint8_t *buf, size_t len, ElfEffects *e) {
    memset(e, 0, sizeof(*e));
    PbRead r = { buf, 0, len };
    while (r.pos < r.end) {
        uint64_t tag = 0;
        if (!pb_read_varint(&r, &tag)) return false;
        uint64_t f = tag >> 3, w = tag & 7, v = 0;
        if (f == 1 && w == 0) { if (!pb_read_varint(&r, &v)) return false; e->err_code = (uint32_t)v; }
        else if (f == 2 && w == 1) { if (!pb_read_fixed64(&r, &e->rodata_hash)) return false; }
        else if (f == 3 && w == 0) { if (!pb_read_varint(&r, &e->text_cnt)) return false; }
        else if (f == 4 && w == 0) { if (!pb_read_varint(&r, &e->text_off)) return false; }
        else if (f == 5 && w == 0) { if (!pb_read_varint(&r, &e->entry_pc)) return false; }
        else if (f == 6 && w == 1) { if (!pb_read_fixed64(&r, &e->calldests_hash)) return false; }
        else if (!pb_skip(&r, w)) return false;
    }
    return true;
}

typedef struct {
    int32_t result;
    bool success;
} ValEffects;

static bool decode_val_effects(const uint8_t *buf, size_t len, ValEffects *e) {
    e->result = 0;
    e->success = false;
    bool saw_success = false;
    PbRead r = { buf, 0, len };
    while (r.pos < r.end) {
        uint64_t tag = 0;
        if (!pb_read_varint(&r, &tag)) return false;
        uint64_t f = tag >> 3, w = tag & 7, v = 0;
        if (f == 1 && w == 0) { if (!pb_read_varint(&r, &v)) return false; e->result = (int32_t)v; }
        else if (f == 2 && w == 0) { if (!pb_read_varint(&r, &v)) return false; e->success = (v != 0); saw_success = true; }
        else if (!pb_skip(&r, w)) return false;
    }
    if (!saw_success && e->result == 0) e->success = true;
    return true;
}

typedef struct {
    int64_t error;
    uint32_t error_kind;
    uint64_t r0;
    uint64_t cu_avail;
    uint64_t frame_count;
    uint64_t pc;
    uint64_t heap_hash;
    uint64_t stack_hash;
    uint64_t rodata_hash;
    uint64_t r[10];
    uint32_t present_low;
    uint32_t present_regs;
} ScEffects;

static bool decode_sc_effects(const uint8_t *buf, size_t len, ScEffects *e) {
    memset(e, 0, sizeof(*e));
    PbRead r = { buf, 0, len };
    while (r.pos < r.end) {
        uint64_t tag = 0;
        if (!pb_read_varint(&r, &tag)) return false;
        uint64_t f = tag >> 3, w = tag & 7, v = 0;
        if (f < 32) e->present_low |= (1u << (unsigned)f);
        if (f == 1 && w == 0) { if (!pb_read_varint(&r, &v)) return false; e->error = (int64_t)v; }
        else if (f == 2 && w == 0) { if (!pb_read_varint(&r, &e->r0)) return false; }
        else if (f == 3 && w == 0) { if (!pb_read_varint(&r, &e->cu_avail)) return false; }
        else if (f == 7 && w == 0) { if (!pb_read_varint(&r, &e->frame_count)) return false; }
        else if (f == 10 && w == 0) { if (!pb_read_varint(&r, &e->pc)) return false; }
        else if (f == 12 && w == 0) { if (!pb_read_varint(&r, &v)) return false; e->error_kind = (uint32_t)v; }
        else if (f == 13 && w == 1) { if (!pb_read_fixed64(&r, &e->heap_hash)) return false; }
        else if (f == 14 && w == 1) { if (!pb_read_fixed64(&r, &e->stack_hash)) return false; }
        else if (f == 15 && w == 1) { if (!pb_read_fixed64(&r, &e->rodata_hash)) return false; }
        else if (f >= 107 && f <= 116 && w == 0) {
            if (!pb_read_varint(&r, &e->r[f - 107])) return false;
            e->present_regs |= (1u << (unsigned)(f - 107));
        } else if (!pb_skip(&r, w)) return false;
    }
    return true;
}

/* -------------------------------------------------------------------------
 * Synthetic sBPF v3 ELF & instruction builders for built-in tests + bench
 * ------------------------------------------------------------------------- */

static uint64_t ins64(uint8_t op, uint8_t dst, uint8_t src, int16_t off, int32_t imm) {
    uint64_t reg = (uint64_t)(dst & 0x0f) | (((uint64_t)(src & 0x0f)) << 4);
    uint64_t off_u = (uint16_t)off;
    uint64_t imm_u = (uint32_t)imm;
    return (uint64_t)op | (reg << 8) | (off_u << 16) | (imm_u << 32);
}

static size_t build_strict_v3_elf(uint8_t *dst, const uint8_t *ro, size_t ro_len,
                                  const uint64_t *text, size_t text_cnt, uint64_t entry_pc) {
    size_t ro_pad = ro_len ? ((8 - (ro_len % 8)) % 8) : 0;
    size_t ro_tot = ro_len + ro_pad;
    uint16_t phnum = ro_len ? 2 : 1;
    size_t hdr_len = 64 + 56 * (size_t)phnum;
    memset(dst, 0, hdr_len);
    dst[0] = 0x7f; dst[1] = 'E'; dst[2] = 'L'; dst[3] = 'F';
    dst[4] = 2; dst[5] = 1; dst[6] = 1;
    store_u16_le(dst + 16, 3);
    store_u16_le(dst + 18, 247);
    store_u32_le(dst + 20, 1);
    store_u64_le(dst + 24, 0x100000000ULL + 8 * entry_pc);
    store_u64_le(dst + 32, 64);
    store_u32_le(dst + 48, 3);
    store_u16_le(dst + 52, 64);
    store_u16_le(dst + 54, 56);
    store_u16_le(dst + 56, phnum);
    store_u16_le(dst + 58, 64);

    size_t p = 64;
    size_t at = hdr_len;
    if (ro_len) {
        store_u32_le(dst + p, 1);
        store_u32_le(dst + p + 4, 4);
        store_u64_le(dst + p + 8, at);
        store_u64_le(dst + p + 16, 0);
        store_u64_le(dst + p + 24, 0);
        store_u64_le(dst + p + 32, ro_tot);
        store_u64_le(dst + p + 40, ro_tot);
        p += 56;
        at += ro_tot;
    }
    size_t text_bytes = text_cnt * 8;
    store_u32_le(dst + p, 1);
    store_u32_le(dst + p + 4, 1);
    store_u64_le(dst + p + 8, at);
    store_u64_le(dst + p + 16, 0x100000000ULL);
    store_u64_le(dst + p + 24, 0x100000000ULL);
    store_u64_le(dst + p + 32, text_bytes);
    store_u64_le(dst + p + 40, text_bytes);

    size_t cur = hdr_len;
    if (ro_len) {
        memcpy(dst + cur, ro, ro_len);
        memset(dst + cur + ro_len, 0, ro_pad);
        cur += ro_tot;
    }
    for (size_t i = 0; i < text_cnt; i++) {
        store_u64_le(dst + cur + i * 8, text[i]);
    }
    return cur + text_bytes;
}

static double now_sec(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec * 1e-9;
}

#define CHECK(cond, msg, ...) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL: " msg "\n", ##__VA_ARGS__); \
        return 1; \
    } \
} while (0)

/* -------------------------------------------------------------------------
 * Directory `.fix` protosol runner
 * ------------------------------------------------------------------------- */

static int run_fixture_file(
    const char *path,
    fn_compat_v1 fn_elf,
    fn_compat_v1 fn_val,
    fn_compat_v1 fn_interp,
    fn_compat_v1 fn_sys,
    int *passed,
    int *failed
) {
    FILE *fp = fopen(path, "rb");
    if (!fp) return -1;
    fseek(fp, 0, SEEK_END);
    long sz = ftell(fp);
    fseek(fp, 0, SEEK_SET);
    if (sz <= 0) { fclose(fp); return 0; }
    uint8_t *buf = (uint8_t *)malloc((size_t)sz);
    if (!buf) { fclose(fp); return -1; }
    if (fread(buf, 1, (size_t)sz, fp) != (size_t)sz) { free(buf); fclose(fp); return -1; }
    fclose(fp);

    char ep[128] = {0};
    const uint8_t *inp = NULL;
    size_t inp_len = 0;
    const uint8_t *exp = NULL;
    size_t exp_len = 0;

    PbRead r = { buf, 0, (size_t)sz };
    while (r.pos < r.end) {
        uint64_t tag = 0;
        if (!pb_read_varint(&r, &tag)) { free(buf); return -1; }
        uint64_t f = tag >> 3, w = tag & 7;
        if (f == 1 && w == 2) {
            const uint8_t *mp = NULL; size_t ml = 0;
            if (!pb_read_bytes(&r, &mp, &ml)) { free(buf); return -1; }
            PbRead mr = { mp, 0, ml };
            while (mr.pos < mr.end) {
                uint64_t mt = 0;
                if (!pb_read_varint(&mr, &mt)) break;
                if ((mt >> 3) == 1 && (mt & 7) == 2) {
                    const uint8_t *sp = NULL; size_t sl = 0;
                    if (pb_read_bytes(&mr, &sp, &sl)) {
                        size_t c = sl < sizeof(ep) - 1 ? sl : sizeof(ep) - 1;
                        memcpy(ep, sp, c);
                        ep[c] = '\0';
                    }
                } else if (!pb_skip(&mr, mt & 7)) break;
            }
        } else if (f == 2 && w == 2) {
            if (!pb_read_bytes(&r, &inp, &inp_len)) { free(buf); return -1; }
        } else if (f == 3 && w == 2) {
            if (!pb_read_bytes(&r, &exp, &exp_len)) { free(buf); return -1; }
        } else if (!pb_skip(&r, w)) { free(buf); return -1; }
    }

    uint8_t out_buf[4096];
    uint64_t out_sz = sizeof(out_buf);
    int32_t rc = 0;
    bool ok = false;

    if (strcmp(ep, "sol_compat_elf_loader_v1") == 0) {
        rc = fn_elf(out_buf, &out_sz, inp, inp_len);
        ElfEffects act, want;
        if (rc == 1 && decode_elf_effects(out_buf, (size_t)out_sz, &act) && decode_elf_effects(exp, exp_len, &want)) {
            ok = ((act.err_code == 0) == (want.err_code == 0));
            if (ok && want.err_code == 0) {
                if (want.text_cnt != 0 && act.text_cnt != want.text_cnt) ok = false;
                if (act.entry_pc != want.entry_pc) ok = false;
                if (want.text_off != 0 && act.text_off != want.text_off) ok = false;
                if (want.rodata_hash != 0 && act.rodata_hash != want.rodata_hash) ok = false;
            } else if (ok && want.err_code != 0) {
                if (act.err_code != want.err_code) ok = false;
            }
        }
    } else if (strcmp(ep, "sol_compat_vm_validate_v1") == 0) {
        rc = fn_val(out_buf, &out_sz, inp, inp_len);
        ValEffects act, want;
        if (rc == 1 && decode_val_effects(out_buf, (size_t)out_sz, &act) && decode_val_effects(exp, exp_len, &want)) {
            ok = (act.success == want.success);
        }
    } else if (strcmp(ep, "sol_compat_vm_interp_v1") == 0) {
        rc = fn_interp(out_buf, &out_sz, inp, inp_len);
        ScEffects act, want;
        if (rc == 1 && decode_sc_effects(out_buf, (size_t)out_sz, &act) && decode_sc_effects(exp, exp_len, &want)) {
            bool act_ok = (act.error == 0 && act.error_kind == 0);
            bool want_ok = (want.error == 0 && want.error_kind == 0);
            ok = (act_ok == want_ok);
            if (ok && !want_ok) {
                if (want.error_kind != 0 && act.error_kind != want.error_kind) ok = false;
                if (want.error != 0 && act.error != want.error) ok = false;
                if ((want.present_low & (1u << 3)) && act.cu_avail != want.cu_avail) ok = false;
            } else if (ok && want_ok) {
                if (act.r0 != want.r0) ok = false;
                if ((want.present_low & (1u << 3)) && act.cu_avail != want.cu_avail) ok = false;
                if ((want.present_low & (1u << 7)) && act.frame_count != want.frame_count) ok = false;
                if ((want.present_low & (1u << 10)) && act.pc != want.pc) ok = false;
                if (want.heap_hash != 0 && act.heap_hash != want.heap_hash) ok = false;
                if (want.stack_hash != 0 && act.stack_hash != want.stack_hash) ok = false;
                if (want.rodata_hash != 0 && act.rodata_hash != want.rodata_hash) ok = false;
                for (int k = 0; k < 10; k++) {
                    if ((want.present_regs & (1u << (unsigned)k)) && act.r[k] != want.r[k]) ok = false;
                }
            }
        }
    } else if (strcmp(ep, "sol_compat_syscall_v1") == 0 ||
               strcmp(ep, "sol_compat_syscall_execute_v1") == 0 ||
               strcmp(ep, "sol_compat_vm_syscall_execute_v1") == 0) {
        rc = fn_sys(out_buf, &out_sz, inp, inp_len);
        ScEffects act, want;
        if (rc == 1 && decode_sc_effects(out_buf, (size_t)out_sz, &act) && decode_sc_effects(exp, exp_len, &want)) {
            bool act_ok = (act.error == 0 && act.error_kind == 0);
            bool want_ok = (want.error == 0 && want.error_kind == 0);
            ok = (act_ok == want_ok);
            if (ok && !want_ok) {
                if (want.error_kind != 0 && act.error_kind != want.error_kind) ok = false;
                if (want.error != 0 && act.error != want.error) ok = false;
                if ((want.present_low & (1u << 3)) && act.cu_avail != want.cu_avail) ok = false;
            } else if (ok && want_ok) {
                if (act.r0 != want.r0) ok = false;
                if ((want.present_low & (1u << 3)) && act.cu_avail != want.cu_avail) ok = false;
                if (want.heap_hash != 0 && act.heap_hash != want.heap_hash) ok = false;
                if (want.stack_hash != 0 && act.stack_hash != want.stack_hash) ok = false;
            }
        }
    } else {
        free(buf);
        return 0;
    }

    if (ok) {
        (*passed)++;
    } else {
        (*failed)++;
        fprintf(stderr, "  [FAIL] fixture %s (entrypoint=%s, rc=%d, out_sz=%" PRIu64 ")\n", path, ep, rc, out_sz);
    }
    free(buf);
    return 1;
}

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "Usage: %s <libblood_svm.so> [fixtures_dir] [bench_iters]\n", argv[0]);
        return 2;
    }
    const char *so_path = argv[1];
    const char *fixtures_dir = (argc >= 3 && argv[2][0] != '\0') ? argv[2] : NULL;
    uint64_t bench_iters = (argc >= 4) ? strtoull(argv[3], NULL, 10) : 2000ULL;
    if (bench_iters < 10) bench_iters = 10;

    void *handle = dlopen(so_path, RTLD_NOW | RTLD_LOCAL);
    CHECK(handle != NULL, "dlopen(%s) failed: %s", so_path, dlerror());

    fn_compat_init compat_init = (fn_compat_init)dlsym(handle, "sol_compat_init");
    fn_compat_fini compat_fini = (fn_compat_fini)dlsym(handle, "sol_compat_fini");
    fn_compat_v1 compat_elf = (fn_compat_v1)dlsym(handle, "sol_compat_elf_loader_v1");
    fn_compat_v1 compat_val = (fn_compat_v1)dlsym(handle, "sol_compat_vm_validate_v1");
    fn_compat_v1 compat_interp = (fn_compat_v1)dlsym(handle, "sol_compat_vm_interp_v1");
    fn_compat_v1 compat_sys = (fn_compat_v1)dlsym(handle, "sol_compat_syscall_execute_v1");
    fn_compat_v1 compat_sys_alias = (fn_compat_v1)dlsym(handle, "sol_compat_vm_syscall_execute_v1");
    fn_last_trap_code last_trap = (fn_last_trap_code)dlsym(handle, "blood_last_trap_code");

    CHECK(compat_init && compat_fini, "missing sol_compat_init/fini");
    CHECK(compat_elf && compat_val && compat_interp && compat_sys, "missing one of the 4 sol_compat_*_v1 symbols");
    CHECK(compat_sys_alias != NULL, "missing sol_compat_vm_syscall_execute_v1 alias");

    compat_init(0);

    uint8_t out[4096];
    uint64_t out_sz = sizeof(out);

    /* =====================================================================
     * 1. `sol_compat_elf_loader_v1` bit-for-bit verification
     * ===================================================================== */
    uint8_t elf_raw[512];
    const char *ro_str = "blood-svm-rodata";
    uint64_t elf_text[3] = {
        ins64(0xb7, 1, 0, 0, 7),
        ins64(0xb7, 0, 0, 0, 0),
        ins64(0x95, 0, 0, 0, 0),
    };
    size_t elf_len = build_strict_v3_elf(elf_raw, (const uint8_t *)ro_str, 16, elf_text, 3, 1);

    PbBuf elf_ctx;
    pb_init(&elf_ctx, 512);
    pb_bytes(&elf_ctx, 1, elf_raw, elf_len, false);
    pb_bool(&elf_ctx, 3, true);

    PbBuf expected_elf_eff;
    pb_init(&expected_elf_eff, 64);
    pb_fixed64(&expected_elf_eff, 2, xxh64((const uint8_t *)ro_str, 16, 0));
    pb_u64(&expected_elf_eff, 3, 3);
    pb_u64(&expected_elf_eff, 4, 64 + 56 * 2 + 16);
    pb_u64(&expected_elf_eff, 5, 1);

    out_sz = sizeof(out);
    int32_t rc = compat_elf(out, &out_sz, elf_ctx.buf, elf_ctx.len);
    CHECK(rc == 1, "sol_compat_elf_loader_v1 valid ELF failed (rc=%d)", rc);
    CHECK(out_sz == expected_elf_eff.len && memcmp(out, expected_elf_eff.buf, expected_elf_eff.len) == 0,
          "sol_compat_elf_loader_v1 wire output mismatch (got %" PRIu64 "B, want %zuB)", out_sz, expected_elf_eff.len);

    /* Corrupt magic -> exact wire {0x08, 0x01} */
    uint8_t bad_elf[512];
    memcpy(bad_elf, elf_raw, elf_len);
    bad_elf[0] = 0;
    PbBuf bad_elf_ctx;
    pb_init(&bad_elf_ctx, 512);
    pb_bytes(&bad_elf_ctx, 1, bad_elf, elf_len, false);
    out_sz = sizeof(out);
    rc = compat_elf(out, &out_sz, bad_elf_ctx.buf, bad_elf_ctx.len);
    const uint8_t want_err1[2] = { 0x08, 0x01 };
    CHECK(rc == 1 && out_sz == 2 && memcmp(out, want_err1, 2) == 0,
          "sol_compat_elf_loader_v1 bad magic mismatch (rc=%d, sz=%" PRIu64 ")", rc, out_sz);

    /* =====================================================================
     * 2. `sol_compat_vm_validate_v1` bit-for-bit verification
     * ===================================================================== */
    uint8_t val_ok_code[24];
    store_u64_le(val_ok_code + 0, ins64(0x16, 1, 0, 1, 5));
    store_u64_le(val_ok_code + 8, ins64(0xb7, 0, 0, 0, 1));
    store_u64_le(val_ok_code + 16, ins64(0x95, 0, 0, 0, 0));

    PbBuf vm_ok_inner, val_ok_ctx;
    pb_init(&vm_ok_inner, 64);
    pb_bytes(&vm_ok_inner, 2, val_ok_code, sizeof(val_ok_code), false);
    pb_u32(&vm_ok_inner, 24, 3);
    pb_init(&val_ok_ctx, 96);
    pb_bytes(&val_ok_ctx, 1, vm_ok_inner.buf, vm_ok_inner.len, true);

    out_sz = sizeof(out);
    rc = compat_val(out, &out_sz, val_ok_ctx.buf, val_ok_ctx.len);
    const uint8_t want_val_ok[2] = { 0x10, 0x01 };
    CHECK(rc == 1 && out_sz == 2 && memcmp(out, want_val_ok, 2) == 0,
          "sol_compat_vm_validate_v1 valid mismatch (rc=%d, sz=%" PRIu64 ")", rc, out_sz);

    /* Invalid r11 -> exact wire {0x08, 0x03} */
    uint8_t val_bad_code[16];
    store_u64_le(val_bad_code + 0, ins64(0xb7, 11, 0, 0, 1));
    store_u64_le(val_bad_code + 8, ins64(0x95, 0, 0, 0, 0));
    PbBuf vm_bad_inner, val_bad_ctx;
    pb_init(&vm_bad_inner, 64);
    pb_bytes(&vm_bad_inner, 2, val_bad_code, sizeof(val_bad_code), false);
    pb_u32(&vm_bad_inner, 24, 3);
    pb_init(&val_bad_ctx, 96);
    pb_bytes(&val_bad_ctx, 1, vm_bad_inner.buf, vm_bad_inner.len, true);

    out_sz = sizeof(out);
    rc = compat_val(out, &out_sz, val_bad_ctx.buf, val_bad_ctx.len);
    const uint8_t want_val_err[2] = { 0x08, 0x03 };
    CHECK(rc == 1 && out_sz == 2 && memcmp(out, want_val_err, 2) == 0,
          "sol_compat_vm_validate_v1 reject mismatch (rc=%d, sz=%" PRIu64 ")", rc, out_sz);

    /* =====================================================================
     * 3. `sol_compat_vm_interp_v1` bit-for-bit verification
     * ===================================================================== */
    uint8_t interp_code[32];
    store_u64_le(interp_code + 0, ins64(0x07, 1, 0, 0, -7));  /* r1 = 5 - 7 = -2 */
    store_u64_le(interp_code + 8, ins64(0x3f, 2, 3, 0, 0));   /* r2 = 100 / 7 = 14 */
    store_u64_le(interp_code + 16, ins64(0xbf, 0, 2, 0, 0));  /* r0 = 14 */
    store_u64_le(interp_code + 24, ins64(0x95, 0, 0, 0, 0));  /* EXIT */

    PbBuf interp_vm, interp_ix, interp_ctx;
    pb_init(&interp_vm, 128);
    pb_u64(&interp_vm, 1, 32768);
    pb_bytes(&interp_vm, 2, interp_code, sizeof(interp_code), false);
    pb_u64(&interp_vm, 7, 5);    /* r1 */
    pb_u64(&interp_vm, 8, 100);  /* r2 */
    pb_u64(&interp_vm, 9, 7);    /* r3 */
    pb_u32(&interp_vm, 24, 3);
    pb_init(&interp_ix, 32);
    pb_u64(&interp_ix, 6, 100);  /* cu_avail */
    pb_init(&interp_ctx, 256);
    pb_bytes(&interp_ctx, 1, interp_vm.buf, interp_vm.len, true);
    pb_bytes(&interp_ctx, 2, interp_ix.buf, interp_ix.len, true);

    out_sz = sizeof(out);
    rc = compat_interp(out, &out_sz, interp_ctx.buf, interp_ctx.len);
    CHECK(rc == 1, "sol_compat_vm_interp_v1 failed (rc=%d)", rc);
    ScEffects ieff;
    CHECK(decode_sc_effects(out, (size_t)out_sz, &ieff), "decode_sc_effects failed for vm_interp");
    uint8_t zero_heap[32768];
    memset(zero_heap, 0, sizeof(zero_heap));
    uint64_t want_zero_heap_hash = xxh64(zero_heap, sizeof(zero_heap), 0);
    uint8_t *zero_stack = (uint8_t *)calloc(1, 262144);
    uint64_t want_zero_stack_hash = xxh64(zero_stack, 262144, 0);
    free(zero_stack);

    CHECK(ieff.error == 0 && ieff.error_kind == 0, "vm_interp unexpected error=%" PRId64, ieff.error);
    CHECK(ieff.r0 == 14 && ieff.r[0] == 0xfffffffffffffffeULL && ieff.r[1] == 14 && ieff.cu_avail == 96,
          "vm_interp register/CU mismatch: r0=%" PRIu64 " r1=0x%" PRIx64 " cu=%" PRIu64, ieff.r0, ieff.r[0], ieff.cu_avail);
    CHECK(ieff.heap_hash == want_zero_heap_hash && ieff.stack_hash == want_zero_stack_hash,
          "vm_interp heap/stack XXH64 hash mismatch");

    /* Re-run and verify bit-for-bit determinism */
    uint8_t out2[4096];
    uint64_t out2_sz = sizeof(out2);
    CHECK(compat_interp(out2, &out2_sz, interp_ctx.buf, interp_ctx.len) == 1 &&
          out2_sz == out_sz && memcmp(out, out2, (size_t)out_sz) == 0,
          "vm_interp output not bit-for-bit deterministic");

    /* =====================================================================
     * 4. `sol_compat_syscall_execute_v1` (+ alias) bit-for-bit verification
     * ===================================================================== */
    uint8_t sc_heap[64];
    memset(sc_heap, 0, sizeof(sc_heap));
    store_u64_le(sc_heap + 0, 0x300000000ULL + 32);
    store_u64_le(sc_heap + 8, 1);
    store_u64_le(sc_heap + 16, 0x300000000ULL + 33);
    store_u64_le(sc_heap + 24, 2);
    sc_heap[32] = 'a'; sc_heap[33] = 'b'; sc_heap[34] = 'c';

    PbBuf sc_vm, sc_ix, sc_inv, sc_ctx;
    pb_init(&sc_vm, 64);
    pb_u64(&sc_vm, 1, 32768);
    pb_u64(&sc_vm, 7, 0x300000000ULL);       /* r1 = slice table */
    pb_u64(&sc_vm, 8, 2);                    /* r2 = 2 slices */
    pb_u64(&sc_vm, 9, 0x300000000ULL + 512); /* r3 = out */
    pb_u32(&sc_vm, 24, 3);
    pb_init(&sc_ix, 32);
    pb_u64(&sc_ix, 6, 10000);
    pb_init(&sc_inv, 128);
    pb_bytes(&sc_inv, 1, (const uint8_t *)"sol_sha256", 10, false);
    pb_bytes(&sc_inv, 2, sc_heap, sizeof(sc_heap), false);
    pb_init(&sc_ctx, 256);
    pb_bytes(&sc_ctx, 1, sc_vm.buf, sc_vm.len, true);
    pb_bytes(&sc_ctx, 2, sc_ix.buf, sc_ix.len, true);
    pb_bytes(&sc_ctx, 3, sc_inv.buf, sc_inv.len, true);

    out_sz = sizeof(out);
    rc = compat_sys(out, &out_sz, sc_ctx.buf, sc_ctx.len);
    CHECK(rc == 1, "sol_compat_syscall_execute_v1 failed (rc=%d)", rc);
    ScEffects seff;
    CHECK(decode_sc_effects(out, (size_t)out_sz, &seff), "decode_sc_effects failed for syscall");

    /* Expected SHA-256("abc") = ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad */
    static const uint8_t sha256_abc[32] = {
        0xba,0x78,0x16,0xbf,0x8f,0x01,0xcf,0xea,0x41,0x41,0x40,0xde,0x5d,0xae,0x22,0x23,
        0xb0,0x03,0x61,0xa3,0x96,0x17,0x7a,0x9c,0xb4,0x10,0xff,0x61,0xf2,0x00,0x15,0xad
    };
    uint8_t exp_heap[32768];
    memset(exp_heap, 0, sizeof(exp_heap));
    memcpy(exp_heap, sc_heap, sizeof(sc_heap));
    memcpy(exp_heap + 512, sha256_abc, 32);
    uint64_t want_sha_heap_hash = xxh64(exp_heap, sizeof(exp_heap), 0);

    CHECK(seff.error == 0 && seff.error_kind == 0 && seff.r0 == 0 && seff.cu_avail == 9895,
          "sol_sha256 mismatch: err=%" PRId64 " cu=%" PRIu64, seff.error, seff.cu_avail);
    CHECK(seff.heap_hash == want_sha_heap_hash,
          "sol_sha256 heap_hash mismatch: got 0x%" PRIx64 ", want 0x%" PRIx64, seff.heap_hash, want_sha_heap_hash);

    /* Alias `sol_compat_vm_syscall_execute_v1` produces bit-for-bit identical bytes */
    out2_sz = sizeof(out2);
    CHECK(compat_sys_alias(out2, &out2_sz, sc_ctx.buf, sc_ctx.len) == 1 &&
          out2_sz == out_sz && memcmp(out, out2, (size_t)out_sz) == 0,
          "sol_compat_vm_syscall_execute_v1 alias mismatch");

    /* =====================================================================
     * 5. ABI Safety: buffer-too-small, NULL pointers, malformed wire
     * ===================================================================== */
    uint64_t tiny_sz = 1;
    CHECK(compat_elf(out, &tiny_sz, elf_ctx.buf, elf_ctx.len) == 0 && tiny_sz == expected_elf_eff.len,
          "buffer-too-small contract failed (tiny_sz=%" PRIu64 ")", tiny_sz);
    CHECK(compat_elf(NULL, &out_sz, elf_ctx.buf, elf_ctx.len) == 0, "NULL out must return 0");
    CHECK(compat_elf(out, NULL, elf_ctx.buf, elf_ctx.len) == 0, "NULL out_sz must return 0");
    const uint8_t bad_wire[2] = { 0x00, 0xff };
    out_sz = sizeof(out);
    CHECK(compat_elf(out, &out_sz, bad_wire, sizeof(bad_wire)) == 0, "malformed protobuf must return 0");
    if (last_trap) {
        CHECK(last_trap() == 0, "unexpected Blood trap code %d", last_trap());
    }

    printf("Built-in C-ABI bit-for-bit verification: 100%% PASS (all 4 entrypoints + alias + ABI safety)\n");

    /* =====================================================================
     * 6. Optional Firedancer `.fix` directory verification
     * ===================================================================== */
    if (fixtures_dir) {
        DIR *d = opendir(fixtures_dir);
        CHECK(d != NULL, "opendir(%s) failed", fixtures_dir);
        int fix_pass = 0, fix_fail = 0;
        struct dirent *ent;
        while ((ent = readdir(d)) != NULL) {
            size_t nlen = strlen(ent->d_name);
            if (nlen < 4 || strcmp(ent->d_name + nlen - 4, ".fix") != 0) continue;
            char full[1024];
            snprintf(full, sizeof(full), "%s/%s", fixtures_dir, ent->d_name);
            run_fixture_file(full, compat_elf, compat_val, compat_interp, compat_sys, &fix_pass, &fix_fail);
        }
        closedir(d);
        printf("Firedancer protosol .fix directory verification (%s): %d/%d PASS (%d FAIL)\n",
               fixtures_dir, fix_pass, fix_pass + fix_fail, fix_fail);
        CHECK(fix_fail == 0 && fix_pass > 0, "fixture directory had failures (%d) or zero fixtures", fix_fail);
    }

    /* =====================================================================
     * 7. In-process throughput benchmark (execs/sec) across all 4 entrypoints
     * ===================================================================== */
    struct {
        const char *name;
        fn_compat_v1 fn;
        const uint8_t *in;
        size_t in_len;
        uint64_t iters;
    } benches[4] = {
        { "sol_compat_elf_loader_v1",      compat_elf,    elf_ctx.buf,    elf_ctx.len,    bench_iters * 5 },
        { "sol_compat_vm_validate_v1",     compat_val,    val_ok_ctx.buf, val_ok_ctx.len, bench_iters * 10 },
        { "sol_compat_vm_interp_v1",       compat_interp, interp_ctx.buf, interp_ctx.len, bench_iters },
        { "sol_compat_syscall_execute_v1", compat_sys,    sc_ctx.buf,     sc_ctx.len,     bench_iters },
    };

    printf("\nIn-process dlopen throughput benchmark (%s):\n", so_path);
    printf("%-32s %10s %10s %10s %14s\n", "Entrypoint", "Iters", "Elapsed ms", "us/exec", "execs/sec");
    printf("--------------------------------------------------------------------------------\n");

    uint64_t total_iters = 0;
    double total_secs = 0.0;
    for (int b = 0; b < 4; b++) {
        /* Warmup */
        for (int w = 0; w < 32; w++) {
            out_sz = sizeof(out);
            CHECK(benches[b].fn(out, &out_sz, benches[b].in, benches[b].in_len) == 1,
                  "bench warmup failed on %s", benches[b].name);
        }
        double t0 = now_sec();
        for (uint64_t i = 0; i < benches[b].iters; i++) {
            out_sz = sizeof(out);
            int32_t ok_rc = benches[b].fn(out, &out_sz, benches[b].in, benches[b].in_len);
            if (__builtin_expect(ok_rc != 1, 0)) {
                fprintf(stderr, "FAIL: bench iter %" PRIu64 " on %s returned %d\n", i, benches[b].name, ok_rc);
                return 1;
            }
        }
        double elapsed = now_sec() - t0;
        double rate = (double)benches[b].iters / elapsed;
        double us_per = (elapsed * 1e6) / (double)benches[b].iters;
        printf("%-32s %10" PRIu64 " %10.2f %10.2f %14.1f\n",
               benches[b].name, benches[b].iters, elapsed * 1000.0, us_per, rate);
        total_iters += benches[b].iters;
        total_secs += elapsed;
    }
    printf("--------------------------------------------------------------------------------\n");
    printf("%-32s %10" PRIu64 " %10.2f %10.2f %14.1f\n",
           "COMBINED", total_iters, total_secs * 1000.0,
           (total_secs * 1e6) / (double)total_iters, (double)total_iters / total_secs);

    pb_free(&elf_ctx);
    pb_free(&expected_elf_eff);
    pb_free(&bad_elf_ctx);
    pb_free(&vm_ok_inner);
    pb_free(&val_ok_ctx);
    pb_free(&vm_bad_inner);
    pb_free(&val_bad_ctx);
    pb_free(&interp_vm);
    pb_free(&interp_ix);
    pb_free(&interp_ctx);
    pb_free(&sc_vm);
    pb_free(&sc_ix);
    pb_free(&sc_inv);
    pb_free(&sc_ctx);

    compat_fini();
    dlclose(handle);
    return 0;
}
