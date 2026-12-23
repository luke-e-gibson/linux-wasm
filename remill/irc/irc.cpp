// irc <in.ll> <entry> <builtins.a> <out.wasm> <base>
// Emits one module per translation. Anything the IR doesn't define (intrinsics,
// untranslated sub_* functions) becomes an import for the runtime to resolve.
#include <lld/Common/Driver.h>
#include <llvm/IR/LLVMContext.h>
#include <llvm/IR/LegacyPassManager.h>
#include <llvm/IR/Module.h>
#include <llvm/IR/Verifier.h>
#include <llvm/IRReader/IRReader.h>
#include <llvm/IR/GlobalAlias.h>
#include <llvm/IR/GlobalIFunc.h>
#include <llvm/IR/GlobalVariable.h>
#include <llvm/IR/IRBuilder.h>
#include <llvm/IR/Intrinsics.h>
#include <llvm/IR/IntrinsicInst.h>
#include <llvm/MC/TargetRegistry.h>
#include <llvm/Passes/PassBuilder.h>
#include <llvm/Support/SourceMgr.h>
#include <llvm/Support/TargetSelect.h>
#include <llvm/Support/ErrorHandling.h>
#include <llvm/Support/raw_ostream.h>
#include <llvm/Target/TargetMachine.h>
#include <llvm/Transforms/Utils/Cloning.h>
#include <llvm/Transforms/Utils/ValueMapper.h>
#include <llvm/ADT/DenseMap.h>
#include <llvm/ADT/APFloat.h>
#include <llvm/ADT/SmallPtrSet.h>
#include <llvm/ADT/SmallVector.h>
#include <vector>

LLD_HAS_DRIVER(wasm)
using namespace llvm;

static int fail(const Twine &msg) { errs() << "irc: " << msg << "\n"; return 1; }

static bool containsFP80(Type *type, SmallPtrSetImpl<Type *> &visited) {
  if (type->isX86_FP80Ty()) return true;
  if (!visited.insert(type).second) return false;
  if (auto *function = dyn_cast<FunctionType>(type)) {
    if (containsFP80(function->getReturnType(), visited)) return true;
    for (Type *param : function->params())
      if (containsFP80(param, visited)) return true;
  } else if (auto *array = dyn_cast<ArrayType>(type)) {
    return containsFP80(array->getElementType(), visited);
  } else if (auto *vector = dyn_cast<VectorType>(type)) {
    return containsFP80(vector->getElementType(), visited);
  } else if (auto *structure = dyn_cast<StructType>(type)) {
    if (!structure->isOpaque())
      for (Type *element : structure->elements())
        if (containsFP80(element, visited)) return true;
  }
  return false;
}

class FP80TypeRemapper final : public ValueMapTypeRemapper {
  LLVMContext &ctx;
  const DataLayout &layout;
  DenseMap<Type *, Type *> mapped;

public:
  FP80TypeRemapper(LLVMContext &context, const DataLayout &dataLayout)
      : ctx(context), layout(dataLayout) {}

  Type *remapStorageType(Type *source) {
    if (source->isX86_FP80Ty())
      return FixedVectorType::get(Type::getInt64Ty(ctx), 2);
    if (auto *array = dyn_cast<ArrayType>(source))
      return ArrayType::get(remapStorageType(array->getElementType()),
                            array->getNumElements());
    if (auto *structure = dyn_cast<StructType>(source))
      return remapType(structure);
    return remapType(source);
  }

