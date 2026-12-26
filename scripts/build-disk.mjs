#!/usr/bin/env node
// Pack a Linux root filesystem into a single streaming .disk file.
//
// Layout:
//   [0,16)    header: "LWDSK001" + format version + index length
//   [16,...)  JSON index of everything the disk contains: for each path its
//             type, mode, symlink target, and for files the byte ranges of
//             its chunks (plus the range+hash of a precached bundle)
//   [...]     chunk blobs, in index order
//
// The runtime fetches the header+index first, then selectively
// range-requests chunks of the files the guest actually uses.
//
// Source: the unpacked rootfs folder from scripts/unpack-oci.mjs
// (default docker-disk/out/image, or the positional argument).
//
// Usage:
//   node scripts/build-disk.mjs [rootfs-dir] [options]
//
// Options:
//   -o, --output <file>     Output .disk (default public/disk.disk)
//       --chunk-size <n>    File chunk size in bytes (default 262144)
//   -n, --dry-run           Report the plan without writing the .disk
//   -h, --help              Show this help
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  readdirSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAGIC = 'LWDSK001';
const HEADER_SIZE = 16;
const DEFAULT_CHUNK_SIZE = 256 << 10;

const HELP = `Usage:
  node scripts/build-disk.mjs [rootfs-dir] [options]

Packs an unpacked OCI rootfs folder (see scripts/unpack-oci.mjs) into one
.disk file: header + JSON index of contents first, then file chunks that the
runtime range-fetches selectively.

Options:
  -o, --output <file>     Output .disk (default public/disk.disk)
      --chunk-size <n>    File chunk size in bytes (default 262144)
  -n, --dry-run           Report the plan without writing the .disk
  -h, --help              Show this help

Examples:
  node scripts/build-disk.mjs
  node scripts/build-disk.mjs docker-disk/out/image --chunk-size 65536
  pnpm unpack:oci && pnpm build:disk`;

class CliError extends Error {}

