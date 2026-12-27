#!/usr/bin/env node
// Unpack an OCI image archive into a plain Linux root filesystem folder.
//
// The input is described by a docker-disk.json with type
// "oci-image-builder" (for example docker-disk/docker-disk.json, whose
// "oci.path" points at the image.tar written by docker buildx). Layers are
// applied in manifest order -- honouring OCI whiteouts -- and extracted to a
// directory next to the image archive (out/debian/image.tar ->
// out/debian/image/{bin,etc,usr,...}).
//
// Usage:
//   node scripts/unpack-oci.mjs [docker-disk-dir | docker-disk.json | image.tar] [options]
//
// Options:
//   -o, --output <dir>  Output folder (default: alongside the image, named
//                       after the archive without its extension)
//   -f, --force         Clear the output folder first if it already exists
//   -n, --dry-run       Print the plan without extracting anything
//   -h, --help          Show this help
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  chmodSync,
  linkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const HELP = `Usage:
  node scripts/unpack-oci.mjs [docker-disk-dir | docker-disk.json | image.tar] [options]

Unpacks the OCI image named by a docker-disk.json ("type": "oci-image-builder")
into a normal Linux system folder structure: the image layers are applied in
order (with OCI whiteouts) under one output directory containing bin/, etc/,
usr/, and so on.

With no argument it reads docker-disk/docker-disk.json from this repository.
The default output is next to the image archive itself: for
docker-disk/out/image.tar that is docker-disk/out/image/.

Options:
  -o, --output <dir>  Output folder (default: alongside the image archive)
  -f, --force         Clear the output folder first if it already exists
  -n, --dry-run       Print the plan without extracting anything
  -h, --help          Show this help

Examples:
  node scripts/unpack-oci.mjs docker-disk
  node scripts/unpack-oci.mjs docker-disk/docker-disk.json --force
  node scripts/unpack-oci.mjs docker-disk --output docker-disk/out/rootfs`;

class CliError extends Error {}

function parseArgs(argv) {
  const opts = { positional: [], output: null, force: false, dryRun: false, help: false };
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
      case '-f':
      case '--force':
        opts.force = true;
        break;
      case '-n':
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '-o':
      case '--output':
        opts.output = takeValue(arg);
        break;
      default:
        if (arg.startsWith('-')) throw new CliError(`unknown option: ${arg}`);
        opts.positional.push(arg);
    }
  }
  if (opts.positional.length > 1) {
    throw new CliError(`expected at most one input, got: ${opts.positional.join(' ')}`);
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Input resolution: docker-disk.json ("oci-image-builder") or a bare .tar
// ---------------------------------------------------------------------------

function resolveInput(positional) {
  if (positional.length === 0) {
    const configPath = join(SCRIPT_ROOT, 'docker-disk', 'docker-disk.json');
    return readConfig(configPath);
  }
  const input = resolve(positional[0]);
  if (!existsSync(input)) throw new CliError(`input does not exist: ${input}`);
  const stat = lstatSync(input);
  if (stat.isDirectory()) return readConfig(join(input, 'docker-disk.json'));
  if (input.endsWith('.json')) return readConfig(input);
  return { configPath: null, ociPath: input };
}

function readConfig(configPath) {
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    throw new CliError(`failed to read ${configPath}: ${error.message}`);
  }
  if (!config || config.type !== 'oci-image-builder') {
    throw new CliError(
      `${configPath}: expected "type": "oci-image-builder", got ${JSON.stringify(config?.type)}`,
    );
  }
  const ociPathSpec = config?.oci?.path;
  if (typeof ociPathSpec !== 'string' || !ociPathSpec) {
    throw new CliError(`${configPath}: missing "oci.path"`);
  }
  const configDir = dirname(resolve(configPath));
  const ociPath = isAbsolute(ociPathSpec) ? resolve(ociPathSpec) : resolve(configDir, ociPathSpec);
  return { configPath: resolve(configPath), ociPath };
}

function defaultOutputDir(ociPath) {
  const stem = basename(ociPath).replace(/\.(tar\.gz|tar\.zst|tgz|tar|oci)$/i, '');
  return join(dirname(ociPath), stem || 'rootfs');
}

// ---------------------------------------------------------------------------
// Minimal tar reader (ustar + GNU long names + pax extended headers)
// ---------------------------------------------------------------------------