  Type *remapType(Type *source) override {
    auto found = mapped.find(source);
    if (found != mapped.end()) return found->second;
    if (source->isX86_FP80Ty()) return Type::getDoubleTy(ctx);
    if (auto *function = dyn_cast<FunctionType>(source)) {
      SmallVector<Type *, 8> params;
      for (Type *param : function->params()) params.push_back(remapType(param));
      Type *result = FunctionType::get(remapType(function->getReturnType()), params,
                                       function->isVarArg());
      mapped[source] = result;
      return result;
    }
    if (auto *array = dyn_cast<ArrayType>(source)) {
      Type *result = ArrayType::get(remapStorageType(array->getElementType()),
                                    array->getNumElements());
      mapped[source] = result;
      return result;
    }
    if (auto *vector = dyn_cast<VectorType>(source)) {
      Type *result = VectorType::get(remapType(vector->getElementType()),
                                     vector->getElementCount());
      mapped[source] = result;
      return result;
    }
    if (auto *structure = dyn_cast<StructType>(source)) {
      SmallPtrSet<Type *, 8> visited;
      if (!containsFP80(structure, visited)) return source;
      std::string name = structure->hasName()
          ? (structure->getName() + ".fp80").str() : std::string();
      StructType *result = name.empty() ? StructType::create(ctx)
                                        : StructType::create(ctx, name);
      mapped[source] = result;
      if (!structure->isOpaque()) {
        SmallVector<Type *, 8> elements;
        const StructLayout *sourceLayout = layout.getStructLayout(structure);
        for (unsigned i = 0; i < structure->getNumElements(); ++i) {
          Type *element = remapStorageType(structure->getElementType(i));
          uint64_t start = sourceLayout->getElementOffset(i);
          uint64_t end = i + 1 == structure->getNumElements()
              ? sourceLayout->getSizeInBytes()
              : sourceLayout->getElementOffset(i + 1);
          uint64_t elementSize = layout.getTypeAllocSize(element).getFixedValue();
          if (elementSize > end - start)
            report_fatal_error("fp80 storage mapping changed a struct field size");
          uint64_t padding = end - start - elementSize;
          if (padding) {
            Type *paddingType = ArrayType::get(Type::getInt8Ty(ctx), padding);
            element = StructType::get(ctx, {element, paddingType}, true);
          }
          elements.push_back(element);
        }
        result->setBody(elements, true);
      }
      return result;
    }
    return source;
  }
};

static Function *makeFP80ToDouble(Module &module) {
  LLVMContext &ctx = module.getContext();
  Type *i80 = Type::getIntNTy(ctx, 80);
  Type *i64 = Type::getInt64Ty(ctx);
  Type *i16 = Type::getInt16Ty(ctx);
  Type *i32 = Type::getInt32Ty(ctx);
  Type *f64 = Type::getDoubleTy(ctx);
  auto *type = FunctionType::get(f64, {i80}, false);
  auto *function = Function::Create(type, GlobalValue::InternalLinkage,
                                    "__irc_fp80_to_f64", module);
  auto *entry = BasicBlock::Create(ctx, "entry", function);
  IRBuilder<> builder(entry);
  Value *bits = function->getArg(0);
  Value *sign = builder.CreateTrunc(builder.CreateLShr(bits, 79), Type::getInt1Ty(ctx));
  Value *exponent = builder.CreateTrunc(builder.CreateLShr(bits, 64), i16);
  Value *significand = builder.CreateTrunc(bits, i64);
  Value *adjustedExponent = builder.CreateSelect(
      builder.CreateICmpEQ(exponent, ConstantInt::get(i16, 0)),
      ConstantInt::get(i16, 1), exponent);
  Value *scale = builder.CreateSExt(
      builder.CreateSub(builder.CreateZExt(adjustedExponent, i32),
                        ConstantInt::get(i32, 16446)), i32);
  Value *significandAsDouble = builder.CreateUIToFP(significand, f64);
  Function *ldexp = Intrinsic::getOrInsertDeclaration(
      &module, Intrinsic::ldexp, f64, {f64, i32});
  Value *finite = builder.CreateCall(ldexp, {significandAsDouble, scale});
  Value *negative = builder.CreateFNeg(finite);
  finite = builder.CreateSelect(sign, negative, finite);
  Value *isSpecial = builder.CreateICmpEQ(exponent, ConstantInt::get(i16, 0x7fff));
  Value *isInfinity = builder.CreateAnd(
      isSpecial, builder.CreateICmpEQ(significand, ConstantInt::get(i64, 1ULL << 63)));
  Value *infinity = ConstantFP::getInfinity(f64);
  Value *nan = ConstantFP::getNaN(f64);
  Value *special = builder.CreateSelect(isInfinity, infinity, nan);
  special = builder.CreateSelect(sign, builder.CreateFNeg(special), special);
  builder.CreateRet(builder.CreateSelect(isSpecial, special, finite));
  return function;
}