function parseArgs(argv) {
  const opts = {
    positional: [], output: join(SCRIPT_ROOT, 'public', 'disk.disk'),
    chunkSize: DEFAULT_CHUNK_SIZE, dryRun: false, help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inline;
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      inline = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const takeValue = (name) => {
      if (inline !== undefined) return inline;
      if (i + 1 >= argv.length) throw new CliError(`${name} requires a value`);
      return argv[++i];
    };
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '-n':
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '-o':
      case '--output':
        opts.output = resolve(takeValue(arg));
        break;
      case '--chunk-size': {
        const value = takeValue(arg);
        if (!/^\d+$/.test(value) || Number(value) < 1) {
          throw new CliError(`invalid --chunk-size: ${value} (expected a positive byte count)`);
        }
        opts.chunkSize = Number(value);
        break;
      }
      default:
        if (arg.startsWith('-')) throw new CliError(`unknown option: ${arg}`);
        opts.positional.push(arg);
    }
  }
  if (opts.positional.length > 1) {
    throw new CliError(`expected at most one rootfs folder, got: ${opts.positional.join(' ')}`);
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Source collection
// ---------------------------------------------------------------------------

function safeRelative(path, what) {
  const parts = String(path).split('/');
  if (!path || path.startsWith('/') || path.includes('\0') ||
      parts.some((p) => !p || p === '.' || p === '..' || p.includes('\\'))) {
    throw new CliError(`${what}: invalid path "${path}"`);
  }
  return parts.join('/');
}

// Windows hosts store POSIX modes poorly and encode symlink targets with
// backslashes (absolute ones anchored at a drive root); normalize both so
// the packed disk describes the Linux tree, not the host's view of it.
function hostMode(stat, kind) {
  let mode = stat.mode & 0o7777;
  if (process.platform === 'win32') {
    if (kind === 'directory') return mode === 0o777 || !mode ? 0o755 : mode;
    if (kind === 'symlink') return 0o777;
    if (kind === 'file') {
      const fd = openSync(stat.hostPath, 'r');
      try {
        const head = Buffer.alloc(4);
        const read = readSync(fd, head, 0, 4, 0);
        const isElf = read >= 4 && head[0] === 0x7f && head.toString('ascii', 1, 4) === 'ELF';
        const isScript = read >= 2 && head[0] === 0x23 && head[1] === 0x21; // '#!'
        return isElf || isScript ? 0o755 : 0o644;
      } finally {
        closeSync(fd);
      }
    }
  }
  return mode || (kind === 'directory' ? 0o755 : 0o644);
}

function normalizeLinkTarget(target) {
  let result = target.replaceAll('\\', '/');
  if (/^[A-Za-z]:\//.test(result)) result = result.slice(2); // C:/bin/sh -> /bin/sh
  return result;
}

function collectRootfs(rootDir, entries, skipped) {
  const root = resolve(rootDir);
  const walk = (relDir) => {
    const dirents = readdirSync(relDir ? join(root, ...relDir.split('/')) : root, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      const rel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const hostPath = join(root, ...rel.split('/'));
      const stat = lstatSync(hostPath);
      const tagged = { ...stat, hostPath };
      const mtime = stat.mtimeMs ? Math.floor(stat.mtimeMs / 1000) : 0;
      if (stat.isSymbolicLink()) {
        entries.set(rel, {
          type: 'symlink', mode: 0o777, mtime,
          target: normalizeLinkTarget(readlinkSync(hostPath)),
        });
      } else if (stat.isDirectory()) {
        entries.set(rel, { type: 'directory', mode: hostMode(tagged, 'directory'), mtime });
        walk(rel);
      } else if (stat.isFile()) {
        entries.set(rel, {
          type: 'file', mode: hostMode(tagged, 'file'), mtime, hostPath, size: stat.size,
        });
      } else {
        skipped.push(rel);
      }
    }
  };
  walk('');
}

// ---------------------------------------------------------------------------
// Hashing / chunk planning
// ---------------------------------------------------------------------------

function planFileChunks(hostPath, chunkSize) {
  const fd = openSync(hostPath, 'r');
  try {
    const size = fstatSync(fd).size;
    const fileHash = createHash('sha256');
    const chunks = [];
    const buffer = Buffer.alloc(chunkSize);
    for (let offset = 0; offset < size;) {
      let filled = 0;
      while (filled < chunkSize) {
        const read = readSync(fd, buffer, filled, chunkSize - filled, offset + filled);
        if (read === 0) break;
        filled += read;
      }
      if (!filled) break;
      const data = buffer.subarray(0, filled);
      fileHash.update(data);
      chunks.push({
        hostPath, fileOffset: offset, length: filled,
        sha256: createHash('sha256').update(data).digest('hex'),
      });
      offset += filled;
    }
    return { size, sha256: fileHash.digest('hex'), chunks };
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// Layout: assign absolute .disk offsets, iterate the index until it fits
// ---------------------------------------------------------------------------

function buildIndex(entries, chunkSize, assumedManifestLength) {
  // Unique blob segments, in the order they will be written.
  const segments = [];
  const fileSegmentByHash = new Map();
  const precacheSegmentByHash = new Map();
  let offset = HEADER_SIZE + assumedManifestLength;
  const assign = (key, segment) => {
    const assigned = { ...segment, offset };
    offset += segment.length;
    segments.push(assigned);
    key.set(segment.dedupeKey, assigned);
    return assigned;
  };

  const indexEntries = {};
  for (const rel of [...entries.keys()].sort()) {
    const entry = entries.get(rel);
    if (entry.type === 'directory') {
      indexEntries[rel] = { type: 'directory', mode: entry.mode, ...(entry.mtime ? { mtime: entry.mtime } : {}) };
      continue;
    }
    if (entry.type === 'symlink') {
      indexEntries[rel] = { type: 'symlink', mode: entry.mode, target: entry.target };
      continue;
    }
    let fileSegments = fileSegmentByHash.get(entry.plan.sha256);
    if (!fileSegments) {
      fileSegments = entry.plan.chunks.map((chunk) => assign(fileSegmentByHash, {
        hostPath: chunk.hostPath, fileOffset: chunk.fileOffset, length: chunk.length,
        dedupeKey: entry.plan.sha256,
      }));
      // Re-key: every chunk of this file maps to the same segment list.
      fileSegmentByHash.set(entry.plan.sha256, fileSegments);
    }
    const chunks = entry.plan.chunks.map((chunk, i) => ({
      offset: fileSegments[i].offset, length: chunk.length, sha256: chunk.sha256,
    }));
    const planned = {
      type: 'file', mode: entry.mode, size: entry.plan.size, sha256: entry.plan.sha256, chunks,
      ...(entry.mtime ? { mtime: entry.mtime } : {}),
    };
    if (entry.precached) {
      let segment = precacheSegmentByHash.get(entry.precached.hash);
      if (!segment) {
        segment = assign(precacheSegmentByHash, {
          hostPath: entry.precached.hostPath, fileOffset: 0,
          length: entry.precached.size, dedupeKey: entry.precached.hash,
        });
      }
      planned.precached = { offset: segment.offset, length: segment.length, hash: entry.precached.hash };
    }
    indexEntries[rel] = planned;
  }

  const manifest = { format: 1, chunkSize, entries: indexEntries };
  return { manifest, segments, totalSize: offset };
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

function writeAll(fd, buffer) {
  let written = 0;
  while (written < buffer.length) {
    written += writeSync(fd, buffer, written, buffer.length - written, null);
  }
}

function writeSegment(fd, segment) {
  const src = openSync(segment.hostPath, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(segment.length, 1 << 20) || 1);
    let done = 0;
    while (done < segment.length) {
      const wanted = Math.min(buffer.length, segment.length - done);
      let filled = 0;
      while (filled < wanted) {
        const read = readSync(src, buffer, filled, wanted - filled, segment.fileOffset + done + filled);
        if (read === 0) throw new CliError(`short read on ${segment.hostPath}`);
        filled += read;
      }
      writeAll(fd, buffer.subarray(0, filled));
      done += filled;
    }
  } finally {
    closeSync(src);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    return;
  }
  const startedAt = Date.now();
  const entries = new Map();
  const skipped = [];

  const rootfsDir = opts.positional[0]
    ? resolve(opts.positional[0])
    : join(SCRIPT_ROOT, 'docker-disk', 'out', 'image');
  if (!existsSync(rootfsDir)) {
    throw new CliError(
      `rootfs folder does not exist: ${rootfsDir}\nRun pnpm unpack:oci first (or pass a rootfs folder).`,
    );
  }
  collectRootfs(rootfsDir, entries, skipped);
  if (entries.size === 0) throw new CliError(`rootfs folder is empty: ${rootfsDir}`);

  const output = resolve(opts.output);
  if (output === rootfsDir || output.startsWith(`${rootfsDir}${sep}`)) {
    throw new CliError(`output ${output} is inside the rootfs ${rootfsDir}; choose another --output`);
  }

  // Plan chunks (one read pass over every source file).
  for (const entry of entries.values()) {
    if (entry.type !== 'file') continue;
    entry.plan = planFileChunks(entry.hostPath, opts.chunkSize);
  }

  // The index length depends on the offsets inside it; iterate to a fixpoint.
  let assumed = 4096;
  let layout;
  let manifestBytes;
  for (let attempt = 0; attempt < 20; attempt++) {
    layout = buildIndex(entries, opts.chunkSize, assumed);
    manifestBytes = Buffer.from(JSON.stringify(layout.manifest), 'utf8');
    if (manifestBytes.length === assumed) break;
    assumed = manifestBytes.length;
    if (attempt === 19) throw new CliError('could not stabilize .disk index layout');
  }

  const counts = { file: 0, directory: 0, symlink: 0 };
  for (const entry of entries.values()) counts[entry.type]++;

  console.log(`Rootfs:   ${rootfsDir}`);
  console.log(`Entries:  ${counts.file} file(s), ${counts.directory} dir(s), ${counts.symlink} symlink(s)`);
  console.log(`Index:    ${manifestBytes.length} byte(s) at offset ${HEADER_SIZE}`);
  console.log(`Output:   ${output}`);

  if (opts.dryRun) {
    console.log(`Dry run: would write ${layout.totalSize} byte(s); nothing written.`);
    return;
  }

  mkdirSync(dirname(output), { recursive: true });
  const fd = openSync(output, 'w');
  try {
    const header = Buffer.alloc(HEADER_SIZE);
    header.write(MAGIC, 0, 'ascii');
    header.writeUInt32LE(1, 8);
    header.writeUInt32LE(manifestBytes.length, 12);
    writeAll(fd, header);
    writeAll(fd, manifestBytes);
    for (const segment of layout.segments) writeSegment(fd, segment);
  } finally {
    closeSync(fd);
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `Wrote ${layout.totalSize} byte(s) (${layout.segments.length} blob segment(s)) in ${elapsed}s.`,
  );
  if (skipped.length) {
    console.log(`  note: skipped ${skipped.length} special file(s): ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ', ...' : ''}`);
  }
}

try {
  main();
} catch (error) {
  if (error instanceof CliError) {
    console.error(`error: ${error.message}`);
    process.exit(2);
  }
  console.error(error?.stack || String(error));
  process.exit(1);
}
