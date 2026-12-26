# syntax=docker/dockerfile:1
# Needs the remill package's wasm build stage tagged first:
#   docker build --target wasm -t remill-wasm-build ../lifter
FROM remill-wasm-build AS build
ARG JOBS=4
# Separate layer, so editing irc.cpp doesn't recompile LLVM.
RUN cmake -S /src/llvm-project/llvm -B /src/llvm-build \
      -DLLVM_TARGETS_TO_BUILD=WebAssembly -DLLVM_ENABLE_PROJECTS=lld \
      -DLLD_BUILD_TOOLS=OFF \
 && cmake --build /src/llvm-build -j ${JOBS} --target lldWasm lldCommon \
      LLVMWebAssemblyCodeGen LLVMWebAssemblyAsmParser LLVMWebAssemblyDesc \
      LLVMWebAssemblyInfo LLVMPasses LLVMIRReader
COPY . /irc
RUN JOBS=${JOBS} bash /irc/build-irc.sh

FROM scratch
COPY --from=build /out /
