cmake_minimum_required(VERSION 3.20)
project(irc C CXX)
find_package(LLVM REQUIRED CONFIG)
find_package(LLD REQUIRED CONFIG)
add_executable(irc irc.cpp)
set_target_properties(irc PROPERTIES CXX_STANDARD 17)
target_include_directories(irc PRIVATE ${LLVM_INCLUDE_DIRS} ${LLD_INCLUDE_DIRS})
llvm_map_components_to_libnames(libs webassemblycodegen webassemblyasmparser
  webassemblydesc webassemblyinfo passes irreader codegen target mc core support)
if(LLVM_LINK_LLVM_DYLIB)
  set(libs LLVM) # never mix the shared and static copies
endif()
target_link_libraries(irc PRIVATE lldWasm lldCommon ${libs})
if(NOT LLVM_ENABLE_RTTI)
  target_compile_options(irc PRIVATE -fno-rtti)
endif()
if(EMSCRIPTEN)
  target_link_options(irc PRIVATE -sMODULARIZE=1 -sEXPORT_ES6=1
    -sENVIRONMENT=web,worker,node -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 -sFORCE_FILESYSTEM=1
    -sEXPORTED_RUNTIME_METHODS=FS,callMain -sALLOW_MEMORY_GROWTH=1
    -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=8MB)
endif()
