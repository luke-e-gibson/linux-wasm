#!/usr/bin/env node
// Native package build automation driven by build.json files found anywhere
// under the project root (for example native/<package>/build.json).
//
// Usage:
//   node scripts/build-native.mjs [packages...] [options]
//   node scripts/build-native.mjs clean [packages...] [options]
//
// Options:
//   -f, --force        Rebuild even when every artifact is already present
//       --precache     Set the condition variable `precache` to true
//   -D, --define k=v   Set a condition / interpolation variable (repeatable)
//   -n, --dry-run      Print the plan without running any steps
//       --list         List packages, dependencies, artifacts and build status
//   -v, --verbose      Stream command output while building
//       --no-progress  Disable the progress bar
//       --root <dir>   Project root (defaults to the repository root)
//   -h, --help         Show this help
//
// Packages may declare `"dependsOn": ["other-package"]`. Dependencies are
// validated, built first (topological order), selected automatically when
// building a dependent, and invalidate dependents when their inputs change.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const HELP = `Usage:
  node scripts/build-native.mjs [packages...] [options]
  node scripts/build-native.mjs clean [packages...] [options]

Builds native packages described by a build.json anywhere under the project
root (for example native/<package>/build.json or docker-disk/build.json).
Every step, including steps nested inside a sub-build, can declare its own
"artifacts" list. build.lock records each step's input hash separately, so a
step is skipped when its artifacts exist and its inputs, upstream steps, and
options are unchanged. Missing artifacts, changed inputs, --force, or a
rewritten build.json rebuild only the affected steps and their downstream steps;
unrelated sibling sub-builds are left alone. A package can declare
"dependsOn": ["package", ...]; dependencies are built first and their input
changes invalidate the dependent package too.

Options:
  -f, --force        Rebuild even when artifacts and build.lock are current
      --clean        Remove artifacts and build.lock instead of building
      --precache     Set the condition variable 'precache' to true
  -D, --define k=v   Set a condition / interpolation variable (repeatable)
  -n, --dry-run      Print the plan without running any steps
      --list         List packages, dependencies, artifacts and build status
  -v, --verbose      Stream command output while building
      --no-progress  Disable the progress bar
      --root <dir>   Project root (defaults to the repository root)
  -h, --help         Show this help

