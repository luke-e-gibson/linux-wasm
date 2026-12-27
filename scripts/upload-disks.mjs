#!/usr/bin/env node
// Upload streaming .disk images to UploadThing so the deployed app can serve
// them from remote storage, and rewrite public/disks.json with the remote URLs.
//
// Usage:
//   node scripts/upload-disks.mjs [glob ...] [options]
//
// Options:
//   -d, --dir <dir>       Directory scanned when no globs are given (default public/)
//   -g, --glob <pattern>  Glob to upload, repeatable (patterns are relative to cwd)
//       --disks <file>    disks.json to update (default <public>/disks.json)
//       --env <file>      .env file to load UPLOADTHING_TOKEN from (default .env)
//   -n, --dry-run         List matched files and planned changes without uploading
//   -h, --help            Show this help
//
// Environment:
//   UPLOADTHING_TOKEN     UploadThing app token (sk_live_... token from the dashboard)
//
// disks.json entries use:
//   { "name": "...", "local": "/alpine.disk", "global": "https://.../alpine.disk", "init": "/bin/sh" }
//
// Every matched .disk file is uploaded in bulk (all glob matches), and its
// matching entry in disks.json is updated with the remote `global` URL while
// keeping the local `local` URL. Entries using the legacy `url` field are
// migrated to `local`.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { openAsBlob } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UTApi, UTFile } from 'uploadthing/server';

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = join(SCRIPT_ROOT, 'public');

const HELP = `Usage:
  node scripts/upload-disks.mjs [glob ...] [options]

Uploads .disk images to UploadThing and updates disks.json with the remote URL.

Options:
  -d, --dir <dir>       Directory scanned when no globs are given (default public/)
  -g, --glob <pattern>  Glob to upload, repeatable (patterns are relative to cwd)
      --disks <file>    disks.json to update (default <public>/disks.json)
      --env <file>      .env file to load UPLOADTHING_TOKEN from (default .env)
  -n, --dry-run         List matched files and planned changes without uploading
  -h, --help            Show this help

Examples:
  node scripts/upload-disks.mjs
  node scripts/upload-disks.mjs "public/*.disk"
  node scripts/upload-disks.mjs --glob "public/builds/**/*.disk" --dry-run`;

class CliError extends Error {}

function parseArgs(argv) {
  const opts = {
    dir: PUBLIC_DIR,
    globs: [],
    positional: [],
    disks: null,
    envFile: join(SCRIPT_ROOT, '.env'),
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    const takeValue = (name) => {
      if (i + 1 >= argv.length) throw new CliError(`${name} requires a value`);
      return argv[++i];
    };
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      const value = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
      switch (arg) {
        case '--dir': opts.dir = value; break;
        case '--glob': opts.globs.push(value); break;
        case '--disks': opts.disks = value; break;
        case '--env': opts.envFile = value; break;
        default: throw new CliError(`unknown option: ${arg}`);
      }
      continue;
    }
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '-n':
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '-d':
      case '--dir':
        opts.dir = takeValue(arg);
        break;
      case '-g':
      case '--glob':
        opts.globs.push(takeValue(arg));
        break;
      case '--disks':
        opts.disks = takeValue(arg);
        break;
      case '--env':
        opts.envFile = takeValue(arg);
        break;
      default:
        if (arg.startsWith('-')) throw new CliError(`unknown option: ${arg}`);
        opts.positional.push(arg);
        break;
    }
  }
  return opts;
}

function loadEnvFile(file) {
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue;
    let value = rawValue.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const comment = value.indexOf(' #');
      if (comment !== -1) value = value.slice(0, comment).trim();
    }
    process.env[key] = value;
  }
}

