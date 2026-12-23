// irc <in.ll> <entry> <builtins.a> <out.wasm> <base>
// Emits one module per translation. Anything the IR doesn't define (intrinsics,
// untranslated sub_* functions) becomes an import for the runtime to resolve.
#include <lld/Common/Driver.h>
#include <llvm/IR/LLVMContext.h>
#include <llvm/IR/LegacyPassManager.h>
#include <llvm/IR/Module.h>
#include <llvm/IR/Verifier.h>
#include <llvm/IRReader/IRReader.h>
#include <llvm/MC/TargetRegistry.h>
#include <llvm/Passes/PassBuilder.h>
#include <llvm/Support/SourceMgr.h>
#include <llvm/Support/TargetSelect.h>
#include <llvm/Support/raw_ostream.h>
#include <llvm/Target/TargetMachine.h>

LLD_HAS_DRIVER(wasm)
using namespace llvm;

static int fail(const Twine &msg) { errs() << "irc: " << msg << "\n"; return 1; }

int main(int argc, char **argv) {
  if (argc != 6) return fail("usage: irc in.ll entry builtins.a out.wasm base");
  LLVMInitializeWebAssemblyTargetInfo();
  LLVMInitializeWebAssemblyTarget();
  LLVMInitializeWebAssemblyTargetMC();
  LLVMInitializeWebAssemblyAsmPrinter();
  LLVMInitializeWebAssemblyAsmParser();

  LLVMContext ctx;
  SMDiagnostic diag;
  auto mod = parseIRFile(argv[1], diag, ctx);
  if (!mod) return fail(diag.getMessage());

  Function *entry = mod->getFunction(argv[2]);
  if (!entry || entry->isDeclaration()) return fail(Twine("no function named ") + argv[2]);
  entry->setName("__lifted_entry");
  entry->setLinkage(GlobalValue::ExternalLinkage);

  // Retarget from the guest's x86 triple to wasm32.
  Triple triple("wasm32-unknown-unknown");
  std::string err;
  const Target *target = TargetRegistry::lookupTarget(triple, err);
  if (!target) return fail(err);
  std::unique_ptr<TargetMachine> tm(target->createTargetMachine(
      triple, "generic", "+bulk-memory", TargetOptions(), Reloc::Static));
  mod->setTargetTriple(triple);
  mod->setDataLayout(tm->createDataLayout());
  for (Function &f : *mod) {
    f.removeFnAttr("target-cpu");
    f.removeFnAttr("target-features");
    f.removeFnAttr("tune-cpu");
    for (auto &bb : f)
      for (auto &i : bb) {
        bool fp80 = i.getType()->isX86_FP80Ty();
        for (Value *op : i.operands()) fp80 |= op->getType()->isX86_FP80Ty();
        if (fp80) return fail("x87 80-bit floats are not supported on wasm");
      }
  }
  if (verifyModule(*mod, &errs())) return fail("invalid IR after retargeting");

  LoopAnalysisManager lam;
  FunctionAnalysisManager fam;
  CGSCCAnalysisManager cgam;
  ModuleAnalysisManager mam;
  PassBuilder pb(tm.get());
  pb.registerModuleAnalyses(mam);
  pb.registerCGSCCAnalyses(cgam);
  pb.registerFunctionAnalyses(fam);
  pb.registerLoopAnalyses(lam);
  pb.crossRegisterProxies(lam, fam, cgam, mam);
  pb.buildPerModuleDefaultPipeline(OptimizationLevel::O1).run(*mod, mam);

  std::error_code ec;
  {
    raw_fd_ostream obj("lifted.o", ec);
    if (ec) return fail(ec.message());
    legacy::PassManager pm;
    if (tm->addPassesToEmitFile(pm, obj, nullptr, CodeGenFileType::ObjectFile))
      return fail("cannot emit wasm objects");
    pm.run(*mod);
  }

  // Each module gets its own slice of the shared memory for data and stack.
  std::string base = std::string("--global-base=") + argv[5];
  const char *args[] = {"wasm-ld", "--no-entry", "--export=__lifted_entry",
                        "--import-memory", "--allow-undefined", base.c_str(),
                        "--no-stack-first", "-z", "stack-size=16384",
                        "lifted.o", argv[3], "-o", argv[4]};
  auto r = lld::lldMain(args, outs(), errs(), {{lld::Wasm, &lld::wasm::link}});
  return r.retCode;
}