Examples:
  node scripts/build-native.mjs lua
  node scripts/build-native.mjs irc
  node scripts/build-native.mjs lua --precache
  node scripts/build-native.mjs clean lua
  node scripts/build-native.mjs clean
  node scripts/build-native.mjs --list
  node scripts/build-native.mjs all --force`;

class CliError extends Error {}

function parseValue(text) {
  const trimmed = text.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) return Number(trimmed);
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseArgs(argv) {
  const opts = {
    root: SCRIPT_ROOT,
    packages: [],
    defines: {},
    force: false,
    dryRun: false,
    verbose: false,
    list: false,
    clean: false,
    progress: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inlineValue;
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      inlineValue = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const takeValue = (name) => {
      if (inlineValue !== undefined) return inlineValue;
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
      case '-v':
      case '--verbose':
        opts.verbose = true;
        break;
      case '--list':
        opts.list = true;
        break;
      case '--clean':
        opts.clean = true;
        break;
      case '--no-progress':
        opts.progress = false;
        break;
      case '--precache':
        opts.defines.precache = true;
        break;
      case '--no-precache':
        opts.defines.precache = false;
        break;
      case '--all':
        opts.packages = [];
        break;
      case '--root':
        opts.root = resolve(takeValue('--root'));
        break;
      case '-D':
      case '--define': {
        const definition = takeValue(arg);
        const eq = definition.indexOf('=');
        if (eq === -1) {
          opts.defines[definition.trim()] = true;
        } else {
          const key = definition.slice(0, eq).trim();
          if (!key) throw new CliError(`invalid define: ${definition}`);
          opts.defines[key] = parseValue(definition.slice(eq + 1));
        }
        break;
      }
      default:
        if (arg.startsWith('-')) throw new CliError(`unknown option: ${arg}`);
        if (arg === 'clean' && !opts.clean) {
          opts.clean = true;
        } else {
          opts.packages.push(arg);
        }
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// build.json loading
// ---------------------------------------------------------------------------

function loadPackage(root, dir) {
  const configPath = join(dir, 'build.json');
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    throw new CliError(`failed to read ${configPath}: ${error.message}`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new CliError(`${configPath}: expected a JSON object`);
  }
  const name = typeof config.package === 'string' && config.package
    ? config.package
    : basename(dir);
  if (!Array.isArray(config.build)) {
    throw new CliError(`${configPath}: "build" must be an array`);
  }
  const dependsOnRaw = config.dependsOn ?? config.dependencies ?? [];
  let dependsOn;
  if (typeof dependsOnRaw === 'string') {
    dependsOn = [dependsOnRaw.trim()];
  } else if (Array.isArray(dependsOnRaw)) {
    dependsOn = dependsOnRaw.map((dep) => (typeof dep === 'string' ? dep.trim() : dep));
  } else {
    dependsOn = dependsOnRaw;
  }
  if (!Array.isArray(dependsOn) || dependsOn.some((dep) => typeof dep !== 'string' || !dep)) {
    throw new CliError(`${configPath}: "dependsOn" must be an array of package names`);
  }
  const seenDeps = new Set();
  for (const dep of dependsOn) {
    if (dep === name) {
      throw new CliError(`${configPath}: package "${name}" cannot depend on itself`);
    }
    if (seenDeps.has(dep)) {
      throw new CliError(`${configPath}: duplicate dependency "${dep}"`);
    }
    seenDeps.add(dep);
  }
  const artifactFilesOf = (rawArtifacts, where) => {
    if (rawArtifacts === undefined) return [];
    if (!Array.isArray(rawArtifacts)) {
      throw new CliError(`${configPath}: ${where} must be an array`);
    }
    return rawArtifacts.map((artifact, index) => {
      const file = typeof artifact === 'string' ? artifact : artifact?.file;
      if (typeof file !== 'string' || !file) {
        throw new CliError(`${configPath}: ${where}[${index}].file is required`);
      }
      return file;
    });
  };

  const normalizeSteps = (rawSteps, where) => {
    if (!Array.isArray(rawSteps)) {
      throw new CliError(`${configPath}: ${where} must be an array`);
    }
    return rawSteps.map((step, index) => {
      const at = `${where}[${index}]`;
      if (!step || typeof step !== 'object' || Array.isArray(step)) {
        throw new CliError(`${configPath}: ${at} must be an object`);
      }
      if (typeof step.type !== 'string') {
        throw new CliError(`${configPath}: ${at}.type is required`);
      }
      const artifactFiles = artifactFilesOf(step.artifacts, `${at}.artifacts`);
      if (step.type === 'sub-build') {
        const subPackage = step['sub-package'] ?? step.subPackage;
        if (typeof subPackage !== 'string' || !subPackage.trim()) {
          throw new CliError(`${configPath}: ${at} sub-build requires "sub-package"`);
        }
        if (!Array.isArray(step.build)) {
          throw new CliError(`${configPath}: ${at} sub-build requires "build"`);
        }
        return {
          ...step,
          subPackage: subPackage.trim(),
          steps: normalizeSteps(step.build, `${at}.build`),
          artifactFiles,
          index,
        };
      }
      if (step.type === 'copy' && (typeof step.src !== 'string' || typeof step.dest !== 'string')) {
        throw new CliError(`${configPath}: ${at} copy requires "src" and "dest"`);
      }
      if (step.type === 'cmd' && typeof step.cmd !== 'string') {
        throw new CliError(`${configPath}: ${at} cmd requires "cmd"`);
      }
      if (step.type === 'Dockerfile') {
        const tags = step.tags ?? step.tag;
        if (tags !== undefined && typeof tags !== 'string' &&
            !(Array.isArray(tags) && tags.every((tag) => typeof tag === 'string'))) {
          throw new CliError(`${configPath}: ${at} tags must be a string or array`);
        }
        if (step.output !== undefined && step.output !== null && typeof step.output !== 'string') {
          throw new CliError(`${configPath}: ${at} output must be a string or null`);
        }
      }
      if (step.type !== 'Dockerfile' && step.type !== 'copy' && step.type !== 'cmd') {
        throw new CliError(`${configPath}: ${at} has unsupported type "${step.type}"`);
      }
      return { ...step, artifactFiles, index };
    });
  };

  const artifacts = Array.isArray(config.artifacts) ? config.artifacts : [];
  const artifactFiles = artifactFilesOf(artifacts, 'artifacts');
  const steps = normalizeSteps(config.build, 'build');

  return { name, dir, configPath, steps, artifactFiles, dependsOn };
}

// Directories never scanned for packages: version-control internals and
// installed dependencies (whose build.json files use other schemas).
// Symlinked directories are not followed, so scanning cannot loop.
const IGNORED_SCAN_DIRS = new Set(['.git', 'node_modules']);

function discoverPackages(root) {
  const packages = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(entry.name)) continue;
        walk(join(dir, entry.name));
      } else if (entry.isFile() && entry.name === 'build.json') {
        packages.push(loadPackage(root, dir));
      }
    }
  };
  walk(root);
  packages.sort((a, b) => a.name.localeCompare(b.name) || a.dir.localeCompare(b.dir));
  for (let i = 1; i < packages.length; i++) {
    if (packages[i].name === packages[i - 1].name) {
      throw new CliError(
        `duplicate package name "${packages[i].name}": ` +
        `${packages[i - 1].configPath} and ${packages[i].configPath}`);
    }
  }
  return packages;
}

function orderPackages(packages) {
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const dependents = new Map(packages.map((pkg) => [pkg.name, []]));
  const indegree = new Map();
  for (const pkg of packages) {
    indegree.set(pkg.name, pkg.dependsOn.length);
    for (const dep of pkg.dependsOn) {
      if (!byName.has(dep)) {
        throw new CliError(
          `${pkg.configPath}: unknown dependency "${dep}" (available: ${[...byName.keys()].sort().join(', ')})`,
        );
      }
      dependents.get(dep).push(pkg.name);
    }
  }
  const ready = [...indegree.entries()]
    .filter(([, count]) => count === 0)
    .map(([name]) => name)
    .sort();
  const ordered = [];
  while (ready.length > 0) {
    const name = ready.shift();
    ordered.push(byName.get(name));
    for (const dependent of dependents.get(name).sort()) {
      const next = indegree.get(dependent) - 1;
      indegree.set(dependent, next);
      if (next === 0) {
        ready.push(dependent);
        ready.sort();
      }
    }
  }
  if (ordered.length !== packages.length) {
    const remaining = new Set(packages
      .filter((pkg) => !ordered.includes(pkg))
      .map((pkg) => pkg.name));
    const state = new Map();
    const stack = [];
    const findCycle = (name) => {
      if (state.get(name) === 1) {
        return [...stack.slice(stack.indexOf(name)), name];
      }
      if (state.get(name) === 2) return null;
      state.set(name, 1);
      stack.push(name);
      for (const dep of byName.get(name).dependsOn) {
        if (!remaining.has(dep)) continue;
        const cycle = findCycle(dep);
        if (cycle) return cycle;
      }
      stack.pop();
      state.set(name, 2);
      return null;
    };
    let cycle = null;
    for (const name of [...remaining].sort()) {
      cycle = findCycle(name);
      if (cycle) break;
    }
    const detail = cycle ? cycle.join(' -> ') : [...remaining].sort().join(', ');
    throw new CliError(`dependency cycle detected: ${detail}`);
  }
  return ordered;
}

function selectPackages(ordered, requested, includeDependencies) {
  const byName = new Map(ordered.map((pkg) => [pkg.name, pkg]));
  if (requested.length === 0 || requested.includes('all')) return ordered;
  const selected = new Set();
  const addWithDependencies = (name) => {
    if (selected.has(name)) return;
    const pkg = byName.get(name);
    for (const dep of pkg.dependsOn) addWithDependencies(dep);
    selected.add(name);
  };
  for (const name of requested) {
    if (name === 'all') return ordered;
    if (!byName.has(name)) {
      throw new CliError(
        `unknown package "${name}" (available: ${[...byName.keys()].sort().join(', ')})`,
      );
    }
    if (includeDependencies) addWithDependencies(name);
    else selected.add(name);
  }
  return ordered.filter((pkg) => selected.has(pkg.name));
}

// ---------------------------------------------------------------------------
// Condition expressions (e.g. "precache === true")
// ---------------------------------------------------------------------------

function tokenizeCondition(source) {
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const three = source.slice(i, i + 3);
    if (three === '===' || three === '!==') {
      tokens.push({ type: 'op', value: three });
      i += 3;
      continue;
    }
    const two = source.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||'].includes(two)) {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('!<>()'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let value = '';
      i++;
      let closed = false;
      while (i < source.length) {
        const c = source[i++];
        if (c === '\\' && i < source.length) {
          value += source[i++];
        } else if (c === quote) {
          closed = true;
          break;
        } else {
          value += c;
        }
      }
      if (!closed) throw new Error('unterminated string');
      tokens.push({ type: 'literal', value });
      continue;
    }
    const rest = source.slice(i);
    const numberMatch = rest.match(/^-?(?:\d+\.?\d*|\.\d+)/);
    if (numberMatch) {
      tokens.push({ type: 'literal', value: Number(numberMatch[0]) });
      i += numberMatch[0].length;
      continue;
    }
    const identMatch = rest.match(/^[A-Za-z_$][\w$]*/);
    if (identMatch) {
      tokens.push({ type: 'ident', value: identMatch[0] });
      i += identMatch[0].length;
      continue;
    }
    throw new Error(`unexpected character "${ch}"`);
  }
  return tokens;
}

function evaluateExpression(source, vars) {
  const tokens = tokenizeCondition(source);
  let pos = 0;
  const peek = () => tokens[pos];
  const isOp = (value) => peek()?.type === 'op' && peek().value === value;
  const isWord = (value) => peek()?.type === 'ident' && peek().value === value;

  function parseOr() {
    let left = parseAnd();
    while (isOp('||') || isWord('or')) {
      pos++;
      const right = parseAnd();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  }
  function parseAnd() {
    let left = parseEquality();
    while (isOp('&&') || isWord('and')) {
      pos++;
      const right = parseEquality();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  }
  function parseEquality() {
    let left = parseComparison();
    while (isOp('===') || isOp('!==') || isOp('==') || isOp('!=')) {
      const op = tokens[pos++].value;
      const right = parseComparison();
      if (op === '===') left = left === right;
      else if (op === '!==') left = left !== right;
      else if (op === '==') left = left == right; // eslint-disable-line eqeqeq
      else left = left != right; // eslint-disable-line eqeqeq
    }
    return left;
  }
  function parseComparison() {
    let left = parseUnary();
    while (isOp('<') || isOp('>') || isOp('<=') || isOp('>=')) {
      const op = tokens[pos++].value;
      const right = parseUnary();
      if (op === '<') left = left < right;
      else if (op === '>') left = left > right;
      else if (op === '<=') left = left <= right;
      else left = left >= right;
    }
    return left;
  }
  function parseUnary() {
    if (isOp('!') || isWord('not')) {
      pos++;
      return !parseUnary();
    }
    return parsePrimary();
  }
  function parsePrimary() {
    const token = tokens[pos];
    if (!token) throw new Error('unexpected end of expression');
    if (token.type === 'op' && token.value === '(') {
      pos++;
      const value = parseOr();
      if (!isOp(')')) throw new Error('missing closing ")"');
      pos++;
      return value;
    }
    if (token.type === 'literal') {
      pos++;
      return token.value;
    }
    if (token.type === 'ident') {
      pos++;
      if (token.value === 'true') return true;
      if (token.value === 'false') return false;
      if (token.value === 'null') return null;
      if (!(token.value in vars)) {
        throw new Error(`unknown condition variable "${token.value}"`);
      }
      return vars[token.value];
    }
    throw new Error(`unexpected token "${token.value}"`);
  }

  const result = parseOr();
  if (pos !== tokens.length) {
    throw new Error(`unexpected token "${tokens[pos].value}"`);
  }
  return result;
}

function evaluateCondition(condition, vars) {
  if (condition === undefined || condition === null) return true;
  if (typeof condition === 'boolean') return condition;
  if (typeof condition === 'string') return Boolean(evaluateExpression(condition, vars));
  if (Array.isArray(condition)) {
    return condition.every((item) => evaluateCondition(item, vars));
  }
  throw new Error('condition must be a string, boolean, or array');
}

function interpolate(template, vars, context) {
  return String(template).replace(/\$\{([A-Za-z_$][\w$]*)\}/g, (_, key) => {
    if (!(key in vars)) {
      throw new Error(`unknown variable \${${key}} in ${context}`);
    }
    return String(vars[key]);
  });
}

// ---------------------------------------------------------------------------
// Artifact resolution and planning
// ---------------------------------------------------------------------------

function displayPath(root, path) {
  const rel = relative(root, path);
  if (!rel || rel === '') return '.';
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return path;
  return rel.split(sep).join('/');
}

function artifactCandidates(root, pkg, spec, vars) {
  const expanded = interpolate(spec, vars, `${pkg.name} artifact`);
  if (isAbsolute(expanded) || spec.includes('${ROOT}')) return [resolve(root, expanded)];
  const pkgPath = resolve(pkg.dir, expanded);
  const rootPath = resolve(root, expanded);
  return pkgPath === rootPath ? [pkgPath] : [pkgPath, rootPath];
}

function resolveArtifact(root, pkg, spec, vars) {
  const candidates = artifactCandidates(root, pkg, spec, vars);
  const existing = candidates.find((candidate) => existsSync(candidate));
  let chosen = existing;
  if (!chosen) {
    const expanded = interpolate(spec, vars, `${pkg.name} artifact`);
    if (candidates.length > 1 && !spec.includes('${ROOT}')) {
      const first = expanded.split(/[\\/]+/).filter(Boolean)[0];
      if (first && existsSync(join(root, first)) &&
          !existsSync(join(pkg.dir, first))) {
        chosen = candidates[1];
      } else {
        chosen = candidates[0];
      }
    } else {
      chosen = candidates[0];
    }
  }
  return {
    spec,
    candidates,
    path: chosen,
    present: Boolean(existing),
    display: chosen === pkg.dir || chosen.startsWith(`${pkg.dir}${sep}`)
      ? relative(pkg.dir, chosen).split(sep).join('/')
      : displayPath(root, chosen),
  };
}

function hashPath(absPath) {
  const stats = lstatSync(absPath);
  if (stats.isSymbolicLink()) return `link:${readlinkSync(absPath)}`;
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

function visitStrings(value, callback) {
  if (typeof value === 'string') {
    callback(value);
  } else if (Array.isArray(value)) {
    for (const item of value) visitStrings(item, callback);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) visitStrings(item, callback);
  }
}

function collectExclusions(root, pkg, vars, steps, artifacts) {
  const excludedPaths = new Set();
  excludedPaths.add(resolve(pkg.dir, 'build.lock'));
  for (const artifact of artifacts) {
    for (const candidate of artifact.candidates) excludedPaths.add(resolve(candidate));
  }
  const collectOutputExclusions = (stepList, stepVars) => {
    for (const step of stepList) {
      const vars = step.vars ?? stepVars;
      if (step.type === 'Dockerfile') {
        if (step.output !== null && step.output !== false) {
          const output = interpolate(step.output ?? 'out', vars, `${pkg.name} Dockerfile output`);
          excludedPaths.add(resolve(pkg.dir, output));
        }
      } else if (step.type === 'copy') {
        const destExpanded = interpolate(step.dest, vars, `${pkg.name} copy dest`);
        excludedPaths.add(isAbsolute(destExpanded)
          ? resolve(destExpanded)
          : resolve(pkg.dir, destExpanded));
      } else if (step.type === 'sub-build' && Array.isArray(step.steps)) {
        collectOutputExclusions(step.steps, vars);
      }
    }
  };
  collectOutputExclusions(steps, vars);
  const excluded = [...excludedPaths];
  const isExcluded = (absPath) => {
    const resolved = resolve(absPath);
    return excluded.some((item) => resolved === item || resolved.startsWith(`${item}${sep}`));
  };
  return { excludedPaths, isExcluded };
}

function collectPathTree(absPath, key, isExcluded, files) {
  if (isExcluded(absPath)) return;
  let stats;
  try {
    stats = lstatSync(absPath);
  } catch {
    return;
  }
  if (stats.isDirectory()) {
    let entries;
    try {
      entries = readdirSync(absPath, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      collectPathTree(join(absPath, entry.name), `${key}/${entry.name}`, isExcluded, files);
    }
  } else if (stats.isSymbolicLink()) {
    files[key] = `link:${readlinkSync(absPath)}`;
  } else if (stats.isFile()) {
    files[key] = hashPath(absPath);
  }
}

function collectInputFiles(root, pkg, vars, steps, artifacts, opts) {
  const { isExcluded } = collectExclusions(root, pkg, vars, steps, artifacts);
  const files = {};

  for (const entry of readdirSync(pkg.dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    collectPathTree(join(pkg.dir, entry.name), entry.name, isExcluded, files);
  }

  // Hash files explicitly referenced through ${ROOT}/... (for example scripts/precache.js).
  const rootRefs = new Set();
  for (const step of pkg.steps) {
    visitStrings(step, (text) => {
      const pattern = /\$\{ROOT\}[\\/]([^\s"'`|&;()<>]+)/g;
      let match;
      while ((match = pattern.exec(text)) !== null) rootRefs.add(match[1]);
    });
  }
  for (const ref of [...rootRefs].sort()) {
    const absPath = resolve(root, ref);
    if (isExcluded(absPath) || !existsSync(absPath)) continue;
    const normalized = ref.split(/[\\/]+/).filter(Boolean).join('/');
    collectPathTree(absPath, `@root/${normalized}`, isExcluded, files);
  }

  const sortedFiles = {};
  for (const key of Object.keys(files).sort()) sortedFiles[key] = files[key];
  const options = {};
  const mergedOptions = { precache: false, ...opts.defines };
  for (const key of Object.keys(mergedOptions).sort()) options[key] = mergedOptions[key];
  return { files: sortedFiles, options };
}

