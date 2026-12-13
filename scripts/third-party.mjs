// Regenerate from the two npm ci installs and the same Gno checkout as Docker.
// No npm lifecycle scripts or network requests run during notice generation.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
const read = path => readFileSync(path, 'utf8');
const clean = s => s.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trimEnd();
const byName = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const notice = /^(?:licen[cs]e|unlicense|copying|notice|copyright(?:notice)?|patents|third.party.licen[cs]e)(?:$|[.-])/i;
const noticeFiles = dir => readdirSync(dir, { withFileTypes: true })
  .filter(f => f.isFile() && notice.test(f.name)).map(f => f.name).sort();
const outputs = new Map();
const dev = new Map();

// Some npm tarballs declare MIT without shipping a license file. Preserve the
// upstream credits and supply the MIT permission and warranty text locally.
const missing = new Map([
  ['@sapphire/async-queue@1.5.5', ['© 2020 The Sapphire Community and its contributors', 'https://github.com/sapphiredev/utilities/blob/main/LICENSE.md']],
  ['@sapphire/snowflake@3.5.5', ['© 2020 The Sapphire Community and its contributors', 'https://github.com/sapphiredev/utilities/blob/main/LICENSE.md']],
  ['abstract-logging@2.0.1', ['(c) James Sumners', 'https://github.com/jsumners/abstract-logging#license']],
  ['tr46@0.0.3', ['(c) Sebastian Mayr', 'https://github.com/jsdom/tr46/blob/main/LICENSE.md']],
]);

function npmCredits(dir, add) {
  const { packages } = JSON.parse(read(dir + '/package-lock.json'));
  const direct = packages[''].dependencies;
  for (const [path, entry] of Object.entries(packages)) {
    if (!path) continue;
    const name = path.split('node_modules/').at(-1);
    const id = name + '@' + entry.version;
    if (!entry.license) throw Error('Review license for ' + id);
    const url = 'https://www.npmjs.com/package/' + name + '/v/' + entry.version;
    if (entry.dev) {
      const row = '[' + id + '](' + url + ') | ' + entry.license;
      if (!dev.has(row)) dev.set(row, new Set());
      dev.get(row).add(dir);
      continue;
    }
    const base = join(dir, path);
    const installed = JSON.parse(read(join(base, 'package.json')));
    if (installed.name !== name || installed.version !== entry.version) throw Error('Run npm ci in ' + dir);
    const kind = name in direct && path === 'node_modules/' + name ? 'direct' : 'transitive';
    const label = id + ' (' + kind + ', ' + entry.license + ')\n' + url;
    const files = noticeFiles(base);
    if (name === 'undici' && existsSync(join(base, 'lib/web/fetch/LICENSE'))) files.push('lib/web/fetch/LICENSE');
    if (!files.length) {
      const credit = missing.get(id);
      const mit = read('web/node_modules/qrcode/LICENSE');
      if (!credit || entry.license !== 'MIT' || !mit.includes('Permission is hereby granted')) {
        throw Error('Missing license for ' + id);
      }
      add(label + '\n' + credit[1], 'MIT License\n\nCopyright ' + credit[0] + '\n\n' + mit.slice(mit.indexOf('Permission is hereby granted')));
    }
    for (const file of files) {
      let text = read(join(base, file));
      if (name === 'qrcode' && file === 'LICENSE') {
        text = 'QRCode for JavaScript\nCopyright (c) 2009 Kazuhiko Arase\nCopyright (c) 2011 Ryan Day\n' +
          'QR Code is a registered trademark of DENSO WAVE INCORPORATED.\n\n' + text;
      }
      add(label + ' — ' + file, text);
    }
  }
}