function globToRegExp(glob) {
  const normalized = glob.replace(/\\/g, '/');
  let source = '^';
  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i];
    if (char === '*') {
      if (normalized[i + 1] === '*') {
        i++;
        if (normalized[i + 1] === '/') {
          i++;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else if ('.^$+(){}[]|\\'.includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  source += '$';
  return new RegExp(source);
}

function walkFiles(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

function expandGlob(pattern) {
  let absolute = isAbsolute(pattern) ? resolve(pattern) : resolve(process.cwd(), pattern);
  if (!/[*?]/.test(absolute) && existsSync(absolute)) {
    const stats = statSync(absolute);
    if (stats.isFile()) return [absolute];
    if (stats.isDirectory()) {
      absolute = join(absolute, '*.disk');
    }
  }
  const normalized = absolute.replace(/\\/g, '/');
  const segments = normalized.split('/');
  const firstMagic = segments.findIndex((segment) => /[*?]/.test(segment));
  if (firstMagic === -1) return [];
  const walkRoot = segments.slice(0, firstMagic).join('/') || sep;
  const matcher = globToRegExp(normalized);
  const files = [];
  walkFiles(walkRoot, files);
  return files
    .map((file) => file.replace(/\\/g, '/'))
    .filter((file) => matcher.test(file))
    .map((file) => resolve(file));
}

function collectMatches(patterns) {
  const matched = new Set();
  for (const pattern of patterns) {
    const files = expandGlob(pattern);
    if (files.length === 0) {
      console.warn(`No files matched: ${pattern}`);
    }
    for (const file of files) matched.add(file);
  }
  return [...matched].sort();
}

function localUrlFor(file, publicDir) {
  const rel = relative(publicDir, file);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    return `/${rel.split(sep).join('/')}`;
  }
  return `/${basename(file)}`;
}

function defaultDiskName(file) {
  const stem = basename(file).replace(/\.disk$/i, '').replace(/[-_]+/g, ' ');
  return stem.replace(/\b\w/g, (char) => char.toUpperCase());
}

function readDisksJson(file) {
  if (!existsSync(file)) return { disks: [] };
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.disks)) {
    throw new CliError(`${file}: expected an object with a "disks" array`);
  }
  return parsed;
}

function migrateEntry(entry) {
  if (!entry || typeof entry !== 'object' || entry.url === undefined) return entry;
  const { url, name, local, global, init, ...extra } = entry;
  const migrated = {};
  if (name !== undefined) migrated.name = name;
  migrated.local = local ?? url;
  if (global !== undefined) migrated.global = global;
  if (init !== undefined) migrated.init = init;
  return { ...migrated, ...extra };
}

function updateDisksDocument(doc, uploads, publicDir) {
  doc.disks = doc.disks.map(migrateEntry);
  const byLocal = new Map();
  for (const entry of doc.disks) {
    if (typeof entry?.local === 'string') byLocal.set(entry.local, entry);
  }
  for (const upload of uploads) {
    const local = localUrlFor(upload.file, publicDir);
    let entry = byLocal.get(local);
    if (!entry) {
      entry = {
        name: defaultDiskName(upload.file),
        local,
        global: upload.url,
        init: '/bin/sh',
      };
      doc.disks.push(entry);
      byLocal.set(local, entry);
    } else {
      entry.local = local;
      entry.global = upload.url;
    }
  }
  return doc;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    return;
  }

  loadEnvFile(resolve(process.cwd(), '.env'));
  if (resolve(opts.envFile) !== resolve(process.cwd(), '.env')) {
    loadEnvFile(resolve(opts.envFile));
  }
  loadEnvFile(join(SCRIPT_ROOT, '.env'));

  const publicDir = resolve(opts.dir);
  const disksFile = opts.disks ? resolve(opts.disks) : join(publicDir, 'disks.json');
  const patterns = [...opts.globs, ...opts.positional];
  if (patterns.length === 0) {
    patterns.push(join(publicDir, '*.disk'));
  }

  const files = collectMatches(patterns);
  if (files.length === 0) {
    throw new CliError('No .disk files found to upload');
  }

  console.log(`Found ${files.length} disk${files.length === 1 ? '' : 's'}:`);
  for (const file of files) {
    console.log(`  ${relative(process.cwd(), file)} (${formatBytes(statSync(file).size)})`);
  }

  const doc = readDisksJson(disksFile);
  doc.disks = doc.disks.map(migrateEntry);

  if (opts.dryRun) {
    console.log('\nDry run: no files uploaded.');
    const preview = files.map((file) => ({
      file,
      url: `<uploadthing-url-for-${basename(file)}>`,
    }));
    updateDisksDocument(doc, preview, publicDir);
    console.log(JSON.stringify(doc, null, 2));
    return;
  }

  const token = process.env.UPLOADTHING_TOKEN;
  if (!token) {
    throw new CliError('UPLOADTHING_TOKEN is not set (add it to .env or the environment)');
  }
  const utapi = new UTApi({ token });

  const uploads = [];
  for (const file of files) {
    const name = basename(file);
    const size = statSync(file).size;
    process.stdout.write(`Uploading ${name} (${formatBytes(size)})... `);
    try {
      const blob = await openAsBlob(file, { type: 'application/octet-stream' });
      const utFile = new UTFile([blob], name);
      const result = await utapi.uploadFiles(utFile);
      if (result.error) {
        throw new Error(result.error.message || JSON.stringify(result.error));
      }
      const url = result.data.ufsUrl ?? result.data.url;
      uploads.push({ file, url });
      console.log(`OK\n  ${url}`);
    } catch (error) {
      console.log('FAILED');
      throw new CliError(`Failed to upload ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  updateDisksDocument(doc, uploads, publicDir);
  writeFileSync(disksFile, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`\nUpdated ${relative(process.cwd(), disksFile)}`);
}

main().catch((error) => {
  if (error instanceof CliError) {
    console.error(`Error: ${error.message}`);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});