function snapshotInputs(root, pkg, vars, steps, artifacts, opts, dependencies = {}) {
  const { files, options } = collectInputFiles(root, pkg, vars, steps, artifacts, opts);
  const sortedDependencies = {};
  for (const name of Object.keys(dependencies).sort()) {
    sortedDependencies[name] = dependencies[name];
  }
  const payload = { files, options };
  if (Object.keys(sortedDependencies).length > 0) payload.dependencies = sortedDependencies;
  const hash = createHash('sha256');
  hash.update('build-native-v1\n');
  hash.update(JSON.stringify(payload));
  return { hash: hash.digest('hex'), files, options, dependencies: sortedDependencies };
}

function readBuildLock(lockPath) {
  if (!existsSync(lockPath)) return { present: false, valid: false, lock: null };
  try {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    const validVersion = lock && (lock.version === 1 || lock.version === 2);
    const validSteps = lock?.version !== 2 ||
      (lock.steps && typeof lock.steps === 'object' && !Array.isArray(lock.steps));
    if (!validVersion || !validSteps || typeof lock.hash !== 'string') {
      return { present: true, valid: false, lock: null };
    }
    return { present: true, valid: true, lock };
  } catch {
    return { present: true, valid: false, lock: null };
  }
}

function writeBuildLock(plan) {
  const lockPath = join(plan.pkg.dir, 'build.lock');
  const steps = {};
  for (const key of Object.keys(plan.lockSteps ?? {}).sort()) {
    steps[key] = plan.lockSteps[key];
  }
  const payload = {
    version: 2,
    package: plan.pkg.name,
    hash: plan.snapshot.hash,
    options: plan.snapshot.options,
    files: plan.snapshot.files,
    steps,
  };
  if (Object.keys(plan.snapshot.dependencies).length > 0) {
    payload.dependencies = plan.snapshot.dependencies;
  }
  writeFileSync(lockPath, `${JSON.stringify(payload, null, 2)}\n`);
  return lockPath;
}

function diffLockFiles(lockFiles, currentFiles) {
  if (!lockFiles || typeof lockFiles !== 'object') return [];
  const keys = new Set([...Object.keys(lockFiles), ...Object.keys(currentFiles)]);
  const changed = [];
  for (const key of [...keys].sort()) {
    if (lockFiles[key] !== currentFiles[key]) changed.push(key);
  }
  return changed;
}

function diffDependencies(lockDeps, currentDeps) {
  const previous = lockDeps && typeof lockDeps === 'object' ? lockDeps : {};
  const keys = new Set([...Object.keys(previous), ...Object.keys(currentDeps)]);
  return [...keys].sort().filter((key) => previous[key] !== currentDeps[key]);
}

function hashString(text) {
  return createHash('sha256').update(text).digest('hex');
}

function hashStepPayload(kind, payload) {
  return createHash('sha256')
    .update(`${kind}\n`)
    .update(JSON.stringify(payload))
    .digest('hex');
}

const STEP_INTERNAL_KEYS = new Set([
  'vars', 'scope', 'conditionPassed', 'name', 'label', 'description', 'steps', 'build',
  'index', 'artifactFiles', 'resolvedArtifacts', 'artifacts', 'id', 'explicitFiles',
  'contextFiles', 'inputFiles', 'foreignKeys', 'planState', 'lockEntry',
]);

function stepConfigForLock(step) {
  const config = {};
  for (const key of Object.keys(step).sort()) {
    if (STEP_INTERNAL_KEYS.has(key)) continue;
    if (step[key] === undefined) continue;
    config[key] = step[key];
  }
  return config;
}

function lockStepVars(step) {
  const vars = {};
  for (const key of ['PACKAGE', 'PARENT_PACKAGE', 'SUB_PACKAGE', 'SUBPACKAGE']) {
    if (step.vars?.[key] !== undefined) vars[key] = String(step.vars[key]);
  }
  return vars;
}

function sortedObject(object) {
  const result = {};
  for (const key of Object.keys(object ?? {}).sort()) result[key] = object[key];
  return result;
}

function interpolateMaybe(value, vars, context) {
  if (typeof value !== 'string') return value;
  try {
    return interpolate(value, vars, context);
  } catch {
    return value;
  }
}

