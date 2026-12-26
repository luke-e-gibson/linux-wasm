// Native C++ port of scripts/bake-precache.mjs.
//
// Bakes precompiled WebAssembly bundles for every x86-64 ELF binary in a
// rootfs. It uses the native Remill lifter and LLVM WebAssembly backend
// directly, and runs one forked worker process per compilation thread so
// LLVM/LLD state stays isolated and compilation runs in parallel.

#include <algorithm>
#include <array>
#include <cerrno>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <exception>
#include <fcntl.h>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <poll.h>
#include <set>
#include <sstream>
#include <stdexcept>
#include <signal.h>
#include <string>
#include <string_view>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

#include <llvm/ADT/APFloat.h>
#include <llvm/ADT/DenseMap.h>
#include <llvm/ADT/SmallPtrSet.h>
#include <llvm/ADT/SmallVector.h>
#include <llvm/AsmParser/Parser.h>
#include <llvm/IR/GlobalAlias.h>
#include <llvm/IR/GlobalIFunc.h>
#include <llvm/IR/GlobalVariable.h>
#include <llvm/IR/IRBuilder.h>
#include <llvm/IR/IntrinsicInst.h>
#include <llvm/IR/Intrinsics.h>
#include <llvm/IR/LLVMContext.h>
#include <llvm/IR/LegacyPassManager.h>
#include <llvm/IR/Module.h>
#include <llvm/IR/Verifier.h>
#include <llvm/MC/TargetRegistry.h>
#include <llvm/Passes/PassBuilder.h>
#include <llvm/Support/ErrorHandling.h>
#include <llvm/Support/FileSystem.h>
#include <llvm/Support/SourceMgr.h>
#include <llvm/Support/TargetSelect.h>
#include <llvm/Support/raw_ostream.h>
#include <llvm/Target/TargetMachine.h>
#include <llvm/Transforms/Utils/Cloning.h>
#include <llvm/Transforms/Utils/ValueMapper.h>

#include <glog/logging.h>
#include <remill/Arch/Arch.h>
#include <remill/Arch/Instruction.h>
#include <remill/Arch/Name.h>
#include <remill/BC/ABI.h>
#include <remill/BC/IntrinsicTable.h>
#include <remill/BC/Lifter.h>
#include <remill/BC/Optimizer.h>
#include <remill/BC/TraceLifter.h>
#include <remill/BC/Util.h>
#include <remill/OS/OS.h>

namespace fs = std::filesystem;
using namespace llvm;

static constexpr uint64_t SLOT = 65536;
static constexpr uint64_t MAX_WASM32_BYTES = 0x100000000ULL;
static constexpr const char *TOOLCHAIN_VERSION =
    "remill-22.1.8-66c488c9911f-irc-v2";
static constexpr std::array<uint8_t, 8> BUNDLE_MAGIC = {
    'L', 'W', 'P', 'C', 'A', 'C', 'H', 'E'};

// ---------------------------------------------------------------------------
// SHA-256
// ---------------------------------------------------------------------------

class Sha256 {
 public:
  Sha256() { reset(); }

  void reset() {
    state_[0] = 0x6a09e667;
    state_[1] = 0xbb67ae85;
    state_[2] = 0x3c6ef372;
    state_[3] = 0xa54ff53a;
    state_[4] = 0x510e527f;
    state_[5] = 0x9b05688c;
    state_[6] = 0x1f83d9ab;
    state_[7] = 0x5be0cd19;
    bitLength_ = 0;
    bufferLength_ = 0;
  }

  void update(const uint8_t *data, size_t length) {
    bitLength_ += static_cast<uint64_t>(length) * 8;
    while (length > 0) {
      const size_t take = std::min(length, sizeof(buffer_) - bufferLength_);
      std::memcpy(buffer_ + bufferLength_, data, take);
      bufferLength_ += take;
      data += take;
      length -= take;
      if (bufferLength_ == sizeof(buffer_)) {
        transform(buffer_);
        bufferLength_ = 0;
      }
    }
  }

  void update(const std::vector<uint8_t> &data) {
    update(data.data(), data.size());
  }

  void update(std::string_view data) {
    update(reinterpret_cast<const uint8_t *>(data.data()), data.size());
  }

  std::array<uint8_t, 32> finish() {
    const uint64_t bitLen = bitLength_;
    const uint8_t one = 0x80;
    update(&one, 1);
    const uint8_t zero = 0;
    while (bufferLength_ != 56) update(&zero, 1);
    uint8_t lengthBytes[8];
    for (int i = 0; i < 8; i++)
      lengthBytes[7 - i] = static_cast<uint8_t>(bitLen >> (i * 8));
    update(lengthBytes, 8);
    std::array<uint8_t, 32> digest{};
    for (int i = 0; i < 8; i++) {
      digest[i * 4] = static_cast<uint8_t>(state_[i] >> 24);
      digest[i * 4 + 1] = static_cast<uint8_t>(state_[i] >> 16);
      digest[i * 4 + 2] = static_cast<uint8_t>(state_[i] >> 8);
      digest[i * 4 + 3] = static_cast<uint8_t>(state_[i]);
    }
    return digest;
  }

 private:
  static uint32_t rotr(uint32_t x, uint32_t n) {
    return (x >> n) | (x << (32 - n));
  }

