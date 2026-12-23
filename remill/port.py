#!/usr/bin/env python3
"""Small source changes so remill builds with Emscripten. Run from the remill root."""
import pathlib, re

def sub(path, pattern, repl):
    p = pathlib.Path(path)
    text, n = re.subn(pattern, lambda m: repl, p.read_text(), count=1, flags=re.M)
    if n != 1:
        raise SystemExit(f"port.py: patch no longer applies to {path}")
    p.write_text(text)

# Emscripten's libc is close enough to Linux.
sub("include/remill/OS/OS.h", r"defined\(__linux__\)",
    "defined(__linux__) || defined(__EMSCRIPTEN__)")

# wasm has no native remill arch; default the "host" arch to amd64.
names = ["AMD64", "X86", "AARCH64", "AARCH32", "SPARC64", "SPARC32", "PPC"]
branch = '#  elif defined(__wasm__)\n#    define REMILL_ARCH "amd64"\n' + "".join(
    f"#    define REMILL_ON_{n} {int(n == 'AMD64')}\n" for n in names)
sub("include/remill/Arch/Name.h", r"^#  elif defined\(__PPC__\)",
    branch + "#  elif defined(__PPC__)")

# 32-bit size_t: offset is a two's-complement uint64, so truncation is intended.
sub("lib/BC/PcodeCFG.cpp", r"IntrainstructionIndex\{curr_ind \+ target\.offset\}",
    "IntrainstructionIndex{static_cast<size_t>(curr_ind + target.offset)}")

# Link only the LLVM components the lifter uses; no backends are built.
sub("CMakeLists.txt", r"llvm_map_components_to_libnames\(llvm_libs[^)]*\)",
    "llvm_map_components_to_libnames(llvm_libs\n"
    "    support core irreader bitreader bitwriter passes)")

# The .sla specs shipped in the output come from the native stage, so don't
# compile one again while cross-building.
sub("lib/Arch/Sleigh/CMakeLists.txt",
    r"^add_dependencies\(remill_arch_sleigh sleigh_custom_specs\)\n", "")