function inventoryPackage(root, pkg, isExcluded) {
  const inventory = new Map();
  const add = (absPath, key) => {
    if (isExcluded(absPath)) return;
    let stats;
    try {
      stats = lstatSync(absPath);
    } catch {
      return;
    }
    if (stats.isDirectory()) {
      let entries;
      try {
        entries = readdirSync(absPath, { withFileTypes: true })
          .sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const entry of entries) {
        add(join(absPath, entry.name), `${key}/${entry.name}`);
      }
    } else if (stats.isSymbolicLink()) {
      inventory.set(key, { absPath, hash: `link:${readlinkSync(absPath)}` });
    } else if (stats.isFile()) {
      inventory.set(key, { absPath, hash: hashPath(absPath) });
    }
  };
  for (const entry of readdirSync(pkg.dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    add(join(pkg.dir, entry.name), entry.name);
  }
  return inventory;
}

function makePathFileCollector(root, pkg, isExcluded, inventory) {
  const rootCache = new Map();
  const collect = (rawAbs) => {
    const abs = resolve(rawAbs);
    if (!existsSync(abs) || isExcluded(abs)) return {};
    const relPkg = relative(pkg.dir, abs);
    if (relPkg === '' ||
        (relPkg !== '..' && !relPkg.startsWith(`..${sep}`) && !isAbsolute(relPkg))) {
      const prefix = relPkg === '' ? '' : relPkg.split(sep).join('/');
      const out = {};
      for (const [key, info] of inventory) {
        if (!prefix || key === prefix || key.startsWith(`${prefix}/`)) out[key] = info.hash;
      }
      return out;
    }
    const relRoot = relative(root, abs);
    if (relRoot === '' || relRoot === '..' ||
        relRoot.startsWith(`..${sep}`) || isAbsolute(relRoot)) {
      return {};
    }
    const keyPrefix = `@root/${relRoot.split(sep).join('/')}`;
    if (!rootCache.has(keyPrefix)) {
      const out = {};
      collectPathTree(abs, keyPrefix, isExcluded, out);
      rootCache.set(keyPrefix, out);
    }
    return { ...rootCache.get(keyPrefix) };
  };
  return collect;
}

function splitShellTokens(text) {
  const tokens = [];
  let current = '';
  let quote = null;
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote !== "'" && i + 1 < text.length) {
        current += text[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

function scanTextReferences(root, pkg, texts, isExcluded) {
  const refs = new Set();
  let sawDot = false;
  const rootEscaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rootPattern = new RegExp(`${rootEscaped}[\\\\/]([^\\s"'\`|&;()<>:]+)`, 'g');
  const addReferencePath = (rawAbs, stripPunctuation = false) => {
    let abs = resolve(rawAbs);
    if (!existsSync(abs) && stripPunctuation) {
      const stripped = abs.replace(/[,;]+$/, '');
      if (stripped !== abs && existsSync(stripped)) abs = resolve(stripped);
    }
    if (!existsSync(abs) || isExcluded(abs)) return;
    if (abs === root || abs === pkg.dir) return;
    refs.add(abs);
  };
  for (const rawText of texts) {
    if (typeof rawText !== 'string' || !rawText) continue;
    rootPattern.lastIndex = 0;
    let match;
    while ((match = rootPattern.exec(rawText)) !== null) {
      const suffix = match[1].replace(/[,;]+$/, '');
      if (!suffix) continue;
      addReferencePath(resolve(root, suffix));
    }
    for (const token of splitShellTokens(rawText)) {
      if (!token) continue;
      const candidates = [];
      if (token.includes('=') && !/^[A-Za-z]:[\\/]/.test(token)) {
        candidates.push(token.slice(token.indexOf('=') + 1));
      } else {
        candidates.push(token);
      }
      for (let part of candidates) {
        part = part.trim();
        if (!part) continue;
        if (part === '.' || part === './' || part === '.\\') {
          sawDot = true;
          continue;
        }
        if (part === '..' || part === '../' || part === '..\\') continue;
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(part)) continue;
        if (part.startsWith('-')) continue;
        if (part.startsWith(root)) {
          const rest = part.slice(root.length);
          if (rest.startsWith(':') || rest.startsWith('/:')) continue;
        }
        if (isAbsolute(part)) {
          const abs = resolve(part);
          if (abs === root || abs === pkg.dir) continue;
          addReferencePath(abs);
        } else {
          const pkgAbs = resolve(pkg.dir, part);
          const rootAbs = resolve(root, part);
          if (pkgAbs === root || pkgAbs === pkg.dir) continue;
          if (existsSync(pkgAbs)) {
            addReferencePath(pkgAbs);
          } else if (rootAbs !== root && existsSync(rootAbs)) {
            addReferencePath(rootAbs);
          }
        }
      }
    }
  }
  return { refs, sawDot };
}

function parseDockerfileSources(dockerfilePath, pkgDir) {
  let content;
  try {
    content = readFileSync(dockerfilePath, 'utf8');
  } catch {
    return [];
  }
  const sources = [];
  const lines = content.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  for (let line of lines) {
    line = line.trim();
    if (!/^(?:COPY|ADD)\s+/i.test(line)) continue;
    const rest = line.replace(/^(?:COPY|ADD)\s+/i, '');
    let tokens;
    if (rest.startsWith('[')) {
      try {
        tokens = JSON.parse(rest);
      } catch {
        tokens = splitShellTokens(rest);
      }
    } else {
      tokens = splitShellTokens(rest);
    }
    if (!Array.isArray(tokens) || tokens.length < 2) continue;
    if (tokens.some((token) => typeof token === 'string' && /^--from=/i.test(token))) continue;
    const filtered = tokens.filter((token) => typeof token === 'string' && !token.startsWith('--'));
    if (filtered.length < 2) continue;
    for (const src of filtered.slice(0, -1)) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(src)) continue;
      if (src.includes('*') || src.includes('?')) continue;
      sources.push(resolve(pkgDir, src));
    }
  }
  return sources;
}

function mergeFileMaps(target, source) {
  for (const [key, hash] of Object.entries(source)) {
    if (!(key in target)) target[key] = hash;
  }
}

function gatherStepInputs(root, pkg, step, isExcluded, inventory, collectFiles) {
  const texts = [];
  let dockerfilePath = null;
  let contextPath = null;
  if (step.type === 'Dockerfile') {
    dockerfilePath = resolve(
      pkg.dir,
      interpolate(step.dockerfile ?? 'Dockerfile', step.vars, `${pkg.name} Dockerfile`),
    );
    contextPath = resolve(
      pkg.dir,
      interpolate(step.context ?? '.', step.vars, `${pkg.name} Dockerfile context`),
    );
    texts.push(interpolateMaybe(step.dockerfile ?? 'Dockerfile', step.vars, `${pkg.name} Dockerfile`));
    if (step.args && typeof step.args === 'object') {
      for (const value of Object.values(step.args)) {
        texts.push(interpolateMaybe(String(value), step.vars, `${pkg.name} Dockerfile arg`));
      }
    }
  } else if (step.type === 'cmd') {
    texts.push(interpolateMaybe(step.cmd, step.vars, `${pkg.name} cmd`));
    if (step.cwd) texts.push(interpolateMaybe(step.cwd, step.vars, `${pkg.name} cmd cwd`));
  } else if (step.type === 'copy') {
    texts.push(interpolateMaybe(step.src, step.vars, `${pkg.name} copy src`));
  }

  const { refs, sawDot } = scanTextReferences(root, pkg, texts, isExcluded);
  if (dockerfilePath && existsSync(dockerfilePath) && !isExcluded(dockerfilePath)) {
    refs.add(resolve(dockerfilePath));
  }
  const dockerfiles = new Set(refs);
  if (dockerfilePath && existsSync(dockerfilePath)) dockerfiles.add(resolve(dockerfilePath));
  for (const file of [...dockerfiles]) {
    let stats;
    try {
      stats = statSync(file);
    } catch {
      continue;
    }
    if (!stats.isFile() || !/dockerfile/i.test(basename(file))) continue;
    for (const src of parseDockerfileSources(file, pkg.dir)) {
      if (existsSync(src) && !isExcluded(src)) refs.add(resolve(src));
    }
  }

  const explicitFiles = {};
  for (const ref of refs) mergeFileMaps(explicitFiles, collectFiles(ref));
  const contextFiles = {};
  if (step.type === 'Dockerfile' && contextPath && existsSync(contextPath) &&
      !isExcluded(contextPath)) {
    mergeFileMaps(contextFiles, collectFiles(contextPath));
  }
  if (step.type === 'cmd' && Object.keys(explicitFiles).length === 0 && sawDot) {
    for (const [key, info] of inventory) explicitFiles[key] = info.hash;
  }
  return { explicitFiles, contextFiles };
}

function annotateStepArtifacts(root, pkg, steps) {
  for (const step of steps) {
    step.resolvedArtifacts = [];
    for (const spec of step.artifactFiles ?? []) {
      step.resolvedArtifacts.push(resolveArtifact(root, pkg, spec, step.vars));
    }
    if (step.type === 'sub-build') {
      annotateStepArtifacts(root, pkg, step.steps);
    }
  }
}

function collectResolvedStepArtifacts(steps, out) {
  for (const step of steps) {
    for (const artifact of step.resolvedArtifacts ?? []) out.push(artifact);
    if (step.type === 'sub-build') collectResolvedStepArtifacts(step.steps, out);
  }
  return out;
}

function annotateStepInputs(root, pkg, steps, isExcluded, inventory, collectFiles) {
  for (const step of steps) {
    if (step.type === 'sub-build') {
      annotateStepInputs(root, pkg, step.steps, isExcluded, inventory, collectFiles);
    } else {
      const { explicitFiles, contextFiles } = gatherStepInputs(
        root, pkg, step, isExcluded, inventory, collectFiles,
      );
      step.explicitFiles = sortedObject(explicitFiles);
      step.contextFiles = sortedObject(contextFiles);
    }
  }
}

function branchExplicitKeys(step) {
  const keys = new Set();
  if (step.type === 'sub-build') {
    for (const child of step.steps) {
      for (const key of branchExplicitKeys(child)) keys.add(key);
    }
  } else {
    for (const key of Object.keys(step.explicitFiles ?? {})) keys.add(key);
  }
  return keys;
}