  void transform(const uint8_t block[64]) {
    static constexpr uint32_t k[64] = {
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b,
        0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
        0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7,
        0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
        0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152,
        0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
        0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
        0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
        0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
        0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
        0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};
    uint32_t w[64];
    for (int i = 0; i < 16; i++) {
      w[i] = (static_cast<uint32_t>(block[i * 4]) << 24) |
             (static_cast<uint32_t>(block[i * 4 + 1]) << 16) |
             (static_cast<uint32_t>(block[i * 4 + 2]) << 8) |
             static_cast<uint32_t>(block[i * 4 + 3]);
    }
    for (int i = 16; i < 64; i++) {
      const uint32_t s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
      const uint32_t s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = state_[0], b = state_[1], c = state_[2], d = state_[3];
    uint32_t e = state_[4], f = state_[5], g = state_[6], h = state_[7];
    for (int i = 0; i < 64; i++) {
      const uint32_t s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const uint32_t ch = (e & f) ^ (~e & g);
      const uint32_t temp1 = h + s1 + ch + k[i] + w[i];
      const uint32_t s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
      const uint32_t temp2 = s0 + maj;
      h = g;
      g = f;
      f = e;
      e = d + temp1;
      d = c;
      c = b;
      b = a;
      a = temp1 + temp2;
    }
    state_[0] += a;
    state_[1] += b;
    state_[2] += c;
    state_[3] += d;
    state_[4] += e;
    state_[5] += f;
    state_[6] += g;
    state_[7] += h;
  }

  uint32_t state_[8];
  uint64_t bitLength_ = 0;
  uint8_t buffer_[64]{};
  size_t bufferLength_ = 0;
};

static std::string sha256Hex(const uint8_t *data, size_t length) {
  Sha256 hash;
  hash.update(data, length);
  const auto digest = hash.finish();
  static constexpr char hex[] = "0123456789abcdef";
  std::string out;
  out.reserve(64);
  for (uint8_t byte : digest) {
    out.push_back(hex[byte >> 4]);
    out.push_back(hex[byte & 15]);
  }
  return out;
}

static std::string sha256Hex(const std::vector<uint8_t> &data) {
  return sha256Hex(data.data(), data.size());
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

static std::string lowerHex(uint64_t value) {
  std::ostringstream out;
  out << std::hex << std::nouppercase << value;
  return out.str();
}

static std::vector<uint8_t> readFileBytes(const fs::path &path) {
  std::ifstream in(path, std::ios::binary);
  if (!in) throw std::runtime_error("cannot open " + path.string());
  in.seekg(0, std::ios::end);
  const std::streamoff size = in.tellg();
  if (size < 0) throw std::runtime_error("cannot read " + path.string());
  in.seekg(0, std::ios::beg);
  std::vector<uint8_t> data(static_cast<size_t>(size));
  if (size > 0 && !in.read(reinterpret_cast<char *>(data.data()), size))
    throw std::runtime_error("cannot read " + path.string());
  return data;
}

static fs::path absoluteNormalized(const fs::path &path) {
  std::error_code ec;
  fs::path result = fs::absolute(path, ec);
  if (ec) result = path;
  result = result.lexically_normal();
  std::string text = result.string();
  while (text.size() > 1 && text.back() == '/') text.pop_back();
  return fs::path(text);
}

static fs::path joinRelative(const fs::path &root, const std::string &rel) {
  fs::path out = root;
  size_t start = 0;
  while (start <= rel.size()) {
    const size_t slash = rel.find('/', start);
    const std::string part =
        rel.substr(start, slash == std::string::npos ? std::string::npos : slash - start);
    if (!part.empty()) out /= part;
    if (slash == std::string::npos) break;
    start = slash + 1;
  }
  return out;
}

static bool pathIsInsideOrEqual(const fs::path &child, const fs::path &parent) {
  std::string c = absoluteNormalized(child).string();
  std::string p = absoluteNormalized(parent).string();
  if (c == p) return true;
  if (p == "/") return c.size() > 1 && c[0] == '/';
  return c.size() > p.size() && c.compare(0, p.size(), p) == 0 &&
         c[p.size()] == '/';
}

static void appendJsonString(std::string &out, std::string_view text) {
  static constexpr char hex[] = "0123456789abcdef";
  out.push_back('"');
  for (unsigned char c : text) {
    switch (c) {
      case '"':
        out += "\\\"";
        break;
      case '\\':
        out += "\\\\";
        break;
      case '\b':
        out += "\\b";
        break;
      case '\f':
        out += "\\f";
        break;
      case '\n':
        out += "\\n";
        break;
      case '\r':
        out += "\\r";
        break;
      case '\t':
        out += "\\t";
        break;
      default:
        if (c < 0x20) {
          out += "\\u00";
          out.push_back(hex[c >> 4]);
          out.push_back(hex[c & 15]);
        } else {
          out.push_back(static_cast<char>(c));
        }
    }
  }
  out.push_back('"');
}

static std::string jsonQuote(std::string_view text) {
  std::string out;
  appendJsonString(out, text);
  return out;
}

static bool debugEnabled() {
  static const bool enabled = [] {
    const char *value = std::getenv("PRECACHE_DEBUG");
    return value && *value;
  }();
  return enabled;
}

static void debugLog(const std::string &message) {
  if (debugEnabled()) std::cerr << "[debug] " << message << std::endl;
}

// ---------------------------------------------------------------------------
// ELF parsing and function discovery
// ---------------------------------------------------------------------------

class ByteReader {
 public:
  explicit ByteReader(const std::vector<uint8_t> &bytes) : bytes_(bytes) {}

  size_t size() const { return bytes_.size(); }

  void require(uint64_t offset, uint64_t length) const {
    if (offset > bytes_.size() || length > bytes_.size() - offset)
      throw std::runtime_error("ELF read out of bounds");
  }

  uint8_t u8(uint64_t offset) const {
    require(offset, 1);
    return bytes_[static_cast<size_t>(offset)];
  }

  uint16_t u16(uint64_t offset) const {
    require(offset, 2);
    return static_cast<uint16_t>(bytes_[static_cast<size_t>(offset)]) |
           (static_cast<uint16_t>(bytes_[static_cast<size_t>(offset + 1)]) << 8);
  }

  uint32_t u32(uint64_t offset) const {
    require(offset, 4);
    uint32_t value = 0;
    for (int i = 0; i < 4; i++)
      value |= static_cast<uint32_t>(bytes_[static_cast<size_t>(offset + i)]) << (i * 8);
    return value;
  }

  uint64_t u64(uint64_t offset) const {
    require(offset, 8);
    uint64_t value = 0;
    for (int i = 0; i < 8; i++)
      value |= static_cast<uint64_t>(bytes_[static_cast<size_t>(offset + i)]) << (i * 8);
    return value;
  }

  int16_t i16(uint64_t offset) const { return static_cast<int16_t>(u16(offset)); }
  int32_t i32(uint64_t offset) const { return static_cast<int32_t>(u32(offset)); }
  int64_t i64(uint64_t offset) const { return static_cast<int64_t>(u64(offset)); }

  std::string cString(uint64_t offset) const {
    std::string out;
    uint64_t pos = offset;
    while (true) {
      const uint8_t byte = u8(pos++);
      if (byte == 0) break;
      out.push_back(static_cast<char>(byte));
      if (out.size() > (1u << 20)) throw std::runtime_error("string too long");
    }
    return out;
  }

 private:
  const std::vector<uint8_t> &bytes_;
};

struct ElfCode {
  uint64_t addr = 0;
  std::vector<uint8_t> bytes;
};

struct ElfImage {
  uint64_t entry = 0;
  uint64_t elfType = 0;
  ElfCode code;
};

static ElfImage loadElf(const std::vector<uint8_t> &bytes) {
  ByteReader v(bytes);
  if (bytes.size() < 64 || v.u32(0) != 0x464c457f || v.u8(4) != 2 ||
      v.u16(18) != 62)
    throw std::runtime_error("not an x86-64 ELF");
  const uint16_t elfType = v.u16(16);
  if (elfType != 2 && elfType != 3)
    throw std::runtime_error("unsupported ELF type " + std::to_string(elfType) +
                             " (need ET_EXEC or ET_DYN)");
  ElfImage image;
  image.elfType = elfType;
  image.entry = v.u64(24);
  const uint64_t phoff = v.u64(32);
  const uint16_t phentsize = v.u16(54);
  const uint16_t phnum = v.u16(56);
  bool foundCode = false;
  for (uint16_t i = 0; i < phnum; i++) {
    const uint64_t p = phoff + static_cast<uint64_t>(i) * phentsize;
    const uint32_t type = v.u32(p);
    if (type != 1) continue;  // PT_LOAD
    const uint32_t flags = v.u32(p + 4);
    const uint64_t offset = v.u64(p + 8);
    const uint64_t addr = v.u64(p + 16);
    const uint64_t fileSize = v.u64(p + 32);
    if (offset > bytes.size() || fileSize > bytes.size() - offset)
      throw std::runtime_error("ELF segment " + std::to_string(i) +
                               " extends past the end of the file");
    if ((flags & 1) && !foundCode) {  // PF_X
      image.code.addr = addr;
      image.code.bytes.assign(bytes.begin() + static_cast<ptrdiff_t>(offset),
                              bytes.begin() + static_cast<ptrdiff_t>(offset + fileSize));
      foundCode = true;
    }
  }
  if (!foundCode) throw std::runtime_error("ELF has no executable segment");
  return image;
}

struct FunctionRange {
  uint64_t start = 0;
  uint64_t end = 0;
  std::string name;
  std::string source;
};

struct Symbols {
  std::map<uint64_t, std::string> names;
  std::vector<FunctionRange> ranges;
};

static Symbols parseSymbols(const std::vector<uint8_t> &bytes) {
  ByteReader v(bytes);
  if (bytes.size() < 64) throw std::runtime_error("not an ELF");
  const uint64_t shoff = v.u64(40);
  const uint16_t shentsize = v.u16(58);
  const uint16_t shnum = v.u16(60);
  Symbols result;
  auto section = [&](uint16_t index) -> uint64_t {
    return shoff + static_cast<uint64_t>(index) * shentsize;
  };
  for (uint16_t i = 0; i < shnum; i++) {
    const uint64_t s = section(i);
    const uint32_t sectionType = v.u32(s + 4);
    if (sectionType != 2 && sectionType != 11) continue;  // SYMTAB, DYNSYM
    const uint64_t link = v.u32(s + 40);
    const uint64_t strings = v.u64(section(static_cast<uint16_t>(link)) + 24);
    const uint64_t offset = v.u64(s + 24);
    const uint64_t size = v.u64(s + 32);
    std::string currentFile;
    for (uint64_t p = offset; p < offset + size; p += 24) {
      const uint8_t info = v.u8(p + 4);
      const uint8_t type = info & 15;
      if (type != 2 && type != 4) continue;  // STT_FUNC, STT_FILE
      const std::string name = v.cString(strings + v.u32(p));
      if (type == 4) {
        currentFile = name;
        continue;
      }
      const uint64_t start = v.u64(p + 8);
      const uint64_t symbolSize = v.u64(p + 16);
      result.names[start] = name;
      const std::string source = ((info >> 4) == 0 && !currentFile.empty())
                                     ? currentFile
                                     : std::string();
      if (symbolSize > 0) {
        bool duplicate = false;
        for (const auto &range : result.ranges) {
          if (range.start == start && range.end == start + symbolSize) {
            duplicate = true;
            break;
          }
        }
        if (!duplicate) {
          result.ranges.push_back({start, start + symbolSize, name, source});
        }
      }
    }
  }
  std::sort(result.ranges.begin(), result.ranges.end(),
            [](const FunctionRange &a, const FunctionRange &b) {
              return a.start < b.start;
            });
  return result;
}

struct EhPointer {
  uint64_t value = 0;
  uint64_t next = 0;
};

static std::optional<EhPointer> decodeEhPointer(const ByteReader &v, uint64_t offset,
                                                uint8_t encoding, uint64_t base) {
  const uint8_t format = encoding & 0x0f;
  const uint8_t relative = encoding & 0x70;
  if (format == 0xff) return std::nullopt;
  if (encoding & 0x80) return std::nullopt;
  const uint64_t start = offset;
  uint64_t raw = 0;
  switch (format) {
    case 0x00:
      raw = v.u64(offset);
      offset += 8;
      break;
    case 0x01: {
      raw = 0;
      uint64_t shift = 0;
      while (true) {
        const uint8_t byte = v.u8(offset++);
        if (shift < 64)
          raw |= static_cast<uint64_t>(byte & 0x7f) << shift;
        if (!(byte & 0x80)) break;
        shift += 7;
        if (shift > 70) throw std::runtime_error("uleb too long");
      }
      break;
    }
    case 0x02:
      raw = static_cast<uint64_t>(static_cast<int64_t>(v.i16(offset)));
      offset += 2;
      break;
    case 0x03:
      raw = static_cast<uint64_t>(static_cast<int64_t>(v.i32(offset)));
      offset += 4;
      break;
    case 0x04:
      raw = v.u64(offset);
      offset += 8;
      break;
    case 0x09: {
      raw = 0;
      uint64_t shift = 0;
      uint8_t byte = 0;
      do {
        byte = v.u8(offset++);
        if (shift < 64)
          raw |= static_cast<uint64_t>(byte & 0x7f) << shift;
        shift += 7;
        if (shift > 70) throw std::runtime_error("sleb too long");
      } while (byte & 0x80);
      if ((byte & 0x40) && shift < 64)
        raw |= ~((1ULL << shift) - 1);
      break;
    }
    case 0x0a:
      raw = static_cast<uint64_t>(static_cast<int64_t>(v.i16(offset)));
      offset += 2;
      break;
    case 0x0b:
      raw = static_cast<uint64_t>(static_cast<int64_t>(v.i32(offset)));
      offset += 4;
      break;
    case 0x0c:
      raw = v.u64(offset);
      offset += 8;
      break;
    default:
      return std::nullopt;
  }
  if (relative == 0x10)
    raw += base + start;
  else if (relative == 0x30)
    raw += base;
  else if (relative != 0)
    return std::nullopt;
  return EhPointer{raw, offset};
}

static std::vector<uint64_t> ehFrameFunctionStarts(const std::vector<uint8_t> &bytes) {
  std::vector<uint64_t> result;
  try {
    if (bytes.size() < 64) return result;
    ByteReader v(bytes);
    const uint64_t shoff = v.u64(40);
    const uint16_t shentsize = v.u16(58);
    const uint16_t shnum = v.u16(60);
    const uint16_t shstrndx = v.u16(62);
    if (!shoff || !shentsize || !shnum || shstrndx >= shnum) return result;
    auto section = [&](uint16_t index) -> uint64_t {
      return shoff + static_cast<uint64_t>(index) * shentsize;
    };
    const uint64_t stringOffset = v.u64(section(shstrndx) + 24);
    uint64_t headerOffset = 0;
    uint64_t headerAddress = 0;
    uint64_t headerSize = 0;
    bool found = false;
    for (uint16_t i = 0; i < shnum; i++) {
      const uint64_t s = section(i);
      const uint32_t nameOffset = v.u32(s);
      if (v.cString(stringOffset + nameOffset) != ".eh_frame_hdr") continue;
      headerOffset = v.u64(s + 24);
      headerAddress = v.u64(s + 16);
      headerSize = v.u64(s + 32);
      found = true;
      break;
    }
    if (!found || headerSize < 4) return result;
    if (headerOffset > bytes.size() || headerSize > bytes.size() - headerOffset)
      return result;
    const uint64_t end = headerOffset + headerSize;
    if (v.u8(headerOffset) != 1) return result;
    const uint8_t pointerEncoding = v.u8(headerOffset + 1);
    const uint8_t countEncoding = v.u8(headerOffset + 2);
    const uint8_t tableEncoding = v.u8(headerOffset + 3);
    uint64_t cursor = headerOffset + 4;
    if (const auto pointer = decodeEhPointer(v, cursor, pointerEncoding, headerAddress))
      cursor = pointer->next;
    const auto countEntry = decodeEhPointer(v, cursor, countEncoding, headerAddress);
    if (!countEntry) return result;
    cursor = countEntry->next;
    const uint64_t count = countEntry->value;
    if (count > 1000000) return result;
    for (uint64_t index = 0; index < count && cursor < end; index++) {
      const auto initial = decodeEhPointer(v, cursor, tableEncoding, headerAddress);
      if (!initial) break;
      result.push_back(initial->value);
      const auto fde = decodeEhPointer(v, initial->next, tableEncoding, headerAddress);
      if (!fde) break;
      cursor = fde->next;
      if (cursor <= initial->next) break;
    }
  } catch (...) {
    return result;
  }
  return result;
}

static bool inExecutableSegment(const ElfImage &image, uint64_t address) {
  const uint64_t start = image.code.addr;
  const uint64_t size = image.code.bytes.size();
  return address >= start && address - start < size;
}

static std::map<uint64_t, std::string> discoverFunctions(
    const ElfImage &image, const std::vector<uint8_t> &bytes,
    const std::map<uint64_t, std::string> &names) {
  std::map<uint64_t, std::string> functions;
  for (const auto &[address, name] : names) {
    if (!inExecutableSegment(image, address)) continue;
    functions[address] = name.empty() ? ("sub_" + lowerHex(address)) : name;
  }
  const auto unwindStarts = ehFrameFunctionStarts(bytes);
  for (uint64_t address : unwindStarts) {
    if (!inExecutableSegment(image, address) || functions.count(address)) continue;
    functions[address] = "sub_" + lowerHex(address);
  }
  if (unwindStarts.size() < 16 && image.code.bytes.size() >= 5) {
    ByteReader codeReader(image.code.bytes);
    const uint64_t codeLen = image.code.bytes.size();
    for (uint64_t offset = 0; offset + 5 <= codeLen; offset++) {
      if (image.code.bytes[static_cast<size_t>(offset)] != 0xe8) continue;
      const uint64_t target = image.code.addr + offset + 5 +
                              static_cast<uint64_t>(static_cast<int64_t>(
                                  codeReader.i32(offset + 1)));
      if (!inExecutableSegment(image, target) || functions.count(target)) continue;
      functions[target] = "sub_" + lowerHex(target);
    }
  }
  if (image.entry != 0 && inExecutableSegment(image, image.entry) &&
      !functions.count(image.entry)) {
    functions[image.entry] = "entry";
  }
  return functions;
}

// ---------------------------------------------------------------------------
// Rootfs scan
// ---------------------------------------------------------------------------

struct ElfFile {
  std::string relativePath;
  fs::path hostPath;
  uint64_t size = 0;
};

static bool looksLikeElf(const fs::path &hostPath) {
  FILE *file = std::fopen(hostPath.string().c_str(), "rb");
  if (!file) return false;
  uint8_t header[6]{};
  const size_t read = std::fread(header, 1, sizeof(header), file);
  std::fclose(file);
  if (read < 4) return false;
  return header[0] == 0x7f && header[1] == 'E' && header[2] == 'L' &&
         header[3] == 'F' && read >= 6 && header[4] == 2 && header[5] == 1;
}

static std::vector<ElfFile> collectElfFiles(const fs::path &rootDir,
                                            const std::optional<std::string> &only) {
  std::vector<ElfFile> files;
  std::function<void(const std::string &)> walk = [&](const std::string &relDir) {
    const fs::path hostDir = relDir.empty() ? rootDir : joinRelative(rootDir, relDir);
    std::error_code ec;
    std::vector<fs::path> entries;
    for (const auto &entry : fs::directory_iterator(hostDir, ec)) {
      if (ec) break;
      entries.push_back(entry.path());
    }
    if (ec) return;
    std::sort(entries.begin(), entries.end(), [](const fs::path &a, const fs::path &b) {
      return a.filename().string() < b.filename().string();
    });
    for (const fs::path &entryPath : entries) {
      const std::string name = entryPath.filename().string();
      const std::string rel = relDir.empty() ? name : relDir + "/" + name;
      const fs::path hostPath = entryPath;
      std::error_code statusEc;
      const fs::file_status status = fs::symlink_status(hostPath, statusEc);
      if (statusEc) continue;
      if (fs::is_directory(status)) {
        walk(rel);
      } else if (fs::is_regular_file(status)) {
        std::error_code sizeEc;
        const uint64_t size = fs::file_size(hostPath, sizeEc);
        if (sizeEc || size == 0) continue;
        if (only && rel.find(*only) == std::string::npos) continue;
        if (!looksLikeElf(hostPath)) continue;
        files.push_back({rel, hostPath, size});
      }
    }
  };
  walk("");
  return files;
}

// ---------------------------------------------------------------------------
// Native Remill lifting
// ---------------------------------------------------------------------------

struct SimpleTraceManager : remill::TraceManager {
  const remill::Arch *arch = nullptr;
  llvm::Module *module = nullptr;
  std::map<uint64_t, uint8_t> &memory;
  uint64_t entry = 0;
  std::unordered_map<uint64_t, llvm::Function *> traces;

  SimpleTraceManager(const remill::Arch *arch_, llvm::Module *module_,
                     std::map<uint64_t, uint8_t> &memory_, uint64_t entry_)
      : arch(arch_), module(module_), memory(memory_), entry(entry_) {}

  void SetLiftedTraceDefinition(uint64_t addr, llvm::Function *lifted_func) override {
    traces[addr] = lifted_func;
  }

  llvm::Function *GetLiftedTraceDefinition(uint64_t addr) override {
    if (addr == entry) return nullptr;
    const auto name = TraceName(addr);
    llvm::Function *func = module->getFunction(name);
    if (!func) func = arch->DeclareLiftedFunction(name, module);
    return func;
  }

  llvm::Function *GetLiftedTraceDeclaration(uint64_t addr) override {
    return remill::TraceManager::GetLiftedTraceDeclaration(addr);
  }

  bool TryReadExecutableByte(uint64_t addr, uint8_t *byte) override {
    const auto it = memory.find(addr);
    if (it == memory.end()) return false;
    if (byte) *byte = it->second;
    return true;
  }
};

static std::string liftToIR(const fs::path &assetsDir, uint64_t baseAddress,
                            uint64_t entryAddress,
                            const std::vector<uint8_t> &slice) {
  llvm::LLVMContext context;
  auto arch = remill::Arch::Get(context, "linux", "amd64");
  if (!arch) throw std::runtime_error("failed to create amd64 architecture");
  std::unique_ptr<llvm::Module> module(
      remill::LoadArchSemantics(arch.get(), {assetsDir}));
  if (!module) throw std::runtime_error("could not load amd64 semantics");

  std::map<uint64_t, uint8_t> memory;
  for (size_t i = 0; i < slice.size(); i++)
    memory[baseAddress + i] = slice[i];

  SimpleTraceManager manager(arch.get(), module.get(), memory, entryAddress);
  if (!manager.TryReadExecutableByte(entryAddress, nullptr))
    throw std::runtime_error("No executable code at address 0x" +
                             lowerHex(entryAddress));
  remill::IntrinsicTable intrinsics(module.get());
  auto instLifter = arch->DefaultLifter(intrinsics);
  (void)instLifter;
  remill::TraceLifter traceLifter(arch.get(), manager);
  traceLifter.Lift(entryAddress);

  if (auto *compilerUsed = module->getGlobalVariable("llvm.compiler.used", true))
    compilerUsed->eraseFromParent();
  std::vector<llvm::GlobalVariable *> erase;
  for (auto &global : module->globals()) {
    if (global.getName().starts_with("ISEL_")) erase.push_back(&global);
  }
  for (auto *global : erase) global->eraseFromParent();
  if (auto *remillIntrinsics = module->getFunction("__remill_intrinsics"))
    remillIntrinsics->eraseFromParent();
  if (auto *hyperCall = module->getFunction("__remill_sync_hyper_call")) {
    const auto name = hyperCall->getName();
    const auto type = hyperCall->getFunctionType();
    auto newFn = module->getOrInsertFunction(name.str() + "_", type);
    hyperCall->replaceAllUsesWith(newFn.getCallee());
    hyperCall->eraseFromParent();
    newFn.getCallee()->setName(name);
  }
  for (auto &function : module->functions()) {
    if (!function.getName().starts_with("__remill_")) continue;
    function.removeFnAttr(llvm::Attribute::ReadNone);
    for (auto &argument : function.args())
      argument.removeAttr(llvm::Attribute::ReadNone);
    for (llvm::User *user : function.users()) {
      if (auto *call = llvm::dyn_cast<llvm::CallInst>(user))
        call->removeFnAttr(llvm::Attribute::ReadNone);
    }
  }

  remill::OptimizationGuide guide = {};
  remill::OptimizeModule(arch, module, manager.traces, guide);

  llvm::Module destModule("lifted_code", context);
  arch->PrepareModuleDataLayout(&destModule);
  for (auto &entry : manager.traces)
    remill::MoveFunctionIntoModule(entry.second, &destModule);

  std::string ir;
  llvm::raw_string_ostream os(ir);
  destModule.print(os, nullptr);
  os.flush();
  return ir;
}

// ---------------------------------------------------------------------------
// IR -> WebAssembly compilation (from native/irc/irc.cpp)
// ---------------------------------------------------------------------------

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
                             ? (structure->getName() + ".fp80").str()
                             : std::string();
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
                        ConstantInt::get(i32, 16446)),
      i32);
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
      values[constant] = ConstantFP::get(Type::getDoubleTy(value->getContext()),
                                         converted);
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
  debugLog("fp80 collect");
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
  debugLog("fp80 sources f=" + std::to_string(sourceFunctions.size()) +
           " g=" + std::to_string(sourceGlobals.size()));

  for (Function *source : sourceFunctions) {
    std::string name = source->getName().str();
    const std::string fp80Suffix = ".f80";
    const bool fp80Intrinsic = name.size() >= fp80Suffix.size() &&
        name.compare(name.size() - fp80Suffix.size(), fp80Suffix.size(),
                     fp80Suffix) == 0;
    if (fp80Intrinsic)
      name.replace(name.size() - fp80Suffix.size(), fp80Suffix.size(), ".f64");
    SmallPtrSet<Type *, 8> visitedTypes;
    const bool signatureHasFP80 = containsFP80(source->getFunctionType(), visitedTypes);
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
  debugLog("fp80 functions mapped=" + std::to_string(functions.size()));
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
  debugLog("fp80 map constants");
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

  debugLog("fp80 clone funcs");
  for (auto [source, target] : functions) {
    auto targetArg = target->arg_begin();
    for (Argument &argument : source->args()) {
      targetArg->setName(argument.getName());
      values[&argument] = &*targetArg++;
    }
    CloneFunctionAttributesInto(target, source, values, true, &types);
    if (!source->isDeclaration()) {
      SmallVector<ReturnInst *, 8> returns;
      CloneFunctionInto(target, source, values,
                        CloneFunctionChangeType::GlobalChanges, returns,
                        ".fp80", nullptr, &types);
    }
  }
  debugLog("fp80 insert helpers");
  Function *toDouble = makeFP80ToDouble(module);
  Function *toFP80 = makeDoubleToFP80(module);
  debugLog("fp80 rewrite instructions");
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
  debugLog("fp80 fix casts");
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
  debugLog("fp80 erase old");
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

static void initLLVMTargets() {
  static std::once_flag once;
  std::call_once(once, [] {
    LLVMInitializeWebAssemblyTargetInfo();
    LLVMInitializeWebAssemblyTarget();
    LLVMInitializeWebAssemblyTargetMC();
    LLVMInitializeWebAssemblyAsmPrinter();
    LLVMInitializeWebAssemblyAsmParser();
  });
}

static void runLinker(const std::string &tmpDir, uint64_t memoryBase,
                      const std::string &builtinsPath, std::string &error) {
  const std::string objPath = tmpDir + "/lifted.o";
  const std::string outPath = tmpDir + "/out.wasm";
  ::unlink(outPath.c_str());
  std::string baseArg = "--global-base=" + std::to_string(memoryBase);
  const char *envLinker = std::getenv("WASM_LD");
  const std::string linker =
      (envLinker && *envLinker) ? std::string(envLinker) : std::string("wasm-ld-22");
  std::vector<std::string> args = {
      linker, "--no-entry", "--export=__lifted_entry", "--import-memory",
      "--allow-undefined", baseArg, "--no-stack-first", "-z",
      "stack-size=16384", objPath, builtinsPath, "-o", outPath};
  int errPipe[2];
  if (::pipe(errPipe) != 0) {
    error = std::string("pipe failed: ") + std::strerror(errno);
    return;
  }
  const pid_t pid = ::fork();
  if (pid < 0) {
    ::close(errPipe[0]);
    ::close(errPipe[1]);
    error = std::string("fork failed: ") + std::strerror(errno);
    return;
  }
  if (pid == 0) {
    ::close(errPipe[0]);
    ::dup2(errPipe[1], STDERR_FILENO);
    ::dup2(errPipe[1], STDOUT_FILENO);
    ::close(errPipe[1]);
    std::vector<char *> argv;
    argv.reserve(args.size() + 1);
    for (auto &arg : args) argv.push_back(arg.data());
    argv.push_back(nullptr);
    ::execvp(linker.c_str(), argv.data());
    const std::string message = "cannot execute " + linker + ": " + std::strerror(errno) + "\n";
    const ssize_t ignored = ::write(STDERR_FILENO, message.data(), message.size());
    (void)ignored;
    ::_exit(127);
  }
  ::close(errPipe[1]);
  std::string output;
  char buffer[4096];
  while (true) {
    const ssize_t n = ::read(errPipe[0], buffer, sizeof(buffer));
    if (n > 0) {
      output.append(buffer, static_cast<size_t>(n));
    } else if (n == 0) {
      break;
    } else if (errno != EINTR) {
      break;
    }
  }
  ::close(errPipe[0]);
  int status = 0;
  while (::waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
  if (!WIFEXITED(status) || WEXITSTATUS(status) != 0) {
    while (!output.empty() && (output.back() == '\n' || output.back() == '\r'))
      output.pop_back();
    error = output.empty() ? ("linker exited with status " + std::to_string(WEXITSTATUS(status)))
                           : output;
  }
}

static std::vector<uint8_t> compileIR(const std::string &ir,
                                      const std::string &entryName,
                                      uint64_t memoryBase, const std::string &tmpDir,
                                      const std::string &builtinsPath) {
  initLLVMTargets();
  debugLog("parse IR " + entryName);
  LLVMContext ctx;
  SMDiagnostic diag;
  auto mod = parseAssemblyString(ir, diag, ctx);
  if (!mod) throw std::runtime_error(diag.getMessage().str());
  debugLog("lower fp80 " + entryName);
  lowerFP80(*mod);
  debugLog("find entry " + entryName);

  Function *entry = mod->getFunction(entryName);
  if (!entry || entry->isDeclaration())
    throw std::runtime_error("no function named " + entryName);
  entry->setName("__lifted_entry");
  entry->setLinkage(GlobalValue::ExternalLinkage);
  debugLog("retarget " + entryName);

  Triple triple("wasm32-unknown-unknown");
  std::string err;
  const Target *target = TargetRegistry::lookupTarget(triple, err);
  if (!target) throw std::runtime_error(err);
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
        if (fp80)
          throw std::runtime_error("x87 80-bit floats are not supported on wasm");
      }
  }
  debugLog("verify " + entryName);
  if (verifyModule(*mod, &errs()))
    throw std::runtime_error("invalid IR after retargeting");
  debugLog("optimize " + entryName);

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
  debugLog("codegen " + entryName);

  SmallVector<char, 0> objectBytes;
  raw_svector_ostream objStream(objectBytes);
  legacy::PassManager pm;
  if (tm->addPassesToEmitFile(pm, objStream, nullptr, CodeGenFileType::ObjectFile))
    throw std::runtime_error("cannot emit wasm objects");
  pm.run(*mod);
  debugLog("link " + entryName);

  const std::string objPath = tmpDir + "/lifted.o";
  {
    std::ofstream out(objPath, std::ios::binary | std::ios::trunc);
    if (!out) throw std::runtime_error("cannot write object file");
    if (!objectBytes.empty())
      out.write(objectBytes.data(), static_cast<std::streamsize>(objectBytes.size()));
    if (!out) throw std::runtime_error("cannot write object file");
  }
  std::string linkerError;
  runLinker(tmpDir, memoryBase, builtinsPath, linkerError);
  if (!linkerError.empty())
    throw std::runtime_error(linkerError);
  return readFileBytes(tmpDir + "/out.wasm");}