static Function *makeDoubleToFP80(Module &module) {
  LLVMContext &ctx = module.getContext();
  Type *i80 = Type::getIntNTy(ctx, 80);
  Type *i64 = Type::getInt64Ty(ctx);
  Type *f64 = Type::getDoubleTy(ctx);
  auto *type = FunctionType::get(i80, {f64}, false);
  auto *function = Function::Create(type, GlobalValue::InternalLinkage,
                                    "__irc_f64_to_fp80", module);
  auto *entry = BasicBlock::Create(ctx, "entry", function);
  IRBuilder<> builder(entry);
  Value *bits = builder.CreateBitCast(function->getArg(0), i64);
  Value *sign = builder.CreateLShr(bits, 63);
  Value *exponent = builder.CreateAnd(builder.CreateLShr(bits, 52),
                                      ConstantInt::get(i64, 0x7ff));
  Value *fraction = builder.CreateAnd(bits, ConstantInt::get(i64, (1ULL << 52) - 1));
  Value *isZeroExponent = builder.CreateICmpEQ(exponent, ConstantInt::get(i64, 0));
  Value *isSpecialExponent = builder.CreateICmpEQ(exponent, ConstantInt::get(i64, 0x7ff));
  Value *hasFraction = builder.CreateICmpNE(fraction, ConstantInt::get(i64, 0));

  Value *normalSignificand = builder.CreateShl(
      builder.CreateOr(fraction, ConstantInt::get(i64, 1ULL << 52)), 11);
  Function *ctlz = Intrinsic::getOrInsertDeclaration(
      &module, Intrinsic::ctlz, i64, {i64, Type::getInt1Ty(ctx)});
  Value *leadingZeros = builder.CreateCall(
      ctlz, {fraction, ConstantInt::getFalse(ctx)});
  Value *subnormalSignificand = builder.CreateShl(fraction, leadingZeros);
  Value *subnormalExponent = builder.CreateSub(
      ConstantInt::get(i64, 15372), leadingZeros);
  Value *normalExponent = builder.CreateAdd(exponent, ConstantInt::get(i64, 15360));
  Value *encodedExponent = builder.CreateSelect(
      isSpecialExponent, ConstantInt::get(i64, 0x7fff),
      builder.CreateSelect(isZeroExponent,
          builder.CreateSelect(hasFraction, subnormalExponent,
                               ConstantInt::get(i64, 0)),
          normalExponent));
  Value *encodedSignificand = builder.CreateSelect(
      isSpecialExponent,
      builder.CreateOr(ConstantInt::get(i64, 1ULL << 63),
                       builder.CreateShl(fraction, 11)),
      builder.CreateSelect(isZeroExponent,
          builder.CreateSelect(hasFraction, subnormalSignificand,
                               ConstantInt::get(i64, 0)),
          normalSignificand));
  Value *result = builder.CreateOr(
      builder.CreateOr(builder.CreateZExt(encodedSignificand, i80),
                       builder.CreateShl(builder.CreateZExt(encodedExponent, i80), 64)),
      builder.CreateShl(builder.CreateZExt(sign, i80), 79));
  builder.CreateRet(result);
  return function;
}

