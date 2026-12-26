cmake_minimum_required(VERSION 3.21)
project(precache CXX)

find_package(LLVM REQUIRED CONFIG)
find_package(remill REQUIRED CONFIG)

add_executable(precache precache.cpp)
set_target_properties(precache PROPERTIES CXX_STANDARD 20 CXX_STANDARD_REQUIRED ON)

target_include_directories(precache PRIVATE ${LLVM_INCLUDE_DIRS})
llvm_map_components_to_libnames(llvm_libs
  webassemblycodegen webassemblyasmparser webassemblydesc webassemblyinfo
  passes irreader codegen target mc core support asmparser asmprinter
  transformutils analysis scalaropts instcombine ipa)
if(LLVM_LINK_LLVM_DYLIB)
  set(llvm_libs LLVM)
endif()
target_link_libraries(precache PRIVATE remill ${llvm_libs})
if(NOT LLVM_ENABLE_RTTI)
  target_compile_options(precache PRIVATE -fno-rtti)
endif()
