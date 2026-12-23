/* Remill intrinsics for wasm32. Guest memory lives in the JavaScript host. */
typedef __UINT8_TYPE__ u8;
typedef __UINT16_TYPE__ u16;
typedef __UINT32_TYPE__ u32;
typedef __UINT64_TYPE__ u64;

#define HOST(name) __attribute__((import_module("env"), import_name(#name)))
HOST(read) u64 host_read(u64 addr, u32 size);
HOST(write) void host_write(u64 addr, u32 size, u64 value);
HOST(syscall) u64 host_syscall(u64 nr, u64 a, u64 b, u64 c, u64 d, u64 e, u64 f);

static _Alignas(16) u8 state[4096];
static u32 exit_kind;
static u64 exit_pc;

#define MEM(bits, type)                                                   \
  type __remill_read_memory_##bits(void *m, u64 a) {                      \
    return (type)host_read(a, bits / 8);                                  \
  }                                                                       \
  void *__remill_write_memory_##bits(void *m, u64 a, type v) {            \
    host_write(a, bits / 8, v);                                           \
    return m;                                                             \
  }
MEM(8, u8) MEM(16, u16) MEM(32, u32) MEM(64, u64)

#define EXIT(name, kind)                              \
  void *name(void *s, u64 pc, void *m) {              \
    exit_kind = kind;                                 \
    exit_pc = pc;                                     \
    return m;                                         \
  }
EXIT(__remill_function_return, 1)
EXIT(__remill_jump, 2)
EXIT(__remill_function_call, 3)
EXIT(__remill_missing_block, 4)
EXIT(__remill_error, 5)
EXIT(__remill_sync_hyper_call_exit, 7)

/* `syscall` calls both hooks, then carries on at the next instruction.
 * Register offsets are those of remill's amd64 State. */
#define REG(off) (*(u64 *)((u8 *)s + (off)))
void *__remill_sync_hyper_call(void *s, void *m, u32 kind) { return m; }
void *__remill_async_hyper_call(void *s, u64 pc, void *m) {
  REG(2216) = host_syscall(REG(2216), REG(2296), REG(2280), REG(2264),
                           REG(2376), REG(2344), REG(2360));
  REG(2472) = pc + 2; /* resume after the 2-byte instruction, as hardware does */
  return m;
}

#define FLAG(name) _Bool __remill_flag_computation_##name(_Bool r, ...) { return r; }
FLAG(zero) FLAG(sign) FLAG(overflow) FLAG(carry)
#define CMP(name) _Bool __remill_compare_##name(_Bool r) { return r; }
CMP(sle) CMP(slt) CMP(sge) CMP(sgt) CMP(ule) CMP(ult) CMP(ugt) CMP(uge) CMP(eq) CMP(neq)
u8 __remill_undefined_8(void) { return 0; }
u16 __remill_undefined_16(void) { return 0; }
u32 __remill_undefined_32(void) { return 0; }
u64 __remill_undefined_64(void) { return 0; }
#define BARRIER(name) void *__remill_##name(void *m) { return m; }
BARRIER(barrier_load_load) BARRIER(barrier_load_store)
BARRIER(barrier_store_load) BARRIER(barrier_store_store)
BARRIER(atomic_begin) BARRIER(atomic_end)

/* The optimiser may emit these. Built with -fno-builtin to avoid recursion. */
void *memset(void *d, int c, __SIZE_TYPE__ n) {
  for (u8 *p = d; n--;) *p++ = (u8)c;
  return d;
}
void *memcpy(void *d, const void *s, __SIZE_TYPE__ n) {
  u8 *p = d;
  for (const u8 *q = s; n--;) *p++ = *q++;
  return d;
}

extern void *__lifted_entry(void *state, u64 pc, void *memory);
void *rt_state(void) { return state; }
void rt_run(u64 pc) { exit_kind = 0; __lifted_entry(state, pc, 0); }
u32 rt_exit_kind(void) { return exit_kind; }
u64 rt_exit_pc(void) { return exit_pc; }