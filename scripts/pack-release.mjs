import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DOCS = ['agent-guide.md', 'tool-reference.md', 'remote.md'];
const BUNDLED = ['lucide-react', 'react', 'react-dom'];
const REQUIRED_JS = ['index.js', 'daemon.js', 'server.js', 'workspace.js'];
const SHEBANG = '#!/usr/bin/env node\n';
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const [srcDir, distDir] = [join(root, 'src'), join(root, 'dist')];
const [releaseDir, stageDir] = [join(distDir, 'release'), join(distDir, 'release', 'package')];

const fail = (msg) => {
  throw new Error(msg);
};
const lstat = (p) => {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    return e?.code === 'ENOENT' ? null : fail(e.message);
  }
};
const assertFile = (p, label) => lstat(p)?.isFile() || fail(`Expected regular file: ${label}`);
const assertDir = (p, label) => lstat(p)?.isDirectory() || fail(`Expected real directory: ${label}`);

function consumerPkg(pkg) {
  const deps = pkg?.dependencies;
  const bad =
    pkg?.name !== 'desmos-mcp' ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(pkg.version)) ||
    pkg.main !== './dist/index.js' ||
    pkg.bin?.['desmos-mcp'] !== './dist/index.js' ||
    !deps ||
    typeof deps !== 'object' ||
    Array.isArray(deps);
  if (bad) fail('Unexpected package.json metadata.');
  if (BUNDLED.some((d) => d in deps)) fail('Bundled-only dep must stay in devDependencies.');
  const cleanDeps = {};
  for (const k of Object.keys(deps).sort()) {
    const v = deps[k];
    if (typeof v !== 'string' || !v || /^(?:file|link|git|git\+\w+|http|https):/i.test(v))
      fail(`Unsupported dependency specifier for "${k}": ${String(v)}`);
    cleanDeps[k] = v;
  }
  return {
    name: pkg.name,
    version: pkg.version,
    private: true,
    description: pkg.description,
    type: pkg.type,
    main: pkg.main,
    bin: { 'desmos-mcp': './dist/index.js' },
    files: ['dist', ...DOCS.map((d) => `docs/${d}`)],
    engines: pkg.engines,
    dependencies: cleanDeps,
    ...(pkg.repository !== undefined && { repository: pkg.repository }),
    ...(pkg.license !== undefined && { license: pkg.license }),
  };
}

function collectFiles() {
  assertDir(srcDir, 'src');
  const modules = [];
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (e.isDirectory()) fail(`Unexpected subdir in src/: ${e.name}`);
    if (e.isFile() && !e.name.endsWith('.d.ts') && /^[A-Za-z0-9][\w.-]*\.ts$/.test(e.name))
      modules.push(e.name.replace(/\.ts$/, '.js'));
  }
  if (REQUIRED_JS.some((r) => !modules.includes(r))) fail('Required module missing from src/.');
  const [webDir, assetsDir] = [join(distDir, 'web'), join(distDir, 'web', 'assets')];
  assertDir(webDir, 'dist/web');
  assertDir(assetsDir, 'dist/web/assets');
  assertFile(join(webDir, 'index.html'), 'dist/web/index.html');
  const assets = [];
  for (const e of fs.readdirSync(assetsDir, { withFileTypes: true })) {
    if (!e.isFile() || !/^[A-Za-z0-9][\w.-]*\.(js|css)$/.test(e.name))
      fail(`Unexpected asset: ${e.name}`);
    assets.push(e.name);
  }
  if (!assets.some((f) => f.endsWith('.js')) || !assets.some((f) => f.endsWith('.css')))
    fail('Expected JS and CSS assets in dist/web/assets/.');
  const html = fs.readFileSync(join(webDir, 'index.html'), 'utf8');
  const refs = [...html.matchAll(/\b(?:src|href)=["']\/assets\/([^"'?#]+)["']/g)].map((m) => m[1]);
  if (!refs.length || refs.some((r) => !assets.includes(r)))
    fail('index.html references missing asset.');
  return { modules, assets };
}