function applyForeignFileFilter(steps, inheritedForeign = new Set()) {
  const branchKeys = new Map(steps.map((step) => [step, branchExplicitKeys(step)]));
  for (const step of steps) {
    const foreign = new Set(inheritedForeign);
    const own = branchKeys.get(step);
    for (const other of steps) {
      if (other === step) continue;
      if (other.type !== 'sub-build' && step.type !== 'sub-build') continue;
      const otherKeys = branchKeys.get(other);
      for (const key of otherKeys) {
        if (!own.has(key)) foreign.add(key);
      }
    }
    step.foreignKeys = foreign;
    if (step.type === 'sub-build') {
      applyForeignFileFilter(step.steps, foreign);
    } else {
      const inputFiles = { ...(step.explicitFiles ?? {}) };
      mergeFileMaps(inputFiles, step.contextFiles ?? {});
      for (const key of foreign) delete inputFiles[key];
      step.inputFiles = sortedObject(inputFiles);
    }
  }
}

function stepListCombinedHash(parts) {
  return hashStepPayload('build-native-list-v1', parts);
}

function planStepList(root, pkg, steps, state, forcedReason = null) {
  const leaves = [];
  let upstream = null;
  let anyDirty = false;
  const combinedParts = [];
  for (const step of steps) {
    if (!step.conditionPassed) {
      step.planState = { active: false, dirty: false, reason: 'condition not met' };
      continue;
    }
    if (step.type === 'sub-build') {
      const missingGroup = step.resolvedArtifacts.filter((artifact) => !artifact.present);
      let childForceReason = forcedReason;
      if (!childForceReason && missingGroup.length > 0) {
        childForceReason = `missing artifacts: ${missingGroup.map((artifact) => artifact.display).join(', ')}`;
      }
      const childResult = planStepList(root, pkg, step.steps, state, childForceReason);
      leaves.push(...childResult.leaves);
      const groupHash = hashStepPayload('build-native-group-v1', {
        config: stepConfigForLock(step),
        scope: step.scope,
        vars: lockStepVars(step),
        children: childResult.combinedHash,
      });
      const groupDirty = childResult.anyDirty || Boolean(childForceReason) || missingGroup.length > 0;
      step.planState = {
        active: true,
        dirty: groupDirty,
        reason: missingGroup.length > 0
          ? `missing artifacts: ${missingGroup.map((artifact) => artifact.display).join(', ')}`
          : childResult.anyDirty
            ? 'sub-build has steps to rebuild'
            : 'up to date',
      };
      anyDirty = anyDirty || groupDirty;
      upstream = { hash: groupHash, dirty: groupDirty };
      combinedParts.push(groupHash);
      continue;
    }

    const stepUpstreamHash = upstream ? upstream.hash : null;
    const upstreamDirty = upstream ? upstream.dirty : false;
    const stepHash = hashStepPayload('build-native-step-v1', {
      config: stepConfigForLock(step),
      scope: step.scope,
      vars: lockStepVars(step),
      files: step.inputFiles,
      options: state.options,
      dependencies: state.dependencySnapshots,
      upstreamHash: stepUpstreamHash,
    });
    const computedEntry = {
      hash: stepHash,
      files: step.inputFiles,
      upstreamHash: stepUpstreamHash,
    };
    let oldEntry = state.lockStepsOld[step.id];
    let migrated = false;
    if (!oldEntry && state.v1Files) {
      const keys = Object.keys(step.inputFiles);
      if (keys.every((key) => state.v1Files[key] === step.inputFiles[key])) {
        oldEntry = computedEntry;
        migrated = true;
      }
    }
    const missing = step.resolvedArtifacts.filter((artifact) => !artifact.present);
    const lockCurrent = Boolean(
      oldEntry && typeof oldEntry.hash === 'string' && oldEntry.hash === stepHash &&
      missing.length === 0,
    );
    let dirty = false;
    let reason = '';
    if (forcedReason) {
      dirty = true;
      reason = forcedReason;
    } else if (upstreamDirty) {
      dirty = true;
      reason = 'an earlier step needs rebuilding';
    } else if (missing.length > 0) {
      dirty = true;
      reason = `missing artifacts: ${missing.map((artifact) => artifact.display).join(', ')}`;
    } else if (!oldEntry || typeof oldEntry.hash !== 'string') {
      dirty = true;
      reason = 'no step lock';
    } else if (oldEntry.hash !== stepHash) {
      dirty = true;
      const changedFiles = diffLockFiles(oldEntry.files, step.inputFiles);
      if (changedFiles.length > 0) {
        const shown = changedFiles.slice(0, 4).join(', ');
        const more = changedFiles.length > 4 ? ` and ${changedFiles.length - 4} more` : '';
        reason = `inputs changed: ${shown}${more}`;
      } else if (oldEntry.upstreamHash !== undefined &&
                 oldEntry.upstreamHash !== stepUpstreamHash) {
        reason = 'earlier step changed';
      } else {
        reason = 'step definition changed';
      }
    }
    if (!dirty && migrated) state.seedEntries[step.id] = computedEntry;
    step.lockEntry = computedEntry;
    step.planState = {
      active: true,
      dirty,
      reason: dirty ? reason : 'up to date',
      missingArtifacts: missing,
    };
    leaves.push({
      id: step.id,
      step,
      hash: stepHash,
      files: step.inputFiles,
      missing,
      dirty,
      lockCurrent,
      reason,
      entry: computedEntry,
    });
    anyDirty = anyDirty || dirty;
    upstream = { hash: stepHash, dirty };
    combinedParts.push(stepHash);
  }
  return { leaves, anyDirty, combinedHash: stepListCombinedHash(combinedParts) };
}

function stepName(step) {
  if (step.type === 'Dockerfile') return 'docker build';
  if (step.type === 'copy') return 'copy';
  if (step.type === 'sub-build') return `sub-build ${step.subPackage}`;
  return 'cmd';
}

function stepLabel(step, pkg, vars, root) {
  if (step.type === 'sub-build') {
    return `Sub-build ${step.subPackage}`;
  }
  if (step.type === 'Dockerfile') {
    return `Docker build ${displayPath(root, pkg.dir)}`;
  }
  if (step.type === 'copy') {
    let dest = step.dest;
    try {
      dest = interpolate(step.dest, vars, `${pkg.name} copy dest`);
    } catch {
      // Keep the raw destination for display.
    }
    const destDisplay = isAbsolute(dest) ? displayPath(root, dest) : dest;
    return `Copy ${step.src} -> ${destDisplay}`;
  }
  let cmd = step.cmd;
  try {
    cmd = interpolate(step.cmd, vars, `${pkg.name} cmd`);
  } catch {
    // Keep the raw command for display.
  }
  const singleLine = String(cmd).replace(/\s+/g, ' ').trim();
  const short = singleLine.length > 56 ? `${singleLine.slice(0, 53)}...` : singleLine;
  return `Run ${short}`;
}

function describeStep(step, pkg, vars, root) {
  if (step.type === 'sub-build') {
    return `sub-build ${step.subPackage}`;
  }
  if (step.type === 'Dockerfile') {
    const context = interpolate(step.context ?? '.', vars, `${pkg.name} Dockerfile context`);
    const args = step.args && typeof step.args === 'object' ? step.args : {};
    const buildArgs = Object.entries(args)
      .map(([key, value]) => `--build-arg ${key}=${interpolate(String(value), vars, `${pkg.name} Dockerfile arg ${key}`)}`)
      .join(' ');
    const parts = ['docker build'];
    if (typeof step.target === 'string') {
      parts.push(`--target ${interpolate(step.target, vars, `${pkg.name} Dockerfile target`)}`);
    }
    const tags = step.tags ?? step.tag;
    const tagList = typeof tags === 'string' ? [tags] : Array.isArray(tags) ? tags : [];
    for (const tag of tagList) {
      parts.push(`-t ${interpolate(tag, vars, `${pkg.name} Dockerfile tag`)}`);
    }
    if (buildArgs) parts.push(buildArgs);
    if (step.output !== null && step.output !== false) {
      const output = interpolate(step.output ?? 'out', vars, `${pkg.name} Dockerfile output`);
      parts.push(`--output ${displayPath(root, resolve(pkg.dir, output))}`);
    }
    parts.push(displayPath(root, resolve(pkg.dir, context)));
    return parts.join(' ');
  }
  if (step.type === 'copy') {
    const dest = interpolate(step.dest, vars, `${pkg.name} copy dest`);
    const destDisplay = isAbsolute(dest) ? displayPath(root, dest) : dest;
    return `copy ${step.src} -> ${destDisplay}`;
  }
  return `cmd: ${interpolate(step.cmd, vars, `${pkg.name} cmd`)}`;
}

function planSteps(pkg, rawSteps, vars, root, scope = [], pathPrefix = '') {
  return rawSteps.map((step) => {
    const isSubBuild = step.type === 'sub-build';
    const stepId = pathPrefix ? `${pathPrefix}/${step.index}` : String(step.index);
    const stepVars = isSubBuild ? {
      ...vars,
      PACKAGE: step.subPackage,
      PARENT_PACKAGE: vars.PACKAGE,
      SUB_PACKAGE: step.subPackage,
      SUBPACKAGE: step.subPackage,
    } : vars;
    let conditionPassed;
    try {
      conditionPassed = evaluateCondition(step.condition, stepVars);
    } catch (error) {
      throw new CliError(`${pkg.configPath}: ${error.message}`);
    }
    let planned;
    try {
      planned = {
        ...step,
        id: stepId,
        vars: stepVars,
        scope,
        conditionPassed,
        name: stepName(step),
        label: stepLabel(step, pkg, stepVars, root),
        description: describeStep(step, pkg, stepVars, root),
      };
    } catch (error) {
      throw new CliError(`${pkg.configPath}: ${error.message}`);
    }
    if (isSubBuild) {
      planned.steps = planSteps(pkg, step.steps, stepVars, root, [...scope, step.subPackage], stepId);
    }
    return planned;
  });
}