function goCredits(add) {
  const gno = resolve(process.env.GNOROOT || join(homedir(), 'gno-v1.8.0'));
  const docker = read('server/Dockerfile');
  const pin = docker.match(/^ARG GNO_COMMIT=([0-9a-f]{40})$/m)[1];
  const version = docker.match(/^ARG GNO_VERSION=(\S+)$/m)[1];
  const run = (bin, ...args) => execFileSync(bin, args, {
    cwd: gno, encoding: 'utf8',
    env: { ...process.env, GOOS: 'linux', GOARCH: 'amd64', CGO_ENABLED: '0', GOWORK: 'off', GOPROXY: 'off' },
  }).trim();
  if (run('git', 'rev-parse', 'HEAD') !== pin || run('git', 'status', '--porcelain', '--untracked-files=no')) {
    throw Error('Use a clean checkout at ' + pin);
  }
  const goRoot = run('go', 'env', 'GOROOT');
  const lic = [join(goRoot, 'LICENSE'), join(goRoot, '..', 'LICENSE')].find(existsSync);
  if (!lic) throw Error('Missing Go toolchain license');
  add('Go standard library and runtime — https://go.dev/LICENSE', read(lic));
  const format = '{{if .Module}}{{.Module.Path}}|{{.Module.Version}}|{{.Module.Dir}}|{{.Dir}}{{end}}';
  const lines = run('go', 'list', '-deps', '-mod=readonly', '-buildvcs=false', '-f', format, './gno.land/cmd/gnokey');
  const modules = new Map();
  const visited = new Set();
  for (const row of lines.split('\n').filter(Boolean)) {
    const [mod, v, base, pkg] = row.split('|');
    const local = mod === 'github.com/gnolang/gno';
    const id = mod + '@' + (local ? version : v);
    const url = local ? 'https://github.com/gnolang/gno/tree/' + pin : 'https://pkg.go.dev/' + id;
    modules.set(mod, v);
    // Include package-specific overrides (notably tm2) and module-level notices.
    for (let d = pkg; !visited.has(d); d = dirname(d)) {
      if (relative(base, d).startsWith('..')) throw Error('Unexpected module path for ' + id);
      visited.add(d);
      const files = noticeFiles(d);
      if (d === base && !files.length) {
        if (id !== 'github.com/mimoo/StrobeGo@v0.0.0-20181016162300-f8f6d4d2b643') throw Error('Review ' + id);
        // The pinned module predates LICENSE. Its four non-test source files
        // match the blobs in this later Apache-2.0 upstream tree.
        const upstream = 'https://github.com/mimoo/StrobeGo/blob/9a04d6ca976b8d7659e0f776076213df696dca4a/LICENSE';
        add(id + '\n' + url + '\nUpstream license for matching sources: ' + upstream +
          '\nKeccak files copyright 2014, 2015 The Go Authors. All rights reserved. See the Go license in this file.', read('LICENSE'));
      }
      for (const f of files) {
        const path = join(d, f);
        add(id + ' — ' + relative(base, path) + '\n' + url, read(path));
      }
      if (d === base) break;
    }
  }
  for (const [, mod, v] of read('tools/testsigs/go.mod').matchAll(/^\s*(\S+) (v\S+) \/\/ indirect$/gm)) {
    if (modules.get(mod) !== v) throw Error('Review additional testsigs module ' + mod + '@' + v);
  }
  console.log('Go modules including Gno:', modules.size);
}

for (const dir of ['web', 'server']) {
  const groups = new Map();
  function add(label, text) {
    const body = clean(text);
    if (!body || body.includes('\uFFFD')) throw Error('Check notice encoding for ' + label);
    if (!groups.has(body)) groups.set(body, new Set());
    groups.get(body).add(label);
  }
  npmCredits(dir, add);
  if (dir === 'server') goCredits(add);
  const title = dir === 'web' ? 'Flick web application' : 'Flick server and gnokey (Linux amd64, CGO disabled)';
  const blocks = [...groups].map(([body, names]) => [...names].sort().join('\n') + '\n\n' + body).sort(byName);
  outputs.set(dir === 'web' ? 'web/public/THIRD_PARTY_NOTICES.txt' : 'server/THIRD_PARTY_NOTICES.txt',
    title + ' — third-party notices\nBuilt on Gno.land — https://gno.land/\n' +
    'Sources and credits — https://github.com/DasRasyo/flick/blob/main/THIRD_PARTY_NOTICES.md\n\n' +
    'The npm inventory covers the production dependency tree, including packages that may be omitted by bundling.\n' +
    'Components sharing the same notice are listed together.\n\n' + blocks.join('\n\n' + '='.repeat(72) + '\n\n') + '\n');
}
outputs.set('docs/development-dependencies.md', [
  '# Development dependencies', '',
  'Generated by `node scripts/third-party.mjs` from both npm lockfiles. Includes optional binaries for other platforms.',
  'Each package link identifies the exact release. See [runtime credits](../THIRD_PARTY_NOTICES.md) for shipped dependencies.', '',
  '| Package | Declared license | Used by |', '| --- | --- | --- |',
  ...[...dev.keys()].sort().map(row => '| ' + row + ' | ' + [...dev.get(row)].join(', ') + ' |'), '',
].join('\n'));
for (const [file, text] of outputs) {
  if (process.argv.includes('--check')) {
    if (read(file) !== text) throw Error('Stale notices: ' + file);
  } else writeFileSync(file, text);
  console.log(file, Buffer.byteLength(text), 'bytes');
}