function parsePackFiles(stdout, name, tarball) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    fail(`Invalid JSON from npm pack; expected ${tarball}.`);
  }
  const isObj = data && typeof data === 'object' && !Array.isArray(data);
  const info = Array.isArray(data)
    ? data.length === 1 && data[0]
    : isObj && Object.keys(data).length === 1 && Object.hasOwn(data, name) && data[name];
  if (
    !info ||
    info.filename !== tarball ||
    (info.name !== undefined && info.name !== name) ||
    !Array.isArray(info.files) ||
    !info.files.every((f) => typeof f?.path === 'string')
  )
    fail(`Unexpected npm pack output; expected ${tarball}.`);
  return info.files.map((f) => f.path).sort();
}

function main() {
  const npm = process.env.npm_execpath;
  if (!npm || !fs.statSync(npm).isFile()) fail('Run via npm run pack:release (missing npm_execpath).');
  assertFile(join(root, 'package.json'), 'package.json');
  const pkg = consumerPkg(JSON.parse(fs.readFileSync(join(root, 'package.json'), 'utf8')));
  const tarball = `${pkg.name}-${pkg.version}.tgz`;
  const { modules, assets } = collectFiles();
  assertFile(join(distDir, 'index.js'), 'dist/index.js');
  const raw = fs.readFileSync(join(distDir, 'index.js'));
  const entry =
    raw.subarray(0, 21).toString('utf8') === '#!/usr/bin/env node\r\n'
      ? Buffer.concat([Buffer.from(SHEBANG), raw.subarray(21)])
      : raw;
  if (entry.subarray(0, 20).toString('utf8') !== SHEBANG)
    fail('Expected node shebang in dist/index.js.');

  assertDir(distDir, 'dist');
  const rel = lstat(releaseDir);
  if (!rel) fs.mkdirSync(releaseDir);
  else if (!rel.isDirectory()) fail('Expected real directory: dist/release');
  const stg = lstat(stageDir);
  if (stg && !stg.isDirectory()) fail('Expected real directory: dist/release/package');
  if (stg) fs.rmSync(stageDir, { recursive: true });
  for (const sub of ['docs', 'dist/web/assets']) fs.mkdirSync(join(stageDir, sub), { recursive: true });

  const copies = [
    'README.md',
    'dist/web/index.html',
    ...DOCS.map((d) => `docs/${d}`),
    ...modules.filter((m) => m !== 'index.js').map((m) => `dist/${m}`),
    ...assets.map((a) => `dist/web/assets/${a}`),
  ];
  fs.writeFileSync(join(stageDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  for (const f of copies)
    (assertFile(join(root, f), f), fs.copyFileSync(join(root, f), join(stageDir, f)));
  const binDest = join(stageDir, 'dist/index.js');
  fs.writeFileSync(binDest, entry);
  if (process.platform !== 'win32') {
    fs.chmodSync(binDest, 0o755);
    if ((fs.statSync(binDest).mode & 0o111) !== 0o111) fail('Staged bin must be executable.');
  }
  const staged = ['package.json', 'dist/index.js', ...copies].sort();

  const tmpOut = fs.mkdtempSync(join(releaseDir, '.pack-tmp-'));
  try {
    const args = [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', tmpOut];
    const res = spawnSync(process.execPath, args, { cwd: stageDir, encoding: 'utf8', shell: false });
    if (res.error) throw res.error;
    if (res.status !== 0)
      fail(`npm pack failed (${res.status}): ${(res.stderr || res.stdout || '').trim()}`);
    const packed = parsePackFiles(res.stdout, pkg.name, tarball);
    if (packed.length !== staged.length || packed.some((f, i) => f !== staged[i]))
      fail(`Packed file mismatch.\nExpected: ${staged.join(', ')}\nActual: ${packed.join(', ')}`);
    const [tmpTar, tarPath] = [join(tmpOut, tarball), join(releaseDir, tarball)];
    assertFile(tmpTar, tarball);
    const prev = lstat(tarPath);
    if (prev && !prev.isFile()) fail(`Expected regular file: dist/release/${tarball}`);
    fs.renameSync(tmpTar, tarPath);
    console.log(
      `Staged ${packed.length} files -> dist/release/${tarball} (${fs.lstatSync(tarPath).size} B)`,
    );
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
}

main();