function flattenActiveSteps(steps, parentActive = true) {
  const active = [];
  for (const step of steps) {
    if (!parentActive || !step.conditionPassed) continue;
    if (step.type === 'sub-build') {
      active.push(...flattenActiveSteps(step.steps, true));
    } else {
      active.push(step);
    }
  }
  return active;
}

function collectStepArtifacts(steps, out) {
  for (const step of steps) {
    for (const artifactFile of step.artifactFiles ?? []) {
      out.push({ spec: artifactFile, vars: step.vars });
    }
    if (step.type === 'sub-build') collectStepArtifacts(step.steps, out);
  }
  return out;
}

function planPackage(root, pkg, opts, dependencyPlans = []) {
  const vars = {
    precache: false,
    JOBS: process.env.JOBS?.trim() || '4',
    ...opts.defines,
    ROOT: root,
    PACKAGE: pkg.name,
    PKG_DIR: pkg.dir,
  };
  const steps = planSteps(pkg, pkg.steps, vars, root);
  const dependencySnapshots = {};
  for (const dependencyPlan of dependencyPlans) {
    dependencySnapshots[dependencyPlan.pkg.name] = dependencyPlan.snapshot.hash;
  }
  const sortedDependencySnapshots = sortedObject(dependencySnapshots);

  const packageArtifacts = pkg.artifactFiles.map((spec) => resolveArtifact(root, pkg, spec, vars));
  annotateStepArtifacts(root, pkg, steps);
  const artifactSpecs = [
    ...packageArtifacts.map((artifact) => artifact),
    ...collectResolvedStepArtifacts(steps, []),
  ];
  const artifacts = [];
  const seenArtifacts = new Set();
  for (const artifact of artifactSpecs) {
    const key = artifact.candidates.join('\0');
    if (seenArtifacts.has(key)) continue;
    seenArtifacts.add(key);
    artifacts.push(artifact);
  }

  const snapshot = snapshotInputs(
    root, pkg, vars, steps, artifacts, opts, sortedDependencySnapshots,
  );
  const { isExcluded } = collectExclusions(root, pkg, vars, steps, artifacts);
  const inventory = inventoryPackage(root, pkg, isExcluded);
  const collectFiles = makePathFileCollector(root, pkg, isExcluded, inventory);
  annotateStepInputs(root, pkg, steps, isExcluded, inventory, collectFiles);
  applyForeignFileFilter(steps);

  const activeSteps = flattenActiveSteps(steps);
  const packageMissing = packageArtifacts.filter((artifact) => !artifact.present);
  const packageArtifactsPresent = packageMissing.length === 0;
  const missing = artifacts.filter((artifact) => !artifact.present);
  const rebuildingDependencies = dependencyPlans
    .filter((dependencyPlan) => !dependencyPlan.skip)
    .map((dependencyPlan) => dependencyPlan.pkg.name);

  const lockPath = join(pkg.dir, 'build.lock');
  const lockInfo = readBuildLock(lockPath);
  const oldLock = lockInfo.valid ? lockInfo.lock : null;
  const lockStepsOld = oldLock?.version === 2 && oldLock.steps ? { ...oldLock.steps } : {};

  let v1Files = null;
  if (!opts.force && oldLock?.version === 1 && packageArtifactsPresent &&
      rebuildingDependencies.length === 0 &&
      JSON.stringify(oldLock.options ?? {}) === JSON.stringify(snapshot.options) &&
      JSON.stringify(sortedObject(oldLock.dependencies ?? {})) ===
        JSON.stringify(sortedDependencySnapshots) &&
      oldLock.files && oldLock.files['build.json'] === snapshot.files['build.json']) {
    v1Files = oldLock.files;
  }

  let forcedReason = null;
  if (opts.force) {
    forcedReason = '--force';
  } else if (rebuildingDependencies.length > 0) {
    forcedReason = `dependencies need rebuilding: ${rebuildingDependencies.join(', ')}`;
  } else if (packageMissing.length > 0) {
    forcedReason = `missing artifacts: ${packageMissing.map((artifact) => artifact.display).join(', ')}`;
  }

  const state = {
    options: snapshot.options,
    dependencySnapshots: sortedDependencySnapshots,
    lockStepsOld,
    v1Files,
    seedEntries: {},
  };
  const result = planStepList(root, pkg, steps, state, forcedReason);
  const leaves = result.leaves;
  const lockSteps = { ...lockStepsOld, ...state.seedEntries };
  const lockCurrent = lockInfo.valid && (leaves.length > 0
    ? leaves.every((leaf) => leaf.lockCurrent)
    : oldLock.hash === snapshot.hash);

  let tasks = [];
  if (leaves.length > 0) {
    for (const leaf of leaves) {
      if (!leaf.dirty) continue;
      tasks.push({ plan: null, leaf, step: leaf.step });
    }
  } else if (!opts.force && rebuildingDependencies.length === 0 && !lockCurrent) {
    tasks.push({ plan: null, leaf: null, step: null, writeLockOnly: true });
  }

  const skip = tasks.length === 0 && packageArtifactsPresent &&
    rebuildingDependencies.length === 0;

  let buildReason = '';
  if (!skip) {
    const dirtyLeaves = leaves.filter((leaf) => leaf.dirty);
    if (dirtyLeaves.length > 0) {
      const reasons = [...new Set(dirtyLeaves.map((leaf) => leaf.reason))];
      const first = dirtyLeaves[0];
      const scope = first.step.scope?.length ? `${first.step.scope.join('/')} · ` : '';
      if (reasons.length === 1 && dirtyLeaves.length > 1) {
        buildReason = reasons[0];
      } else if (dirtyLeaves.length === 1) {
        buildReason = `${scope}${first.reason}`;
      } else {
        buildReason = `${scope}${first.reason} (+${dirtyLeaves.length - 1} more steps)`;
      }
    } else if (!packageArtifactsPresent) {
      buildReason = `missing artifacts: ${packageMissing.map((artifact) => artifact.display).join(', ')}`;
    } else if (!lockInfo.present) {
      buildReason = 'no build.lock';
    } else if (!lockInfo.valid) {
      buildReason = 'invalid build.lock';
    } else {
      buildReason = 'build.lock is out of date';
    }
  }

  const plan = {
    pkg,
    vars,
    steps,
    activeSteps,
    artifacts,
    packageArtifacts,
    packageMissing,
    missing,
    tasks,
    leaves,
    snapshot,
    lockPath,
    lockSteps,
    lockMatches: lockCurrent,
    lockState: lockCurrent
      ? 'ok'
      : !lockInfo.present
        ? 'missing'
        : !lockInfo.valid
          ? 'invalid'
          : 'stale',
    upgradeLock: oldLock?.version === 1 && Object.keys(state.seedEntries).length > 0,
    upToDate: skip,
    skip,
    reason: buildReason || 'up to date',
  };
  for (const task of tasks) task.plan = plan;
  return plan;
}

// ---------------------------------------------------------------------------
// Progress display
// ---------------------------------------------------------------------------

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const ANSI_PATTERN =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

function stripAnsi(text) {
  return String(text).replace(ANSI_PATTERN, '');
}

function sanitizeGhostLine(text) {
  return stripAnsi(text)
    .replace(/\t/g, '  ')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .trimEnd();
}

class Progress {
  constructor(total, mode) {
    this.total = total;
    this.mode = mode;
    this.done = 0;
    this.label = '';
    this.startedAt = Date.now();
    this.spinner = 0;
    this.timer = null;
    this.rendered = false;
    this.drawnLines = 0;
    this.active = false;
    this.ghostLines = [];
    this.currentLine = '';
    this.previewLines = [];
  }

  get barWidth() {
    const columns = process.stdout.columns || 80;
    return Math.max(10, Math.min(28, columns - 56));
  }

  get maxGhostLines() {
    const rows = process.stdout.rows || 24;
    return Math.max(0, Math.min(4, rows - 3));
  }

  bar() {
    const ratio = this.total > 0 ? this.done / this.total : 0;
    const width = this.barWidth;
    const filled = Math.max(0, Math.min(width, Math.round(ratio * width)));
    return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
  }

  line(animated) {
    const percent = this.total > 0 ? Math.round((this.done / this.total) * 100) : 100;
    const elapsed = this.total > 0 ? ` ${((Date.now() - this.startedAt) / 1000).toFixed(1)}s` : '';
    const spin = animated ? `${SPINNER[this.spinner]} ` : '';
    const label = this.label ? ` ${spin}${this.label}${elapsed}` : '';
    return `[${this.bar()}] ${String(percent).padStart(3)}% (${this.done}/${this.total})${label}`;
  }

  clearBlock() {
    if (this.mode !== 'tty' || this.drawnLines === 0) {
      this.drawnLines = 0;
      return;
    }
    const up = this.drawnLines - 1;
    process.stdout.write(up > 0 ? `\r\x1b[${up}A\x1b[J` : '\r\x1b[J');
    this.drawnLines = 0;
  }

