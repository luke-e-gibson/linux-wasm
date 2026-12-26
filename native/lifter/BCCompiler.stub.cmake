# Replaces remill/cmake/BCCompiler.cmake in the wasm stage. The semantics
# bitcode is data describing the *guest* CPU and is built in the native stage.
set(CLANG_PATH /bin/true)    # only copied by an install rule we never run
set(LLVMLINK_PATH /bin/true)
function(add_runtime)
endfunction()