static void mapFP80Constants(Value *value, ValueToValueMapTy &values,
                            SmallPtrSetImpl<Constant *> &visited) {
  auto *constant = dyn_cast<Constant>(value);
  if (!constant || !visited.insert(constant).second) return;
  if (auto *floating = dyn_cast<ConstantFP>(constant)) {
    if (floating->getType()->isX86_FP80Ty()) {
      APFloat converted = floating->getValueAPF();
      bool losesInfo;
      converted.convert(APFloat::IEEEdouble(), APFloat::rmNearestTiesToEven,
                        &losesInfo);
      values[constant] = ConstantFP::get(
          Type::getDoubleTy(value->getContext()), converted);
      return;
    }
  }
  if (auto *sequence = dyn_cast<ConstantDataSequential>(constant))
    for (unsigned i = 0; i < sequence->getNumElements(); ++i)
      mapFP80Constants(sequence->getElementAsConstant(i), values, visited);
  for (Value *operand : constant->operands())
    mapFP80Constants(operand, values, visited);
}

static bool lowerFP80(Module &module) {
  SmallPtrSet<Type *, 32> visited;
  bool needsLowering = false;
  for (GlobalValue &value : module.global_values())
    needsLowering |= containsFP80(value.getValueType(), visited);
  for (Function &function : module)
    for (BasicBlock &block : function)
      for (Instruction &instruction : block) {
        needsLowering |= containsFP80(instruction.getType(), visited);
        for (Value *operand : instruction.operands())
          needsLowering |= containsFP80(operand->getType(), visited);
      }
  if (!needsLowering) return false;
  LLVMContext &ctx = module.getContext();
  FP80TypeRemapper types(ctx, module.getDataLayout());
  ValueToValueMapTy values;
  std::vector<std::pair<Function *, Function *>> functions;
  std::vector<std::pair<GlobalVariable *, GlobalVariable *>> globals;
  std::vector<std::pair<GlobalAlias *, GlobalAlias *>> aliases;
  std::vector<std::pair<GlobalIFunc *, GlobalIFunc *>> ifuncs;
  std::vector<Function *> replacedFunctions;
  std::vector<Function *> sourceFunctions;
  std::vector<GlobalVariable *> sourceGlobals;
  std::vector<GlobalAlias *> sourceAliases;
  std::vector<GlobalIFunc *> sourceIFuncs;
  for (Function &source : module) sourceFunctions.push_back(&source);
  for (GlobalVariable &source : module.globals()) sourceGlobals.push_back(&source);
  for (GlobalAlias &source : module.aliases()) sourceAliases.push_back(&source);
  for (GlobalIFunc &source : module.ifuncs()) sourceIFuncs.push_back(&source);

  for (Function *source : sourceFunctions) {
    std::string name = source->getName().str();
    const std::string fp80Suffix = ".f80";
    const bool fp80Intrinsic = name.size() >= fp80Suffix.size() &&
        name.compare(name.size() - fp80Suffix.size(), fp80Suffix.size(),
                     fp80Suffix) == 0;
    if (fp80Intrinsic)
      name.replace(name.size() - fp80Suffix.size(), fp80Suffix.size(), ".f64");
    SmallPtrSet<Type *, 8> visitedTypes;
    const bool signatureHasFP80 =
        containsFP80(source->getFunctionType(), visitedTypes);
    if (source->isDeclaration() && !signatureHasFP80) {
      values[source] = source;
      continue;
    }
    if (source->isDeclaration() && fp80Intrinsic) {
      Function *existing = module.getFunction(name);
      Type *mappedType = types.remapType(source->getFunctionType());
      if (existing && existing->getFunctionType() == mappedType) {
        source->setName(source->getName() + ".fp80.original");
        values[source] = existing;
        replacedFunctions.push_back(source);
        continue;
      }
    }
    source->setName(name + ".fp80.original");
    auto *target = Function::Create(
        cast<FunctionType>(types.remapType(source->getFunctionType())),
        source->getLinkage(), source->getAddressSpace(), name, &module);
    target->copyAttributesFrom(source);
    target->setVisibility(source->getVisibility());
    target->setDLLStorageClass(source->getDLLStorageClass());
    target->setDSOLocal(source->isDSOLocal());
    target->setCallingConv(source->getCallingConv());
    values[source] = target;
    functions.emplace_back(source, target);
    replacedFunctions.push_back(source);
  }
  for (GlobalVariable *source : sourceGlobals) {
    std::string name = source->getName().str();
    source->setName(name + ".fp80.original");
    auto *target = new GlobalVariable(
        module, types.remapType(source->getValueType()), source->isConstant(),
        source->getLinkage(), nullptr, name, nullptr, source->getThreadLocalMode(),
        source->getAddressSpace(), source->isExternallyInitialized());
    target->copyAttributesFrom(source);
    values[source] = target;
    globals.emplace_back(source, target);
  }
  for (GlobalAlias *source : sourceAliases) {
    std::string name = source->getName().str();
    source->setName(name + ".fp80.original");
    auto *target = GlobalAlias::create(
        types.remapType(source->getValueType()), source->getAddressSpace(),
        source->getLinkage(), name, &module);
    target->copyAttributesFrom(source);
    values[source] = target;
    aliases.emplace_back(source, target);
  }
  for (GlobalIFunc *source : sourceIFuncs) {
    std::string name = source->getName().str();
    source->setName(name + ".fp80.original");
    auto *target = GlobalIFunc::create(
        types.remapType(source->getValueType()), source->getAddressSpace(),
        source->getLinkage(), name, nullptr, &module);
    target->copyAttributesFrom(source);
    values[source] = target;
    ifuncs.emplace_back(source, target);
  }
  SmallPtrSet<Constant *, 32> mappedConstants;
  for (GlobalVariable *source : sourceGlobals)
    if (source->hasInitializer())
      mapFP80Constants(source->getInitializer(), values, mappedConstants);
  for (GlobalAlias *source : sourceAliases)
    mapFP80Constants(source->getAliasee(), values, mappedConstants);
  for (GlobalIFunc *source : sourceIFuncs)
    mapFP80Constants(source->getResolver(), values, mappedConstants);
  for (Function *source : sourceFunctions)
    for (BasicBlock &block : *source)
      for (Instruction &instruction : block)
        for (Value *operand : instruction.operands())
          mapFP80Constants(operand, values, mappedConstants);

  for (auto [source, target] : globals)
    if (source->hasInitializer())
      target->setInitializer(cast<Constant>(
          MapValue(source->getInitializer(), values, RF_None, &types)));
  for (auto [source, target] : aliases)
    target->setAliasee(cast<Constant>(
        MapValue(source->getAliasee(), values, RF_None, &types)));
  for (auto [source, target] : ifuncs)
    target->setResolver(cast<Constant>(
        MapValue(source->getResolver(), values, RF_None, &types)));

  for (auto [source, target] : functions) {
    CloneFunctionAttributesInto(target, source, values, true, &types);
    auto targetArg = target->arg_begin();
    for (Argument &argument : source->args()) {
      targetArg->setName(argument.getName());
      values[&argument] = &*targetArg++;
    }
    if (!source->isDeclaration()) {
      SmallVector<ReturnInst *, 8> returns;
      CloneFunctionInto(target, source, values,
                        CloneFunctionChangeType::GlobalChanges, returns,
                        ".fp80", nullptr, &types);
    }
  }
  Function *toDouble = makeFP80ToDouble(module);
  Function *toFP80 = makeDoubleToFP80(module);
  for (auto [source, target] : functions)
    for (BasicBlock &block : *source)
      for (Instruction &instruction : block) {
        if (auto *allocation = dyn_cast<AllocaInst>(&instruction)) {
          SmallPtrSet<Type *, 8> visitedTypes;
          if (!containsFP80(allocation->getAllocatedType(), visitedTypes)) continue;
          auto *lowered = dyn_cast_or_null<AllocaInst>(values.lookup(allocation));
          if (!lowered) continue;
          IRBuilder<> builder(lowered);
          auto *storage = builder.CreateAlloca(
              types.remapStorageType(allocation->getAllocatedType()),
              lowered->getArraySize(), lowered->getName() + ".storage");
          storage->setAlignment(lowered->getAlign());
          lowered->replaceAllUsesWith(storage);
          lowered->eraseFromParent();
        } else if (auto *load = dyn_cast<LoadInst>(&instruction)) {
          if (!load->getType()->isX86_FP80Ty()) continue;
          auto *lowered = dyn_cast_or_null<LoadInst>(values.lookup(load));
          if (!lowered) continue;
          IRBuilder<> builder(lowered);
          auto *bits = builder.CreateLoad(Type::getIntNTy(ctx, 80),
                                          lowered->getPointerOperand(),
                                          lowered->getName() + ".bits");
          bits->setAlignment(lowered->getAlign());
          Value *number = builder.CreateCall(toDouble, {bits});
          lowered->replaceAllUsesWith(number);
          lowered->eraseFromParent();
        } else if (auto *store = dyn_cast<StoreInst>(&instruction)) {
          if (!store->getValueOperand()->getType()->isX86_FP80Ty()) continue;
          auto *lowered = dyn_cast_or_null<StoreInst>(values.lookup(store));
          if (!lowered) continue;
          IRBuilder<> builder(lowered);
          Value *bits = builder.CreateCall(toFP80, {lowered->getValueOperand()});
          auto *encoded = builder.CreateStore(bits, lowered->getPointerOperand());
          encoded->setAlignment(lowered->getAlign());
          lowered->eraseFromParent();
        }
      }
  for (auto [source, target] : functions) {
    for (BasicBlock &block : *target)
      for (auto instruction = block.begin(); instruction != block.end();) {
        Instruction &current = *instruction++;
        auto *conversion = dyn_cast<CastInst>(&current);
        if (!conversion) continue;
        Value *replacement = nullptr;
        if (conversion->getOpcode() == Instruction::BitCast &&
            conversion->getSrcTy()->isIntegerTy(80) &&
            conversion->getDestTy()->isDoubleTy())
          replacement = IRBuilder<>(&current).CreateCall(
              toDouble, {conversion->getOperand(0)});
        else if (conversion->getOpcode() == Instruction::BitCast &&
                 conversion->getSrcTy()->isDoubleTy() &&
                 conversion->getDestTy()->isIntegerTy(80))
          replacement = IRBuilder<>(&current).CreateCall(
              toFP80, {conversion->getOperand(0)});
        if (replacement) {
          conversion->replaceAllUsesWith(replacement);
          conversion->eraseFromParent();
        }
      }
  }
  for (auto [source, target] : functions)
    for (BasicBlock &block : *target)
      for (auto instruction = block.begin(); instruction != block.end();) {
        Instruction &current = *instruction++;
        if (auto *conversion = dyn_cast<CastInst>(&current))
          if (conversion->getSrcTy() == conversion->getDestTy()) {
            conversion->replaceAllUsesWith(conversion->getOperand(0));
            conversion->eraseFromParent();
          }
      }
  for (Function *source : replacedFunctions) source->dropAllReferences();
  for (auto [source, target] : globals) source->dropAllReferences();
  for (auto [source, target] : aliases) source->dropAllReferences();
  for (auto [source, target] : ifuncs) source->dropAllReferences();
  for (Function *source : replacedFunctions) source->eraseFromParent();
  for (auto [source, target] : globals) source->eraseFromParent();
  for (auto [source, target] : aliases) source->eraseFromParent();
  for (auto [source, target] : ifuncs) source->eraseFromParent();
  return true;
}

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
  lowerFP80(*mod);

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