// ---------------------------------------------------------------------------
// Translation pipeline (ELF slice -> lifted IR -> wasm module)
// ---------------------------------------------------------------------------

static std::string replaceDefineAndReferences(std::string ir, uint64_t pc,
                                              std::string &entryOut) {
  const std::string name = "sub_" + lowerHex(pc);
  const std::string define = "define ptr @" + name + "(";
  const size_t definePos = ir.find(define);
  if (definePos == std::string::npos) {
    entryOut = name;
    return ir;
  }
  const std::string body = "__lifted_body_" + lowerHex(pc);
  ir.replace(definePos, define.size(), "define ptr @" + body + "(");
  const std::string needle = "@" + name;
  size_t pos = 0;
  while ((pos = ir.find(needle, pos)) != std::string::npos) {
    const size_t after = pos + needle.size();
    const bool continuation = after < ir.size() &&
        ((ir[after] >= '0' && ir[after] <= '9') ||
         (ir[after] >= 'a' && ir[after] <= 'f') ||
         (ir[after] >= 'A' && ir[after] <= 'F'));
    if (!continuation) {
      ir.replace(pos, needle.size(), "@__lifted_self");
      pos += std::strlen("@__lifted_self");
    } else {
      pos = after;
    }
  }
  ir += "\ndeclare ptr @__lifted_self(ptr noalias, i64, ptr noalias)\n";
  entryOut = body;
  return ir;
}

