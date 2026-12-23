static long sys3(long n, long a, long b, long c) {
  long r;
  __asm__ volatile("syscall" : "=a"(r) : "a"(n), "D"(a), "S"(b), "d"(c)
                   : "rcx", "r11", "memory");
  return r;
}
static void hello(void) { sys3(1, 1, (long)"called through a pointer\n", 25); }
static void (*volatile fn)(void) = hello;

void _start(void) {
  fn();
  sys3(60, 0, 0, 0);
  __builtin_unreachable();
}