  render(animated = true) {
    if (this.mode !== 'tty') return;
    const columns = process.stdout.columns || 80;
    let text = this.line(animated);
    if (text.length > columns - 1) text = `${text.slice(0, Math.max(0, columns - 2))}…`;
    const block = [text];
    const prefix = '  │ ';
    for (const ghost of this.previewLines) {
      const max = Math.max(0, columns - 1 - prefix.length);
      const clipped = ghost.length > max
        ? `${ghost.slice(0, Math.max(0, max - 1))}…`
        : ghost;
      block.push(`\x1b[2m${prefix}${clipped}\x1b[0m`);
    }
    this.clearBlock();
    let output = '';
    block.forEach((line, index) => {
      output += index === 0 ? `\r\x1b[2K${line}` : `\n\r\x1b[2K${line}`;
    });
    process.stdout.write(output);
    this.drawnLines = block.length;
    this.rendered = true;
  }

  commitGhostLine(line) {
    const clean = sanitizeGhostLine(line);
    if (!clean.trim()) return;
    this.ghostLines.push(clean);
    const limit = this.maxGhostLines;
    if (limit <= 0) {
      this.ghostLines = [];
      return;
    }
    while (this.ghostLines.length > limit) this.ghostLines.shift();
  }

  refreshPreview() {
    if (this.maxGhostLines <= 0) {
      this.previewLines = [];
      return;
    }
    const preview = [...this.ghostLines];
    const current = sanitizeGhostLine(this.currentLine);
    if (current.trim()) preview.push(current);
    this.previewLines = preview.slice(-this.maxGhostLines);
  }

  pushOutput(chunk) {
    if (this.mode !== 'tty' || !this.active) return;
    const text = stripAnsi(String(chunk)).replace(/\r\n/g, '\n');
    for (let index = 0; index < text.length; index++) {
      const ch = text[index];
      if (ch === '\n') {
        this.commitGhostLine(this.currentLine);
        this.currentLine = '';
      } else if (ch === '\r') {
        this.currentLine = '';
      } else {
        this.currentLine += ch;
        if (this.currentLine.length > 4096) {
          this.currentLine = this.currentLine.slice(-4096);
        }
      }
    }
    this.refreshPreview();
    this.render();
  }

  startStep(label) {
    this.label = label;
    this.startedAt = Date.now();
    this.spinner = 0;
    this.active = true;
    this.ghostLines = [];
    this.currentLine = '';
    this.previewLines = [];
    if (this.mode === 'tty') {
      this.render();
      this.timer = setInterval(() => {
        this.spinner = (this.spinner + 1) % SPINNER.length;
        this.render();
      }, 100);
      this.timer.unref?.();
    } else if (this.mode === 'plain') {
      console.log(this.line(false));
    }
  }

  finishStep(label, elapsedSeconds) {
    this.stopTimer();
    this.active = false;
    this.done++;
    const message = `✓ ${label} (${elapsedSeconds.toFixed(1)}s)`;
    if (this.mode === 'tty') {
      this.clearBlock();
      this.ghostLines = [];
      this.currentLine = '';
      this.previewLines = [];
      this.rendered = false;
      console.log(message);
    } else {
      console.log(message);
    }
    this.label = '';
  }

  log(message) {
    if (this.mode === 'tty') {
      const hadActive = this.active;
      this.clearBlock();
      this.rendered = false;
      console.log(message);
      if (hadActive) this.render();
    } else {
      console.log(message);
    }
  }

  stopTimer() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  finish() {
    this.stopTimer();
    this.active = false;
    if (this.mode === 'tty') {
      this.clearBlock();
      this.rendered = false;
    } else if (this.mode === 'plain' && this.total > 0) {
      this.done = this.total;
      this.label = '';
      console.log(this.line(false));
    }
  }

  abort() {
    this.stopTimer();
    this.active = false;
    this.clearBlock();
    this.rendered = false;
  }
}

// ---------------------------------------------------------------------------
// Filesystem and process steps
// ---------------------------------------------------------------------------

function copyDirectory(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirectory(from, to);
    } else {
      if (existsSync(to) && statSync(to).isDirectory()) {
        rmSync(to, { recursive: true, force: true });
      }
      mkdirSync(dirname(to), { recursive: true });
      cpSync(from, to, { force: true });
    }
  }
}

function executeCopy(plan, step, root) {
  const { pkg } = plan;
  const vars = step.vars ?? plan.vars;
  const src = resolve(pkg.dir, interpolate(step.src, vars, `${pkg.name} copy src`));
  if (!existsSync(src)) {
    throw new Error(`copy source not found: ${displayPath(root, src)}`);
  }
  const destExpanded = interpolate(step.dest, vars, `${pkg.name} copy dest`);
  const dest = isAbsolute(destExpanded) ? resolve(destExpanded) : resolve(pkg.dir, destExpanded);
  const srcStat = statSync(src);
  if (srcStat.isDirectory()) {
    copyDirectory(src, dest);
  } else {
    let target = dest;
    if (existsSync(dest) && statSync(dest).isDirectory()) {
      target = join(dest, basename(src));
    }
    if (existsSync(target) && statSync(target).isDirectory()) {
      rmSync(target, { recursive: true, force: true });
    }
    mkdirSync(dirname(target), { recursive: true });
    cpSync(src, target, { force: true });
  }
}

function runProcess(command, args, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: options.shell ?? false,
      windowsHide: true,
    });
    let output = '';
    const record = (chunk) => {
      output += chunk.toString();
      if (output.length > 65536) output = output.slice(output.length - 65536);
    };
    const streamOutput = options.verbose && options.progress?.mode !== 'tty';
    child.stdout?.on('data', (chunk) => {
      record(chunk);
      options.onOutput?.(chunk);
      if (streamOutput) process.stdout.write(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      record(chunk);
      options.onOutput?.(chunk);
      if (streamOutput) process.stderr.write(chunk);
    });
    child.on('error', (error) => {
      const err = new Error(`failed to start "${command}": ${error.message}`);
      err.output = output;
      rejectPromise(err);
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolvePromise(output);
      } else {
        const err = new Error(`command exited with code ${code}`);
        err.output = output;
        rejectPromise(err);
      }
    });
  });
}

async function executeDocker(plan, step, root, opts, progress) {
  const { pkg } = plan;
  const vars = step.vars ?? plan.vars;
  const context = resolve(pkg.dir, interpolate(step.context ?? '.', vars, `${pkg.name} Dockerfile context`));
  const args = ['build'];
  const dockerfile = resolve(pkg.dir, interpolate(step.dockerfile ?? 'Dockerfile', vars, `${pkg.name} Dockerfile`));
  if (step.dockerfile || existsSync(dockerfile)) args.push('-f', dockerfile);
  if (typeof step.target === 'string') {
    args.push('--target', interpolate(step.target, vars, `${pkg.name} Dockerfile target`));
  }
  const tags = step.tags ?? step.tag;
  const tagList = typeof tags === 'string' ? [tags] : Array.isArray(tags) ? tags : [];
  for (const tag of tagList) {
    args.push('-t', interpolate(tag, vars, `${pkg.name} Dockerfile tag`));
  }
  if (step.args && typeof step.args === 'object') {
    for (const [key, value] of Object.entries(step.args)) {
      const resolved = interpolate(String(value), vars, `${pkg.name} Dockerfile arg ${key}`);
      args.push('--build-arg', `${key}=${resolved}`);
    }
  }
  if (step.output !== null && step.output !== false) {
    const output = resolve(pkg.dir, interpolate(step.output ?? 'out', vars, `${pkg.name} Dockerfile output`));
    args.push('--output', output);
  }
  args.push(context);
  const dockerEnv = { ...process.env, ROOT: root, PACKAGE: vars.PACKAGE ?? pkg.name };
  if (vars.SUB_PACKAGE !== undefined) {
    dockerEnv.SUB_PACKAGE = String(vars.SUB_PACKAGE);
    dockerEnv.SUBPACKAGE = String(vars.SUB_PACKAGE);
  }
  if (vars.PARENT_PACKAGE !== undefined) dockerEnv.PARENT_PACKAGE = String(vars.PARENT_PACKAGE);
  await runProcess('docker', args, {
    cwd: pkg.dir,
    env: dockerEnv,
    verbose: opts.verbose,
    progress,
    onOutput: (chunk) => progress?.pushOutput(chunk),
  });
}