static std::vector<uint8_t> translateFunction(
    const std::vector<uint8_t> &codeBytes, uint64_t codeAddr, uint64_t pc,
    uint64_t memoryBase, const std::vector<FunctionRange> &ranges,
    const fs::path &assetsDir, const std::string &tmpDir) {
  debugLog("translate start " + lowerHex(pc));
  if (pc < codeAddr || pc - codeAddr >= codeBytes.size())
    throw std::runtime_error("0x" + lowerHex(pc) + " is not code");
  const uint64_t at = pc - codeAddr;
  uint64_t start = at > 4096 ? at - 4096 : 0;
  uint64_t end = std::min<uint64_t>(codeBytes.size(), at + 16384);
  // Find the function range containing pc, matching runtime runner.ts.
  size_t low = 0, high = ranges.size();
  while (low < high) {
    const size_t mid = (low + high) / 2;
    if (ranges[mid].start <= pc)
      low = mid + 1;
    else
      high = mid;
  }
  const FunctionRange *range = nullptr;
  for (size_t i = low; i > 0; i--) {
    if (pc < ranges[i - 1].end) {
      range = &ranges[i - 1];
      break;
    }
  }
  if (range) {
    if (range->start > codeAddr) {
      const uint64_t rangeStart = range->start - codeAddr;
      if (rangeStart > start) start = rangeStart;
    }
    if (range->end > codeAddr) {
      const uint64_t rangeEnd = range->end - codeAddr;
      if (rangeEnd < end) end = rangeEnd;
    } else {
      end = start;
    }
  }
  if (end < start) end = start;
  std::vector<uint8_t> slice(codeBytes.begin() + static_cast<ptrdiff_t>(start),
                             codeBytes.begin() + static_cast<ptrdiff_t>(end));
  debugLog("lift " + lowerHex(pc));
  std::string ir = liftToIR(assetsDir, codeAddr + start, pc, slice);
  debugLog("lifted " + lowerHex(pc) + " ir=" + std::to_string(ir.size()));
  std::string entryName;
  ir = replaceDefineAndReferences(std::move(ir), pc, entryName);
  debugLog("compile " + lowerHex(pc) + " entry=" + entryName);
  return compileIR(ir, entryName, memoryBase, tmpDir,
                   (assetsDir / "builtins.a").string());
}