function readTarString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

function readTarNumber(buf, start, length) {
  if (buf[start] & 0x80) {
    // Base-256 (binary) encoding used by GNU tar for very large values.
    let value = BigInt(buf[start] & 0x7f);
    for (let i = start + 1; i < start + length; i++) value = (value << 8n) | BigInt(buf[i]);
    return Number(value);
  }
  const text = readTarString(buf, start, length).trim();
  return text ? Number.parseInt(text, 8) : 0;
}

function parsePax(data) {
  const result = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(data.subarray(offset, space).toString('utf8'), 10);
    if (!length || length < 2) break;
    const record = data.subarray(offset, offset + length).toString('utf8').replace(/\n$/, '');
    const eq = record.indexOf('=');
    if (eq !== -1) result[record.slice(space - offset + 1, eq)] = record.slice(eq + 1);
    offset += length;
  }
  return result;
}

function parseTar(buffer) {
  const entries = [];
  let pendingName = null;
  let pendingLinkName = null;
  let pendingPaxPath = null;
  let pendingPaxLinkPath = null;
  for (let offset = 0; offset + 512 <= buffer.length;) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break; // end-of-archive blocks
    const size = readTarNumber(header, 124, 12);
    const dataStart = offset + 512;
    const data = buffer.subarray(dataStart, dataStart + size);
    const type = String.fromCharCode(header[156]);
    const magic = readTarString(header, 257, 6);
    let name = readTarString(header, 0, 100);
    if (magic.startsWith('ustar')) {
      const prefix = readTarString(header, 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    let linkName = readTarString(header, 157, 100);
    const mode = readTarNumber(header, 100, 8);
    const mtime = readTarNumber(header, 136, 12);

    if (type === 'L') {
      pendingName = data.toString('utf8').replace(/\0.*$/s, '');
    } else if (type === 'K') {
      pendingLinkName = data.toString('utf8').replace(/\0.*$/s, '');
    } else if (type === 'x') {
      const pax = parsePax(data);
      pendingPaxPath = pax.path ?? null;
      pendingPaxLinkPath = pax.linkpath ?? null;
    } else if (type === 'g') {
      // Global pax header: nothing here overrides per-entry paths.
    } else {
      entries.push({
        name: pendingName || pendingPaxPath || name,
        linkName: pendingLinkName || pendingPaxLinkPath || linkName,
        type,
        mode,
        mtime,
        data,
      });
      pendingName = pendingLinkName = pendingPaxPath = pendingPaxLinkPath = null;
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

// ---------------------------------------------------------------------------
// OCI image layout: index.json -> manifest blob -> layer blobs
// ---------------------------------------------------------------------------

function parseDigest(digest) {
  const match = /^([a-z0-9]+):([0-9a-f]+)$/i.exec(String(digest ?? ''));
  if (!match) throw new CliError(`unsupported blob digest: ${digest}`);
  return { algorithm: match[1].toLowerCase(), hex: match[2].toLowerCase() };
}

function verifyDigest(buffer, digest, what) {
  const { algorithm, hex } = parseDigest(digest);
  const actual = createHash(algorithm).update(buffer).digest('hex');
  if (actual !== hex) throw new CliError(`${what}: digest mismatch for ${digest}`);
}

function blobPath(blobs, digest) {
  const { algorithm, hex } = parseDigest(digest);
  return blobs.get(`blobs/${algorithm}/${hex}`);
}

function selectManifest(index) {
  const manifests = Array.isArray(index?.manifests) ? index.manifests : [];
  if (manifests.length === 0) throw new CliError('OCI index.json has no manifests');
  const hostArch = process.arch === 'x64' ? 'amd64' : process.arch;
  const usable = manifests.filter((m) => !m.platform || m.platform.os === 'linux' || !m.platform.os);
  const pool = usable.length ? usable : manifests;
  return (
    pool.find((m) => m.platform?.architecture === hostArch) ||
    pool.find((m) => m.platform?.architecture === 'amd64') ||
    pool[0]
  );
}

function decompressLayer(mediaType, buffer, what) {
  const type = mediaType ?? '';
  try {
    if (type.includes('+gzip') || (buffer[0] === 0x1f && buffer[1] === 0x8b)) {
      return gunzipSync(buffer);
    }
    if (type.includes('+zstd') || (buffer[0] === 0x28 && buffer[1] === 0xb5)) {
      if (typeof zstdDecompressSync !== 'function') {
        throw new Error('this Node.js build has no zstd decompression support');
      }
      return zstdDecompressSync(buffer);
    }
    if (type.includes('tar') || type === '') return buffer;
  } catch (error) {
    throw new CliError(`${what}: failed to decompress layer (${error.message})`);
  }
  throw new CliError(`${what}: unsupported layer mediaType "${type}"`);
}

function loadOciImage(ociPath) {
  if (!existsSync(ociPath)) {
    throw new CliError(
      `OCI image not found: ${ociPath}\nBuild it first (see docker-disk/build.json), e.g.:\n` +
      `  docker buildx build -f docker-disk/image.Dockerfile --output type=oci,dest=${ociPath} docker-disk`,
    );
  }
  let outer = readFileSync(ociPath);
  if (outer[0] === 0x1f && outer[1] === 0x8b) outer = gunzipSync(outer);
  const blobs = new Map();
  for (const entry of parseTar(outer)) {
    const name = entry.name.replace(/^\.\//, '');
    if (entry.type === '0' || entry.type === '\0' || entry.type === '') blobs.set(name, entry.data);
  }

  const indexData = blobs.get('index.json');
  if (!indexData) throw new CliError(`${ociPath}: not an OCI image layout (no index.json)`);
  const descriptor = selectManifest(JSON.parse(indexData.toString('utf8')));

  const manifestData = blobPath(blobs, descriptor.digest);
  if (!manifestData) throw new CliError(`manifest blob ${descriptor.digest} missing from ${ociPath}`);
  if (descriptor.size !== undefined && manifestData.length !== descriptor.size) {
    throw new CliError(`manifest blob ${descriptor.digest}: size mismatch`);
  }
  verifyDigest(manifestData, descriptor.digest, 'manifest');
  const manifest = JSON.parse(manifestData.toString('utf8'));

  if (!Array.isArray(manifest.layers) || manifest.layers.length === 0) {
    throw new CliError(`manifest ${descriptor.digest} has no layers`);
  }
  // Verify every blob up front so a corrupt archive never destroys an
  // existing extracted rootfs.
  if (manifest.config?.digest) {
    const configData = blobPath(blobs, manifest.config.digest);
    if (!configData) throw new CliError(`config blob ${manifest.config.digest} missing from ${ociPath}`);
    verifyDigest(configData, manifest.config.digest, 'config');
  }
  for (const [i, layer] of manifest.layers.entries()) {
    const data = blobPath(blobs, layer.digest);
    if (!data) throw new CliError(`layer ${i} blob ${layer.digest} missing from ${ociPath}`);
    verifyDigest(data, layer.digest, `layer ${i}`);
  }
  return { manifest, descriptor, blobs };
}

// ---------------------------------------------------------------------------
// Layer application (with OCI whiteouts)
// ---------------------------------------------------------------------------

function safeRelative(name, what) {
  let rel = name.replace(/^\.\//, '');
  while (rel.startsWith('./')) rel = rel.slice(2);
  rel = rel.replace(/^\/+/, '');
  if (!rel || rel === '.') return '';
  const parts = rel.split('/');
  if (parts.some((p) => p === '..') || /^[A-Za-z]:$/.test(parts[0])) {
    throw new CliError(`${what}: unsafe path "${name}" escapes the output folder`);
  }
  return parts.filter(Boolean).join('/');
}

function removeExisting(dest) {
  let stat;
  try {
    stat = lstatSync(dest);
  } catch {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) unlinkSync(dest);
  else rmSync(dest, { recursive: true, force: true });
}

function ensureParent(dest) {
  mkdirSync(dirname(dest), { recursive: true });
}

function tryChmod(dest, mode) {
  if (!mode) return;
  try {
    chmodSync(dest, mode);
  } catch {
    // Directory/file modes are best-effort on hosts without POSIX modes.
  }
}

const WINDOWS_INVALID_CHARS = /[<>:"|?*\x00-\x1f]/;
const WINDOWS_RESERVED_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function isHostInvalidPath(rel) {
  if (process.platform !== 'win32') return false;
  return rel.split('/').some((part) =>
    !part || WINDOWS_INVALID_CHARS.test(part) || /[ .]$/.test(part) ||
    WINDOWS_RESERVED_NAMES.test(part));
}

function applyLayer(outputDir, rawLayer, layerIndex, stats, dirModes) {
  const what = `layer ${layerIndex}`;
  const entries = parseTar(rawLayer);
  const resolved = [];
  for (const entry of entries) {
    const rel = safeRelative(entry.name, what);
    const base = rel.split('/').pop();
    resolved.push({ entry, rel, base });
  }

  // Pass 1: whiteouts delete paths from lower layers only.
  for (const { rel, base } of resolved) {
    if (isHostInvalidPath(rel)) continue;
    if (base === '.wh..wh..opq') {
      const dirRel = rel.slice(0, rel.length - base.length).replace(/\/$/, '');
      const dir = dirRel ? join(outputDir, ...dirRel.split('/')) : outputDir;
      try {
        for (const child of readdirSync(dir, { withFileTypes: true })) {
          removeExisting(join(dir, child.name));
          stats.whiteouts++;
        }
      } catch {
        // Directory does not exist in lower layers: nothing to hide.
      }
    } else if (base.startsWith('.wh.')) {
      const targetRel = [...rel.split('/').slice(0, -1), base.slice(4)].join('/');
      if (targetRel) {
        removeExisting(join(outputDir, ...targetRel.split('/')));
        stats.whiteouts++;
      }
    }
  }

  // Pass 2: extract the layer's own entries.
  for (const { entry, rel, base } of resolved) {
    if (!rel || base.startsWith('.wh.')) continue;
    if (isHostInvalidPath(rel)) {
      stats.skippedInvalid.push(rel);
      continue;
    }
    const dest = join(outputDir, ...rel.split('/'));
    const mode = entry.mode & 0o7777;

    if (entry.type === '5') {
      try {
        if (lstatSync(dest) && !lstatSync(dest).isDirectory()) removeExisting(dest);
      } catch { /* does not exist yet */ }
      mkdirSync(dest, { recursive: true });
      if (mode) dirModes.push({ dest, mode });
      stats.directories++;
    } else if (entry.type === '0' || entry.type === '\0' || entry.type === '' || entry.type === '7') {
      ensureParent(dest);
      removeExisting(dest);
      writeFileSync(dest, entry.data);
      tryChmod(dest, mode || 0o644);
      if (entry.mtime) {
        try { utimesSync(dest, entry.mtime, entry.mtime); } catch { /* best effort */ }
      }
      stats.files++;
    } else if (entry.type === '2') {
      ensureParent(dest);
      removeExisting(dest);
      try {
        symlinkSync(entry.linkName, dest);
      } catch (error) {
        // Windows without symlink privilege: fall back to a copy of the
        // target inside the rootfs so unpacking still completes.
        const targetRel = entry.linkName.startsWith('/')
          ? safeRelative(entry.linkName, what)
          : safeRelative(join(dirname(rel), entry.linkName).replaceAll(sep, '/'), what);
        const target = targetRel ? join(outputDir, ...targetRel.split('/')) : null;
        let copied = false;
        try {
          if (target && lstatSync(target).isFile()) {
            copyFileSync(target, dest);
            copied = true;
          }
        } catch { /* not copyable */ }
        if (!copied) {
          if (targetRel && isHostInvalidPath(targetRel)) {
            stats.skippedInvalid.push(rel);
            continue;
          }
          throw new CliError(`${what}: cannot create symlink ${rel} -> ${entry.linkName}: ${error.message}`);
        }
        stats.symlinkFallbacks++;
      }
      stats.symlinks++;
    } else if (entry.type === '1') {
      const targetRel = safeRelative(entry.linkName, what);
      const target = targetRel ? join(outputDir, ...targetRel.split('/')) : null;
      ensureParent(dest);
      removeExisting(dest);
      let linked = false;
      try {
        if (target && lstatSync(target).isFile()) {
          linkSync(target, dest);
          linked = true;
        }
      } catch { /* fall through to copy */ }
      if (!linked) {
        if (target && existsSync(target) && lstatSync(target).isFile()) copyFileSync(target, dest);
        else {
          stats.skippedHardlinks.push(rel);
          continue;
        }
      }
      stats.hardlinks++;
    } else if (entry.type === '3' || entry.type === '4' || entry.type === '6') {
      // Device/fifo nodes cannot be created on every host (and need mknod
      // privileges on POSIX). The runtime provides /dev/null and /dev/zero.
      stats.skippedSpecial.push(rel);
    } else if (entry.type === 'S') {
      throw new CliError(`${what}: sparse tar entries are not supported (${rel})`);
    } else {
      stats.skippedSpecial.push(rel);
    }
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function prepareOutputDir(outputDir, ociPath, force) {
  const resolved = resolve(outputDir);
  if (resolved === resolve(sep)) throw new CliError(`refusing to use filesystem root as output: ${resolved}`);
  const ociResolved = resolve(ociPath);
  if (ociResolved === resolved || ociResolved.startsWith(`${resolved}${sep}`)) {
    throw new CliError(`output folder ${resolved} would contain the OCI image itself; choose another --output`);
  }
  if (existsSync(resolved)) {
    const stat = lstatSync(resolved);
    const nonEmpty = stat.isDirectory() && readdirSync(resolved).length > 0;
    if (!stat.isDirectory() || nonEmpty) {
      if (!force) {
        throw new CliError(
          `output folder already exists and is not empty: ${resolved}\n` +
          'Re-run with --force to clear it and unpack again.',
        );
      }
      removeExisting(resolved);
    }
  }
  mkdirSync(resolved, { recursive: true });
  return resolved;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    return;
  }
  const { configPath, ociPath } = resolveInput(opts.positional);
  const outputDir = opts.output ? resolve(opts.output) : defaultOutputDir(ociPath);

  const startedAt = Date.now();
  const { manifest, descriptor, blobs } = loadOciImage(ociPath);

  console.log(`OCI image:  ${ociPath}`);
  if (configPath) console.log(`Config:     ${configPath}`);
  console.log(`Manifest:   ${descriptor.digest} (${manifest.layers.length} layer${manifest.layers.length === 1 ? '' : 's'})`);
  console.log(`Output:     ${outputDir}`);

  if (opts.dryRun) {
    console.log('Dry run: nothing extracted.');
    return;
  }

  const destDir = prepareOutputDir(outputDir, ociPath, opts.force);
  const stats = {
    files: 0, directories: 0, symlinks: 0, hardlinks: 0,
    whiteouts: 0, symlinkFallbacks: 0, skippedSpecial: [], skippedHardlinks: [],
    skippedInvalid: [],
  };
  const dirModes = [];
  manifest.layers.forEach((layer, index) => {
    const compressed = blobPath(blobs, layer.digest);
    const raw = decompressLayer(layer.mediaType, compressed, `layer ${index}`);
    applyLayer(destDir, raw, index, stats, dirModes);
  });
  // Apply directory modes deepest-first, after their contents exist.
  for (const { dest, mode } of [...dirModes].sort((a, b) => b.dest.length - a.dest.length)) {
    tryChmod(dest, mode);
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `Unpacked ${stats.files} file(s), ${stats.directories} dir(s), ` +
    `${stats.symlinks} symlink(s), ${stats.hardlinks} hardlink(s)` +
    (stats.whiteouts ? `, ${stats.whiteouts} whiteout(s)` : '') +
    ` in ${elapsed}s.`,
  );
  if (stats.symlinkFallbacks) {
    console.log(`  note: ${stats.symlinkFallbacks} symlink(s) fell back to copies (host symlink creation unavailable)`);
  }
  if (stats.skippedSpecial.length) {
    console.log(`  note: skipped ${stats.skippedSpecial.length} device/fifo node(s): ${stats.skippedSpecial.slice(0, 5).join(', ')}${stats.skippedSpecial.length > 5 ? ', ...' : ''}`);
  }
  if (stats.skippedHardlinks.length) {
    console.log(`  note: skipped ${stats.skippedHardlinks.length} hardlink(s) with missing targets: ${stats.skippedHardlinks.slice(0, 5).join(', ')}${stats.skippedHardlinks.length > 5 ? ', ...' : ''}`);
  }
  if (stats.skippedInvalid.length) {
    console.log(`  note: skipped ${stats.skippedInvalid.length} path(s) with names invalid on this host: ${stats.skippedInvalid.slice(0, 5).join(', ')}${stats.skippedInvalid.length > 5 ? ', ...' : ''}`);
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
