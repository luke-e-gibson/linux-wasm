static long sys3(long n, long a, long b, long c) {
  long r;
  __asm__ volatile("syscall" : "=a"(r) : "a"(n), "D"(a), "S"(b), "d"(c)
                   : "rcx", "r11", "memory");
  return r;
}

void _start(void) {
  sys3(1, 1, (long)"hello from wasm\n", 16); /* write */
  sys3(60, 0, 0, 0);                         /* exit */
  __builtin_unreachable();
}