// ---------------------------------------------------------------------------
// Worker protocol
// ---------------------------------------------------------------------------

static bool writeAll(int fd, const void *data, size_t length) {
  const uint8_t *ptr = static_cast<const uint8_t *>(data);
  while (length > 0) {
    const ssize_t written = ::write(fd, ptr, length);
    if (written < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    if (written == 0) return false;
    ptr += written;
    length -= static_cast<size_t>(written);
  }
  return true;
}

static bool readAll(int fd, void *data, size_t length) {
  uint8_t *ptr = static_cast<uint8_t *>(data);
  while (length > 0) {
    const ssize_t got = ::read(fd, ptr, length);
    if (got < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    if (got == 0) return false;
    ptr += got;
    length -= static_cast<size_t>(got);
  }
  return true;
}

static void putU32(std::vector<uint8_t> &out, uint32_t value) {
  for (int i = 0; i < 4; i++) out.push_back(static_cast<uint8_t>(value >> (i * 8)));
}

static void putU64(std::vector<uint8_t> &out, uint64_t value) {
  for (int i = 0; i < 8; i++) out.push_back(static_cast<uint8_t>(value >> (i * 8)));
}

static bool getU32(int fd, uint32_t &value) {
  uint8_t bytes[4];
  if (!readAll(fd, bytes, 4)) return false;
  value = 0;
  for (int i = 0; i < 4; i++) value |= static_cast<uint32_t>(bytes[i]) << (i * 8);
  return true;
}

static bool getU64(int fd, uint64_t &value) {
  uint8_t bytes[8];
  if (!readAll(fd, bytes, 8)) return false;
  value = 0;
  for (int i = 0; i < 8; i++) value |= static_cast<uint64_t>(bytes[i]) << (i * 8);
  return true;
}

static bool sendResponse(int fd, bool ok, const std::vector<uint8_t> &bytes,
                         const std::string &message) {
  std::vector<uint8_t> frame;
  frame.reserve(1 + 4 + (ok ? bytes.size() : message.size()));
  frame.push_back(ok ? 1 : 0);
  if (ok) {
    putU32(frame, static_cast<uint32_t>(bytes.size()));
    frame.insert(frame.end(), bytes.begin(), bytes.end());
  } else {
    putU32(frame, static_cast<uint32_t>(message.size()));
    frame.insert(frame.end(), message.begin(), message.end());
  }
  return writeAll(fd, frame.data(), frame.size());
}

static void workerLoop(int inFd, int outFd, const fs::path &assetsDir) {
  signal(SIGPIPE, SIG_IGN);
  std::string tmpTemplate = "/tmp/precache-XXXXXX";
  std::vector<char> tmpChars(tmpTemplate.begin(), tmpTemplate.end());
  tmpChars.push_back('\0');
  char *tmpDirRaw = ::mkdtemp(tmpChars.data());
  if (!tmpDirRaw) {
    const std::string err = std::string("mkdtemp failed: ") + std::strerror(errno);
    while (true) {
      uint32_t pathLength = 0;
      if (!getU32(inFd, pathLength)) break;
      std::string path(pathLength, '\0');
      if (!readAll(inFd, path.data(), pathLength)) break;
      uint64_t address = 0, memoryBase = 0;
      if (!getU64(inFd, address) || !getU64(inFd, memoryBase)) break;
      if (!sendResponse(outFd, false, {}, err)) break;
    }
    ::_exit(1);
  }
  const std::string tmpDir(tmpDirRaw);

  std::string loadedPath;
  std::vector<uint8_t> codeBytes;
  uint64_t codeAddr = 0;
  std::vector<FunctionRange> ranges;

  while (true) {
    uint32_t pathLength = 0;
    if (!getU32(inFd, pathLength)) break;
    if (pathLength > (1u << 24)) break;
    std::string binaryPath(pathLength, '\0');
    if (!readAll(inFd, binaryPath.data(), pathLength)) break;
    uint64_t address = 0, memoryBase = 0;
    if (!getU64(inFd, address) || !getU64(inFd, memoryBase)) break;

    try {
      if (loadedPath != binaryPath) {
        const std::vector<uint8_t> binaryBytes = readFileBytes(binaryPath);
        ElfImage image = loadElf(binaryBytes);
        Symbols symbols = parseSymbols(binaryBytes);
        codeAddr = image.code.addr;
        codeBytes = std::move(image.code.bytes);
        ranges = std::move(symbols.ranges);
        loadedPath = binaryPath;
      }
      std::vector<uint8_t> wasm = translateFunction(
          codeBytes, codeAddr, address, memoryBase, ranges, assetsDir, tmpDir);
      if (!sendResponse(outFd, true, wasm, {})) break;
    } catch (const std::exception &error) {
      if (!sendResponse(outFd, false, {}, error.what())) break;
    } catch (...) {
      if (!sendResponse(outFd, false, {}, "unknown worker error")) break;
    }
  }
  ::unlink((tmpDir + "/lifted.o").c_str());
  ::unlink((tmpDir + "/out.wasm").c_str());
  ::rmdir(tmpDir.c_str());
  ::_exit(0);
}

// ---------------------------------------------------------------------------
// Plans, tasks, bundles
// ---------------------------------------------------------------------------

struct FunctionFailure {
  uint64_t address = 0;
  std::string name;
  std::string message;
};

struct CompiledFunction {
  uint64_t address = 0;
  std::string name;
  uint64_t memoryBase = 0;
  std::vector<uint8_t> bytes;
};

struct Plan {
  std::string path;
  std::string relativePath;
  std::vector<std::string> relativePaths;
  std::string binaryHash;
  uint64_t entry = 0;
  uint64_t codeAddr = 0;
  uint64_t codeSize = 0;
  std::map<uint64_t, std::string> functions;
  std::vector<CompiledFunction> compiled;
  std::vector<FunctionFailure> failures;
  size_t done = 0;
  bool printed = false;
  uint64_t dropped = 0;
};

static Plan discoverBinary(const fs::path &hostPath, const std::string &relativePath) {
  const std::vector<uint8_t> bytes = readFileBytes(hostPath);
  const ElfImage image = loadElf(bytes);
  Symbols symbols;
  try {
    symbols = parseSymbols(bytes);
  } catch (...) {
    // Unwind tables and the entry point can still describe the binary.
  }
  std::map<uint64_t, std::string> discovered =
      discoverFunctions(image, bytes, symbols.names);
  const uint64_t maxFunctions = MAX_WASM32_BYTES / SLOT - 1;
  std::map<uint64_t, std::string> functions;
  uint64_t dropped = 0;
  if (discovered.size() > maxFunctions) {
    size_t count = 0;
    for (const auto &entry : discovered) {
      if (count >= maxFunctions) break;
      functions.insert(entry);
      count++;
    }
    if (image.entry != 0 && discovered.count(image.entry) &&
        !functions.count(image.entry)) {
      const auto discoveredEntry = discovered.find(image.entry);
      if (!functions.empty()) {
        auto last = std::prev(functions.end());
        functions.erase(last);
      }
      if (discoveredEntry != discovered.end())
        functions.insert({image.entry, discoveredEntry->second});
    }
    dropped = discovered.size() - functions.size();
  } else {
    functions = std::move(discovered);
  }
  Plan plan;
  plan.path = hostPath.string();
  plan.relativePath = relativePath;
  plan.relativePaths.push_back(relativePath);
  plan.binaryHash = sha256Hex(bytes);
  plan.entry = image.entry;
  plan.codeAddr = image.code.addr;
  plan.codeSize = image.code.bytes.size();
  plan.functions = std::move(functions);
  plan.dropped = dropped;
  return plan;
}

struct Task {
  size_t planIndex = 0;
  uint64_t address = 0;
  std::string name;
  uint64_t memoryBase = 0;
};

struct State {
  Plan *plan = nullptr;
  size_t planIndex = 0;
  std::deque<Task> pending;
};

static uint32_t readLebU32(const std::vector<uint8_t> &bytes, size_t &pos) {
  uint32_t value = 0;
  unsigned shift = 0;
  while (true) {
    if (pos >= bytes.size()) throw std::runtime_error("invalid WebAssembly module");
    const uint8_t byte = bytes[pos++];
    value |= static_cast<uint32_t>(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return value;
    shift += 7;
    if (shift > 35) throw std::runtime_error("invalid WebAssembly module");
  }
}

static std::string_view readWasmString(const std::vector<uint8_t> &bytes, size_t &pos) {
  const uint32_t length = readLebU32(bytes, pos);
  if (length > bytes.size() - pos) throw std::runtime_error("invalid WebAssembly module");
  std::string_view result(reinterpret_cast<const char *>(bytes.data() + pos), length);
  pos += length;
  return result;
}

static void skipWasmLimits(const std::vector<uint8_t> &bytes, size_t &pos) {
  const uint32_t flags = readLebU32(bytes, pos);
  (void)readLebU32(bytes, pos);
  if (flags & 1) (void)readLebU32(bytes, pos);
}

static std::vector<std::string> wasmImportNames(const std::vector<uint8_t> &bytes) {
  if (bytes.size() < 8 || bytes[0] != 0 || bytes[1] != 'a' || bytes[2] != 's' ||
      bytes[3] != 'm')
    throw std::runtime_error("invalid WebAssembly module");
  std::vector<std::string> names;
  size_t pos = 8;
  while (pos < bytes.size()) {
    const uint8_t sectionId = bytes[pos++];
    const uint32_t sectionSize = readLebU32(bytes, pos);
    if (sectionSize > bytes.size() - pos)
      throw std::runtime_error("invalid WebAssembly module");
    const size_t sectionEnd = pos + sectionSize;
    if (sectionId == 2) {  // import section
      const uint32_t count = readLebU32(bytes, pos);
      for (uint32_t i = 0; i < count; i++) {
        (void)readWasmString(bytes, pos);  // module
        const std::string_view field = readWasmString(bytes, pos);
        names.emplace_back(field);
        if (pos >= sectionEnd) throw std::runtime_error("invalid WebAssembly module");
        const uint8_t kind = bytes[pos++];
        switch (kind) {
          case 0:
            (void)readLebU32(bytes, pos);
            break;
          case 1:
            pos++;  // element type
            skipWasmLimits(bytes, pos);
            break;
          case 2:
            skipWasmLimits(bytes, pos);
            break;
          case 3:
            pos += 2;  // value type + mutability
            break;
          case 4:
            pos++;  // attribute
            (void)readLebU32(bytes, pos);
            break;
          default:
            throw std::runtime_error("invalid WebAssembly module");
        }
        if (pos > sectionEnd) throw std::runtime_error("invalid WebAssembly module");
      }
    }
    pos = sectionEnd;
  }
  return names;
}

// ---------------------------------------------------------------------------
// Bundle and manifest writers
// ---------------------------------------------------------------------------

struct BundleEntry {
  uint64_t address = 0;
  std::string name;
  uint64_t memoryBase = 0;
  uint64_t offset = 0;
  size_t length = 0;
  const std::vector<uint8_t> *bytes = nullptr;
};

static std::string buildBundleManifest(const std::string &binaryHash,
                                       const std::vector<BundleEntry> &entries) {
  std::string out;
  out.reserve(64 + entries.size() * 96);
  out += "{\"format\":1,\"binaryHash\":";
  appendJsonString(out, binaryHash);
  out += ",\"toolchainVersion\":";
  appendJsonString(out, TOOLCHAIN_VERSION);
  out += ",\"functions\":[";
  for (size_t i = 0; i < entries.size(); i++) {
    if (i) out.push_back(',');
    const auto &fn = entries[i];
    out += "{\"guestAddress\":\"0x";
    out += lowerHex(fn.address);
    out += "\",\"name\":";
    appendJsonString(out, fn.name);
    out += ",\"offset\":";
    out += std::to_string(fn.offset);
    out += ",\"length\":";
    out += std::to_string(fn.length);
    out += ",\"memoryBase\":";
    out += std::to_string(fn.memoryBase);
    out.push_back('}');
  }
  out += "]}";
  return out;
}

static std::vector<uint8_t> makeBundle(
    const std::string &binaryHash,
    const std::vector<CompiledFunction> &compiled) {
  std::vector<BundleEntry> entries;
  entries.reserve(compiled.size());
  for (const auto &fn : compiled) {
    BundleEntry entry;
    entry.address = fn.address;
    entry.name = fn.name;
    entry.memoryBase = fn.memoryBase;
    entry.length = fn.bytes.size();
    entry.bytes = &fn.bytes;
    entries.push_back(std::move(entry));
  }
  std::string manifest;
  while (true) {
    manifest = buildBundleManifest(binaryHash, entries);
    uint64_t offset = 12 + manifest.size();
    bool changed = false;
    for (auto &entry : entries) {
      if (entry.offset != offset) changed = true;
      entry.offset = offset;
      offset += entry.length;
    }
    if (!changed) break;
  }
  manifest = buildBundleManifest(binaryHash, entries);
  size_t total = 12 + manifest.size();
  for (const auto &entry : entries) total += entry.length;
  std::vector<uint8_t> bundle(total, 0);
  std::copy(BUNDLE_MAGIC.begin(), BUNDLE_MAGIC.end(), bundle.begin());
  const uint32_t manifestLength = static_cast<uint32_t>(manifest.size());
  for (int i = 0; i < 4; i++)
    bundle[8 + i] = static_cast<uint8_t>(manifestLength >> (i * 8));
  std::copy(manifest.begin(), manifest.end(), bundle.begin() + 12);
  for (const auto &entry : entries) {
    std::copy(entry.bytes->begin(), entry.bytes->end(),
              bundle.begin() + static_cast<ptrdiff_t>(entry.offset));
  }
  return bundle;
}

struct ManifestBundle {
  std::string relativePath;
  std::string file;
  std::string hash;
  std::string binaryHash;
  size_t functions = 0;
  size_t failures = 0;
};

static std::string buildPrecacheManifest(const fs::path &rootfs,
                                         const std::vector<ManifestBundle> &bundles) {
  std::string out = "{\n";
  out += "  \"format\": 1,\n";
  out += "  \"toolchainVersion\": " + jsonQuote(TOOLCHAIN_VERSION) + ",\n";
  out += "  \"rootfs\": " + jsonQuote(rootfs.string()) + ",\n";
  if (bundles.empty()) {
    out += "  \"bundles\": {}\n";
    out += "}\n";
    return out;
  }
  out += "  \"bundles\": {\n";
  for (size_t i = 0; i < bundles.size(); i++) {
    const auto &b = bundles[i];
    out += "    " + jsonQuote(b.relativePath) + ": {\n";
    out += "      \"file\": " + jsonQuote(b.file) + ",\n";
    out += "      \"hash\": " + jsonQuote(b.hash) + ",\n";
    out += "      \"binaryHash\": " + jsonQuote(b.binaryHash) + ",\n";
    out += "      \"functions\": " + std::to_string(b.functions) + ",\n";
    out += "      \"failures\": " + std::to_string(b.failures) + "\n";
    out += "    }";
    if (i + 1 != bundles.size()) out.push_back(',');
    out.push_back('\n');
  }
  out += "  }\n";
  out += "}\n";
  return out;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

struct Options {
  fs::path rootfs;
  fs::path outputDir;
  fs::path assetsDir;
  uint64_t jobs = 1;
  bool dryRun = false;
  bool strict = false;
  std::optional<std::string> only;
};

static void usage(const std::string &message = {}) {
  if (!message.empty()) std::cerr << "error: " << message << "\n";
  std::cerr << "Usage: precache [rootfs-dir] [-o <dir>] [-j <threads>] "
               "[--dry-run] [--strict] [--only <path>] [--assets <dir>]\n";
  std::exit(2);
}

static uint64_t parseJobs(const std::string &value) {
  if (value.empty()) usage("invalid thread count: " + value);
  for (char c : value) {
    if (c < '0' || c > '9') usage("invalid thread count: " + value);
  }
  errno = 0;
  char *end = nullptr;
  const unsigned long long parsed = std::strtoull(value.c_str(), &end, 10);
  if (errno != 0 || !end || *end != '\0' || parsed < 1)
    usage("invalid thread count: " + value);
  return static_cast<uint64_t>(parsed);
}

static uint64_t defaultJobs() {
  const char *precacheJobs = std::getenv("PRECACHE_JOBS");
  if (precacheJobs != nullptr) {
    if (*precacheJobs != '\0') return parseJobs(precacheJobs);
  } else {
    const char *jobs = std::getenv("JOBS");
    if (jobs != nullptr && *jobs != '\0') return parseJobs(jobs);
  }
  const unsigned cpus = std::thread::hardware_concurrency();
  return std::max<uint64_t>(1, cpus ? cpus : 1);
}

static Options parseArgs(int argc, char **argv) {
  std::optional<fs::path> rootfs;
  std::optional<fs::path> outputDir;
  std::optional<fs::path> assetsDir;
  std::optional<uint64_t> jobs;
  bool dryRun = false;
  bool strict = false;
  std::optional<std::string> only;
  for (int index = 1; index < argc; index++) {
    const std::string arg = argv[index];
    auto requireValue = [&](const std::string &name) -> std::string {
      if (index + 1 >= argc) usage();
      return argv[++index];
    };
    if (arg == "-o" || arg == "--output") {
      outputDir = absoluteNormalized(requireValue(arg));
    } else if (arg.starts_with("--output=")) {
      outputDir = absoluteNormalized(arg.substr(std::strlen("--output=")));
    } else if (arg == "-j" || arg == "--jobs") {
      jobs = parseJobs(requireValue(arg));
    } else if (arg.starts_with("--jobs=")) {
      jobs = parseJobs(arg.substr(std::strlen("--jobs=")));
    } else if (arg == "-n" || arg == "--dry-run") {
      dryRun = true;
    } else if (arg == "--strict") {
      strict = true;
    } else if (arg == "--only") {
      only = requireValue(arg);
    } else if (arg.starts_with("--only=")) {
      only = arg.substr(std::strlen("--only="));
    } else if (arg == "--assets") {
      assetsDir = absoluteNormalized(requireValue(arg));
    } else if (arg.starts_with("--assets=")) {
      assetsDir = absoluteNormalized(arg.substr(std::strlen("--assets=")));
    } else if (arg == "-h" || arg == "--help") {
      usage();
    } else if (!arg.empty() && arg[0] == '-') {
      usage("unknown option: " + arg);
    } else if (rootfs) {
      usage("unexpected argument: " + arg);
    } else {
      rootfs = absoluteNormalized(arg);
    }
  }
  const fs::path cwd = absoluteNormalized(fs::current_path());
  if (!rootfs) rootfs = cwd / "docker-disk" / "out" / "image";
  if (!outputDir) outputDir = rootfs->parent_path() / "precache";
  if (!assetsDir) {
    const char *envAssets = std::getenv("PRECACHE_ASSETS");
    if (envAssets && *envAssets) {
      assetsDir = absoluteNormalized(envAssets);
    } else if (fs::exists("/opt/precache-assets")) {
      assetsDir = fs::path("/opt/precache-assets");
    } else {
      assetsDir = cwd / "public" / "remill";
    }
  }
  Options options;
  options.rootfs = *rootfs;
  options.outputDir = *outputDir;
  options.assetsDir = *assetsDir;
  options.jobs = jobs ? *jobs : defaultJobs();
  options.dryRun = dryRun;
  options.strict = strict;
  options.only = only;
  return options;
}

// ---------------------------------------------------------------------------
// Scheduler / compileAll
// ---------------------------------------------------------------------------

struct WorkerProc {
  pid_t pid = -1;
  int toFd = -1;
  int fromFd = -1;
  bool busy = false;
  Task task;
  State *primary = nullptr;
};

static bool discoverFromModule(Plan &plan, State &state,
                               const std::vector<uint8_t> &bytes,
                               size_t &totalTasks) {
  const std::vector<std::string> imports = wasmImportNames(bytes);
  for (const std::string &imported : imports) {
    if (imported.size() <= 4 || imported.compare(0, 4, "sub_") != 0) continue;
    bool valid = true;
    for (size_t i = 4; i < imported.size(); i++) {
      const char c = imported[i];
      if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) {
        valid = false;
        break;
      }
    }
    if (!valid) continue;
    uint64_t target = 0;
    bool overflow = false;
    for (size_t i = 4; i < imported.size(); i++) {
      const char c = imported[i];
      const uint64_t digit = static_cast<uint64_t>(
          c <= '9' ? c - '0' : c - 'a' + 10);
      if (target > (UINT64_MAX - digit) / 16) {
        overflow = true;
        break;
      }
      target = target * 16 + digit;
    }
    if (overflow) continue;
    const bool executable = target >= plan.codeAddr &&
                            target - plan.codeAddr < plan.codeSize;
    if (!executable || plan.functions.count(target)) continue;
    if ((plan.functions.size() + 1) * SLOT > MAX_WASM32_BYTES)
      throw std::runtime_error("function bases exceed the wasm32 runtime memory limit");
    const std::string targetName = imported;
    plan.functions.emplace(target, targetName);
    Task task;
    task.planIndex = state.planIndex;
    task.address = target;
    task.name = targetName;
    task.memoryBase = plan.functions.size() * SLOT;
    state.pending.push_back(std::move(task));
    totalTasks++;
  }
  return true;
}

static int compileAll(std::vector<Plan> &plans, uint64_t jobs,
                      const fs::path &assetsDir) {
  std::vector<State> states(plans.size());
  size_t totalTasks = 0;
  for (size_t planIndex = 0; planIndex < plans.size(); planIndex++) {
    Plan &plan = plans[planIndex];
    State &state = states[planIndex];
    state.plan = &plan;
    state.planIndex = planIndex;
    if (plan.functions.empty()) continue;
    if ((plan.functions.size() + 1) * SLOT > MAX_WASM32_BYTES) {
      std::cerr << "Precache bake failed: " << plan.relativePath
                << ": too many functions for wasm32 memory\n";
      return 1;
    }
    size_t index = 0;
    for (const auto &[address, name] : plan.functions) {
      Task task;
      task.planIndex = planIndex;
      task.address = address;
      task.name = name;
      task.memoryBase = (index + 1) * SLOT;
      state.pending.push_back(std::move(task));
      index++;
    }
    totalTasks += plan.functions.size();
  }
  if (totalTasks == 0) return 0;

  const size_t workerCount =
      static_cast<size_t>(std::min<uint64_t>(jobs, totalTasks));
  std::vector<State *> workStates;
  for (State &state : states) {
    if (!state.pending.empty()) workStates.push_back(&state);
  }
  std::vector<State *> unclaimed = workStates;
  std::vector<WorkerProc> workers;
  std::vector<size_t> idle;
  size_t active = 0;
  size_t completed = 0;
  bool settled = false;
  bool shuttingDown = false;
  bool failed = false;
  std::string failureMessage;
  auto lastOutput = std::chrono::steady_clock::time_point{};
  bool hasOutput = false;

  auto setFailure = [&](const std::string &message) {
    if (settled) return;
    settled = true;
    failed = true;
    failureMessage = message;
  };

  const std::string exePath = [] {
    std::error_code ec;
    fs::path p = fs::read_symlink("/proc/self/exe", ec);
    return ec ? std::string() : p.string();
  }();

  for (size_t index = 0; index < workerCount; index++) {
    int toPipe[2];
    int fromPipe[2];
    if (::pipe(toPipe) != 0 || ::pipe(fromPipe) != 0) {
      setFailure(std::string("pipe failed: ") + std::strerror(errno));
      break;
    }
    for (int fd : {toPipe[0], toPipe[1], fromPipe[0], fromPipe[1]})
      ::fcntl(fd, F_SETFD, FD_CLOEXEC);
    const pid_t pid = ::fork();
    if (pid < 0) {
      setFailure(std::string("fork failed: ") + std::strerror(errno));
      ::close(toPipe[0]);
      ::close(toPipe[1]);
      ::close(fromPipe[0]);
      ::close(fromPipe[1]);
      break;
    }
    if (pid == 0) {
      // Child: close all inherited parent-side pipe descriptors.
      ::close(toPipe[1]);
      ::close(fromPipe[0]);
      for (const auto &worker : workers) {
        ::close(worker.toFd);
        ::close(worker.fromFd);
      }
      workerLoop(toPipe[0], fromPipe[1], assetsDir);
      ::_exit(0);
    }
    ::close(toPipe[0]);
    ::close(fromPipe[1]);
    WorkerProc worker;
    worker.pid = pid;
    worker.toFd = toPipe[1];
    worker.fromFd = fromPipe[0];
    workers.push_back(worker);
    idle.push_back(index);
  }

  auto cleanupWorkers = [&] {
    shuttingDown = true;
    for (auto &worker : workers) {
      if (worker.toFd >= 0) {
        ::close(worker.toFd);
        worker.toFd = -1;
      }
      if (worker.fromFd >= 0) {
        ::close(worker.fromFd);
        worker.fromFd = -1;
      }
      if (worker.pid > 0) {
        if (failed) ::kill(worker.pid, SIGKILL);
        int status = 0;
        while (::waitpid(worker.pid, &status, 0) < 0 && errno == EINTR) {}
        worker.pid = -1;
      }
    }
    if (hasOutput) std::cout << '\n';
  };

  if (failed) {
    cleanupWorkers();
    std::cerr << "Precache bake failed: " << failureMessage << "\n";
    return 1;
  }

  auto planComplete = [](State *state) {
    return state->plan->done >= state->plan->functions.size();
  };
  auto primaryFor = [&](size_t workerIndex) -> State * {
    State *state = workers[workerIndex].primary;
    if (state && planComplete(state)) {
      state = nullptr;
      workers[workerIndex].primary = nullptr;
    }
    if (!state && !unclaimed.empty()) {
      state = unclaimed.front();
      unclaimed.erase(unclaimed.begin());
      workers[workerIndex].primary = state;
    }
    return state;
  };
  auto pickTask = [&](size_t workerIndex, Task &out) -> bool {
    State *primary = primaryFor(workerIndex);
    if (primary && !primary->pending.empty()) {
      out = std::move(primary->pending.front());
      primary->pending.pop_front();
      return true;
    }
    State *best = nullptr;
    for (State *state : workStates) {
      if (state->pending.empty()) continue;
      if (!best || state->pending.size() > best->pending.size()) best = state;
    }
    if (!best) return false;
    out = std::move(best->pending.front());
    best->pending.pop_front();
    return true;
  };
  auto report = [&](Plan &plan, bool force) {
    const size_t total = plan.functions.size();
    if (!total) return;
    const auto now = std::chrono::steady_clock::now();
    if (!force && plan.done != total && hasOutput &&
        std::chrono::duration_cast<std::chrono::milliseconds>(now - lastOutput).count() < 100)
      return;
    lastOutput = now;
    hasOutput = true;
    const size_t percent = plan.done * 100 / total;
    const size_t overall = totalTasks ? completed * 100 / totalTasks : 0;
    std::ostringstream line;
    line << "  " << completed << "/" << totalTasks << "(" << overall << "%) "
         << plan.relativePath << " " << plan.done << "/" << total << " ("
         << percent << "%)";
    if (plan.done >= total) {
      std::cout << "\r\x1b[2K" << line.str() << "\n";
      plan.printed = true;
    } else {
      std::cout << "\r\x1b[2K" << line.str() << std::flush;
    }
    std::cout.flush();
  };

  std::function<void()> pump;
  auto handleWorker = [&](size_t workerIndex) {
    if (settled) return;
    WorkerProc &worker = workers[workerIndex];
    uint8_t status = 0;
    if (!readAll(worker.fromFd, &status, 1)) {
      std::string detail = "precache worker exited unexpectedly";
      const Task &task = worker.task;
      if (task.planIndex < states.size()) {
        detail += " while compiling " + states[task.planIndex].plan->relativePath +
                  " " + task.name + " at 0x" + lowerHex(task.address);
      }
      int childStatus = 0;
      const pid_t reaped = ::waitpid(worker.pid, &childStatus, 0);
      if (reaped == worker.pid) {
        worker.pid = -1;
        if (WIFSIGNALED(childStatus)) {
          detail += " (signal " + std::to_string(WTERMSIG(childStatus)) + ")";
        } else if (WIFEXITED(childStatus)) {
          detail += " (exit " + std::to_string(WEXITSTATUS(childStatus)) + ")";
        }
      }
      setFailure(detail);
      return;
    }
    uint32_t length = 0;
    if (!getU32(worker.fromFd, length) || length > (1u << 28)) {
      setFailure("precache worker failed: invalid response");
      return;
    }
    std::vector<uint8_t> payload(length);
    if (length > 0 && !readAll(worker.fromFd, payload.data(), length)) {
      setFailure("precache worker failed: truncated response");
      return;
    }
    const bool ok = status != 0;
    const std::string message =
        ok ? std::string() : std::string(payload.begin(), payload.end());
    Task task = std::move(worker.task);
    worker.busy = false;
    active--;
    State &state = states[task.planIndex];
    Plan &plan = *state.plan;
    if (!ok) {
      plan.failures.push_back({task.address, task.name, message});
    } else {
      try {
        discoverFromModule(plan, state, payload, totalTasks);
      } catch (const std::exception &error) {
        plan.failures.push_back({task.address, task.name, error.what()});
      }
      CompiledFunction compiled;
      compiled.address = task.address;
      compiled.name = task.name;
      compiled.memoryBase = task.memoryBase;
      compiled.bytes = std::move(payload);
      plan.compiled.push_back(std::move(compiled));
    }
    completed++;
    plan.done++;
    report(plan, plan.done >= plan.functions.size());
    idle.push_back(workerIndex);
    if (!settled) pump();
  };

  pump = [&] {
    if (settled) return;
    while (!idle.empty()) {
      const size_t workerIndex = idle.back();
      Task task;
      if (!pickTask(workerIndex, task)) break;
      idle.pop_back();
      WorkerProc &worker = workers[workerIndex];
      worker.busy = true;
      worker.task = std::move(task);
      active++;
      std::vector<uint8_t> frame;
      const std::string &path = states[worker.task.planIndex].plan->path;
      putU32(frame, static_cast<uint32_t>(path.size()));
      frame.insert(frame.end(), path.begin(), path.end());
      putU64(frame, worker.task.address);
      putU64(frame, worker.task.memoryBase);
      if (!writeAll(worker.toFd, frame.data(), frame.size())) {
        worker.busy = false;
        active--;
        setFailure("precache worker failed: write failed");
        return;
      }
    }
    if (settled) return;
    bool allEmpty = true;
    for (State *state : workStates) {
      if (!state->pending.empty()) {
        allEmpty = false;
        break;
      }
    }
    if (active == 0 && allEmpty) {
      settled = true;
    }
  };

  pump();
  while (!settled && !failed) {
    std::vector<pollfd> pollFds;
    std::vector<size_t> pollWorkers;
    for (size_t i = 0; i < workers.size(); i++) {
      if (!workers[i].busy) continue;
      pollfd descriptor{};
      descriptor.fd = workers[i].fromFd;
      descriptor.events = POLLIN;
      pollFds.push_back(descriptor);
      pollWorkers.push_back(i);
    }
    if (pollFds.empty()) {
      pump();
      if (settled) break;
      setFailure("precache scheduler stalled");
      break;
    }
    const int result = ::poll(pollFds.data(), pollFds.size(), -1);
    if (result < 0) {
      if (errno == EINTR) continue;
      setFailure(std::string("poll failed: ") + std::strerror(errno));
      break;
    }
    for (size_t i = 0; i < pollFds.size(); i++) {
      if (pollFds[i].revents == 0) continue;
      handleWorker(pollWorkers[i]);
      if (settled) break;
    }
  }

  // On successful completion, settled is true but failed is false.
  cleanupWorkers();
  if (failed) {
    std::cerr << "Precache bake failed: " << failureMessage << "\n";
    return 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

static int runMain(int argc, char **argv) {
  const Options opts = parseArgs(argc, argv);
  std::error_code ec;
  if (!fs::exists(opts.rootfs, ec))
    throw std::runtime_error("rootfs folder does not exist: " + opts.rootfs.string());
  if (!fs::is_directory(opts.rootfs, ec))
    throw std::runtime_error("rootfs is not a directory: " + opts.rootfs.string());
  if (pathIsInsideOrEqual(opts.outputDir, opts.rootfs))
    throw std::runtime_error("output " + opts.outputDir.string() +
                             " is inside the rootfs " + opts.rootfs.string());

  const auto startedAt = std::chrono::steady_clock::now();
  const std::vector<ElfFile> elfFiles = collectElfFiles(opts.rootfs, opts.only);
  std::cout << "Rootfs: " << opts.rootfs.string() << "\n";
  std::cout << "Found " << elfFiles.size() << " ELF file(s).\n";
  std::vector<Plan> plans;
  std::unordered_map<std::string, size_t> byHash;
  std::vector<std::string> skipped;
  for (const ElfFile &file : elfFiles) {
    Plan plan;
    try {
      plan = discoverBinary(file.hostPath, file.relativePath);
    } catch (const std::exception &error) {
      skipped.push_back(file.relativePath + " (" + error.what() + ")");
      continue;
    }
    if (plan.functions.empty()) {
      skipped.push_back(file.relativePath + " (no executable functions)");
      continue;
    }
    if (plan.dropped) {
      std::cout << "Warning: " << file.relativePath
                << " has more functions than fit in wasm32 memory; keeping "
                << plan.functions.size() << " and omitting " << plan.dropped
                << ".\n";
    }
    const auto existing = byHash.find(plan.binaryHash);
    if (existing != byHash.end()) {
      plans[existing->second].relativePaths.push_back(file.relativePath);
      continue;
    }
    byHash[plan.binaryHash] = plans.size();
    plans.push_back(std::move(plan));
  }

  size_t binaryFunctions = 0;
  for (const Plan &plan : plans) binaryFunctions += plan.functions.size();
  const unsigned logicalCpus =
      std::max(1u, std::thread::hardware_concurrency());
  const uint64_t queuedWorkers =
      std::min<uint64_t>(opts.jobs, std::max<uint64_t>(1, binaryFunctions));
  std::cout << "Binaries: " << plans.size() << " unique, " << binaryFunctions
            << " function(s) queued across " << queuedWorkers
            << " worker thread(s) (" << logicalCpus << " logical CPUs).\n";
  if (!skipped.empty()) {
    std::cout << "Skipped " << skipped.size() << " ELF file(s): ";
    for (size_t i = 0; i < skipped.size() && i < 3; i++) {
      if (i) std::cout << ", ";
      std::cout << skipped[i];
    }
    if (skipped.size() > 3) std::cout << ", ...";
    std::cout << "\n";
  }
  if (plans.empty())
    throw std::runtime_error("no executable ELF functions found to precache");
  if (opts.dryRun) {
    for (const Plan &plan : plans) {
      std::cout << "  " << plan.relativePath << ": " << plan.functions.size()
                << " function(s)\n";
    }
    std::cout << "Dry run: would write bundles for " << plans.size()
              << " binary(ies) to " << opts.outputDir.string() << "\n";
    return 0;
  }

  std::cout << "Compiling with " << queuedWorkers << " worker threads...\n";
  std::error_code assetEc;
  if (!fs::exists(opts.assetsDir / "amd64.bc", assetEc) ||
      !fs::exists(opts.assetsDir / "builtins.a", assetEc)) {
    throw std::runtime_error("missing precache assets in " + opts.assetsDir.string() +
                             " (need amd64.bc and builtins.a)");
  }
  signal(SIGPIPE, SIG_IGN);
  const int compileResult = compileAll(plans, opts.jobs, opts.assetsDir);
  if (compileResult != 0) return compileResult;

  fs::create_directories(opts.outputDir, ec);
  if (ec)
    throw std::runtime_error("cannot create output directory: " + ec.message());
  std::vector<ManifestBundle> manifestBundles;
  size_t totalCompiled = 0;
  size_t totalFailed = 0;
  uint64_t totalBytes = 0;
  for (Plan &plan : plans) {
    if (plan.compiled.empty()) {
      totalFailed += plan.failures.size();
      continue;
    }
    std::sort(plan.compiled.begin(), plan.compiled.end(),
              [](const CompiledFunction &a, const CompiledFunction &b) {
                return a.memoryBase < b.memoryBase;
              });
    const std::vector<uint8_t> bundle = makeBundle(plan.binaryHash, plan.compiled);
    const std::string bundleRel = plan.relativePath + ".precache";
    const fs::path bundlePath = joinRelative(opts.outputDir, bundleRel);
    fs::create_directories(bundlePath.parent_path(), ec);
    if (ec)
      throw std::runtime_error("cannot create bundle directory: " + ec.message());
    {
      std::ofstream out(bundlePath, std::ios::binary | std::ios::trunc);
      if (!out) throw std::runtime_error("cannot write " + bundlePath.string());
      out.write(reinterpret_cast<const char *>(bundle.data()),
                static_cast<std::streamsize>(bundle.size()));
      if (!out) throw std::runtime_error("cannot write " + bundlePath.string());
    }
    const std::string hash = sha256Hex(bundle);
    totalCompiled += plan.compiled.size();
    totalFailed += plan.failures.size();
    totalBytes += bundle.size();
    for (const std::string &relativePath : plan.relativePaths) {
      manifestBundles.push_back({relativePath, bundleRel, hash, plan.binaryHash,
                                 plan.compiled.size(), plan.failures.size()});
    }
  }
  const fs::path manifestPath = opts.outputDir / "precache.json";
  {
    const std::string json = buildPrecacheManifest(opts.rootfs, manifestBundles);
    std::ofstream out(manifestPath, std::ios::binary | std::ios::trunc);
    if (!out) throw std::runtime_error("cannot write " + manifestPath.string());
    out.write(json.data(), static_cast<std::streamsize>(json.size()));
    if (!out) throw std::runtime_error("cannot write " + manifestPath.string());
  }
  const double elapsed =
      std::chrono::duration<double>(std::chrono::steady_clock::now() - startedAt)
          .count();
  std::cout << "Wrote " << totalCompiled << " precompiled function(s) in "
            << plans.size() << " bundle(s) (" << totalBytes << " bytes) to "
            << opts.outputDir.string() << " in " << std::fixed << std::setprecision(1)
            << elapsed << "s.\n";
  if (totalFailed) {
    std::cout << totalFailed
              << " function(s) could not be precompiled and will fall back on demand.\n";
    size_t printed = 0;
    for (const Plan &plan : plans) {
      for (const FunctionFailure &failure : plan.failures) {
        if (printed >= 5) break;
        std::string firstLine = failure.message;
        const size_t newline = firstLine.find('\n');
        if (newline != std::string::npos) firstLine.resize(newline);
        std::cout << "  " << plan.relativePath << ": " << failure.name
                  << " at 0x" << lowerHex(failure.address) << ": " << firstLine
                  << "\n";
        printed++;
      }
      if (printed >= 5) break;
    }
    if (opts.strict) return 1;
  }
  std::cout << "Manifest: " << manifestPath.string() << "\n";
  return 0;
}

int main(int argc, char **argv) {
  try {
    return runMain(argc, argv);
  } catch (const std::exception &error) {
    std::cerr << "Precache bake failed: " << error.what() << "\n";
    return 1;
  }
}
