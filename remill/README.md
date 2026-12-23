# remill-lift as WebAssembly

    docker build -t remill-wasm --build-arg JOBS=8 .
    docker run --rm remill-wasm --arch amd64 --address 0x1000 --bytes 4801d8c3 --ir_out /dev/stdout

To export the files instead of running the image:

    docker build --target artifacts -o dist .

`dist/bin` holds the `.js`/`.wasm` pair and `dist/share` the semantics and Sleigh specs.
The paths are compiled in, so copy `dist/*` to `/opt/remill/` to run it outside Docker.
It needs Node.js; it is not a browser build.

LLVM is compiled twice over (code generators natively, libraries for wasm), so expect
a long first build. Lower `JOBS` if the compiler is killed for lack of memory.

## Status

Checked outside Docker with Emscripten 4.0.9 (from conda-forge):

- XED, gflags and glog cross-compile.
- remill's C++ sources compile to wasm objects against LLVM 22.1.8 headers with `port.py`.
- LLVM 22.1.8 configures with these flags, and remill configures against that build tree.

Not checked: `docker build` itself, compiling LLVM to wasm, the final link and running the lifter.