async function executeStep(plan, step, root, opts, progress) {
  if (step.type === 'sub-build') {
    if (!step.conditionPassed) return;
    for (const child of step.steps) {
      if (child.conditionPassed) await executeStep(plan, child, root, opts, progress);
    }
    return;
  }
  if (step.type === 'Dockerfile') {
    await executeDocker(plan, step, root, opts, progress);
    return;
  }
  if (step.type === 'copy') {
    executeCopy(plan, step, root);
    return;
  }
  if (step.type === 'cmd') {
    const stepVars = step.vars ?? plan.vars;
    const command = interpolate(step.cmd, stepVars, `${plan.pkg.name} cmd`);
    const cwdExpanded = step.cwd
      ? interpolate(step.cwd, stepVars, `${plan.pkg.name} cmd cwd`)
      : '.';
    const cwd = isAbsolute(cwdExpanded)
      ? resolve(cwdExpanded)
      : resolve(plan.pkg.dir, cwdExpanded);
    const env = {
      ...process.env,
      ROOT: root,
      PACKAGE: String(stepVars.PACKAGE ?? plan.pkg.name),
      PRECACHE: String(Boolean(stepVars.precache)),
    };
    if (stepVars.SUB_PACKAGE !== undefined) {
      env.SUB_PACKAGE = String(stepVars.SUB_PACKAGE);
      env.SUBPACKAGE = String(stepVars.SUB_PACKAGE);
    }
    if (stepVars.PARENT_PACKAGE !== undefined) {
      env.PARENT_PACKAGE = String(stepVars.PARENT_PACKAGE);
    }
    for (const [key, value] of Object.entries(opts.defines)) {
      env[key] = String(value);
    }
    await runProcess(command, [], {
      cwd,
      env,
      shell: true,
      verbose: opts.verbose,
      progress,
      onOutput: (chunk) => progress?.pushOutput(chunk),
    });
  }
}

// ---------------------------------------------------------------------------
// CLI commands
// ---------------------------------------------------------------------------

function printList(plans, root) {
  console.log(`Packages under ${root}:`);
  const width = Math.max(...plans.map((plan) => plan.pkg.name.length), 7);
  for (const plan of plans) {
    const status = plan.skip ? 'up to date' : 'needs build';
    const artifactCount = `${plan.artifacts.length - plan.missing.length}/${plan.artifacts.length}`;
    const missing = plan.missing.length
      ? ` missing: ${plan.missing.map((artifact) => artifact.display).join(', ')}`
      : '';
    const active = plan.activeSteps
      .map((step) => {
        const prefix = step.scope?.length ? `${step.scope.join('/')}:` : '';
        const state = step.planState?.dirty ? 'build' : 'skip';
        return `${prefix}${step.name}(${state})`;
      })
      .join(', ') || 'no steps';
    const deps = plan.pkg.dependsOn.length
      ? `  deps: ${plan.pkg.dependsOn.join(', ')}`
      : '';
    console.log(
      `  ${plan.pkg.name.padEnd(width)}  ${status.padEnd(11)}  artifacts ${artifactCount}${missing}  lock: ${plan.lockState}${plan.skip ? '' : `  reason: ${plan.reason}`}${deps}  steps: ${active}`,
    );
  }
}

function cleanPackages(plans, opts) {
  console.log(opts.dryRun ? `Clean dry run (root: ${opts.root}):` : 'Cleaning native packages...');
  const seen = new Set();
  let removed = 0;
  for (const plan of plans) {
    const targets = [];
    for (const artifact of plan.artifacts) {
      for (const candidate of artifact.candidates) targets.push(candidate);
    }
    targets.push(plan.lockPath);
    for (const target of targets) {
      const resolved = resolve(target);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      if (!existsSync(resolved)) continue;
      const shown = displayPath(opts.root, resolved);
      if (opts.dryRun) {
        console.log(`  would remove ${shown}`);
      } else {
        rmSync(resolved, { recursive: true, force: true });
        console.log(`  removed ${shown}`);
      }
      removed++;
    }
  }
  if (removed === 0) {
    console.log('Nothing to clean.');
  } else {
    const verb = opts.dryRun ? 'Would remove' : 'Removed';
    console.log(`${verb} ${removed} path(s) from ${plans.length} package(s).`);
  }
}

function printPlannedStep(step, indent = '  ', parentActive = true) {
  const active = parentActive && step.conditionPassed;
  let suffix = '';
  if (!active) {
    suffix = '  [skipped: condition not met]';
  } else if (step.planState?.dirty) {
    suffix = `  [run: ${step.planState.reason}]`;
  } else if (step.planState) {
    suffix = '  [skip: up to date]';
  }
  console.log(`${indent}- ${step.description}${suffix}`);
  if (step.type === 'sub-build') {
    for (const child of step.steps) printPlannedStep(child, `${indent}  `, active);
  }
}

function printDryRun(plans, root) {
  console.log(`Dry run (root: ${root}):`);
  for (const plan of plans) {
    const name = plan.pkg.name;
    const deps = plan.pkg.dependsOn.length
      ? ` [depends on ${plan.pkg.dependsOn.join(', ')}]`
      : '';
    if (plan.skip) {
      console.log(`\n${name}${deps}: up to date (artifacts ${plan.artifacts.length}/${plan.artifacts.length} present, build.lock current) - skipping`);
      continue;
    }
    console.log(`\n${name}${deps}: build required (${plan.reason})`);
    for (const step of plan.steps) {
      printPlannedStep(step);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    return;
  }
  if (!existsSync(opts.root)) {
    throw new CliError(`root directory does not exist: ${opts.root}`);
  }
  const packages = discoverPackages(opts.root);
  if (packages.length === 0) {
    throw new CliError(`no build.json packages found anywhere under ${opts.root}`);
  }
  const ordered = orderPackages(packages);
  const includeDependencies = !opts.clean;
  const selected = selectPackages(ordered, opts.packages, includeDependencies);

  const plans = [];
  const planByName = new Map();
  for (const pkg of selected) {
    const dependencyPlans = opts.clean
      ? []
      : pkg.dependsOn.map((dep) => {
          const plan = planByName.get(dep);
          if (!plan) {
            throw new CliError(
              `internal dependency ordering error: "${pkg.name}" needs "${dep}"`,
            );
          }
          return plan;
        });
    const plan = planPackage(opts.root, pkg, opts, dependencyPlans);
    plans.push(plan);
    planByName.set(pkg.name, plan);
  }
  if (opts.clean) {
    cleanPackages(plans, opts);
    return;
  }
  if (opts.list) {
    printList(plans, opts.root);
    return;
  }
  if (opts.dryRun) {
    printDryRun(plans, opts.root);
    return;
  }

  const tasks = [];
  for (const plan of plans) {
    if (plan.skip) continue;
    const planTasks = plan.tasks.length > 0
      ? plan.tasks
      : [{ plan, leaf: null, step: null, writeLockOnly: true }];
    for (const planTask of planTasks) {
      const step = planTask.step;
      const scope = step?.scope?.length ? `${step.scope.join(' · ')} · ` : '';
      tasks.push({
        ...planTask,
        label: step
          ? `${plan.pkg.name} · ${scope}${step.label}`
          : `${plan.pkg.name} · no active steps`,
      });
    }
  }

  const mode = !opts.progress
    ? 'off'
    : process.stdout.isTTY && !opts.verbose
      ? 'tty'
      : 'plain';
  const progress = new Progress(tasks.length, mode);
  const overallStart = Date.now();
  let built = 0;
  let skipped = 0;

  for (const plan of plans) {
    if (plan.skip) {
      skipped++;
      if (plan.upgradeLock) writeBuildLock(plan);
      if (mode !== 'off') {
        progress.log(
          `↷ ${plan.pkg.name}: up to date (${plan.artifacts.length}/${plan.artifacts.length} artifacts present) - skipping`,
        );
      } else {
        console.log(
          `↷ ${plan.pkg.name}: up to date (${plan.artifacts.length}/${plan.artifacts.length} artifacts present) - skipping`,
        );
      }
    }
  }

  if (tasks.length === 0) {
    console.log('Nothing to build: all selected packages are up to date.');
    return;
  }

  let currentTask = null;
  try {
    for (let taskIndex = 0; taskIndex < tasks.length; taskIndex++) {
      const task = tasks[taskIndex];
      currentTask = task;
      progress.startStep(task.label);
      const stepStart = Date.now();
      if (task.step) {
        await executeStep(task.plan, task.step, opts.root, opts, progress);
      }
      const elapsed = (Date.now() - stepStart) / 1000;
      progress.finishStep(task.label, elapsed);
      if (task.step && task.leaf) {
        task.plan.lockSteps[task.leaf.id] = task.leaf.entry;
        for (let next = taskIndex + 1; next < tasks.length; next++) {
          const later = tasks[next];
          if (later.plan === task.plan && later.leaf) {
            delete task.plan.lockSteps[later.leaf.id];
          }
        }
      }
      const lockPath = writeBuildLock(task.plan);
      if (opts.verbose) progress.log(`  wrote ${displayPath(opts.root, lockPath)}`);
    }
    // Count packages that actually ran at least one task.
    const builtPlans = new Set(tasks.map((task) => task.plan));
    built = builtPlans.size;
    progress.finish();
  } catch (error) {
    progress.abort();
    if (currentTask) {
      console.error(`\n✗ ${currentTask.label} failed: ${error.message}`);
    } else {
      console.error(`\n✗ ${error.message}`);
    }
    if (error.output) {
      const output = error.output.trimEnd();
      if (output) console.error(output);
    }
    process.exitCode = 1;
    return;
  }

  const elapsedTotal = ((Date.now() - overallStart) / 1000).toFixed(1);
  const parts = [];
  if (built) parts.push(`built ${built}`);
  if (skipped) parts.push(`skipped ${skipped}`);
  console.log(`Done: ${parts.join(', ') || 'nothing to do'} in ${elapsedTotal}s.`);
}

main().catch((error) => {
  if (error instanceof CliError) {
    console.error(`error: ${error.message}`);
    process.exit(2);
  }
  console.error(error?.stack || String(error));
  process.exit(1);
});
