import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function fail(msg) {
  console.error(`[check:FAIL] ${msg}`);
  process.exit(1);
}

// 1. Ensure forbidden output folders do not exist
for (const forbidden of ['dist', 'build']) {
  if (fs.existsSync(path.join(rootDir, forbidden))) {
    fail(`Forbidden build directory "/${forbidden}" exists. Remove it to prevent GitHub sync filtering.`);
  }
}

// 2. Verify required plugin files exist
for (const reqFile of ['manifest.json', 'index.js', 'style.css', 'src/constants.js', 'preview/index.html', 'package.json']) {
  if (!fs.existsSync(path.join(rootDir, reqFile))) {
    fail(`Required file missing: /${reqFile}`);
  }
}

// 3. Verify version synchronization across all 4 versioned files
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
const constantsText = fs.readFileSync(path.join(rootDir, 'src/constants.js'), 'utf8');
const previewHtml = fs.readFileSync(path.join(rootDir, 'preview/index.html'), 'utf8');

const constMatch = constantsText.match(/PLUGIN_VERSION\s*=\s*['"]([^'"]+)['"]/);
const htmlMatch = previewHtml.match(/id="plugin-version">v([^<]+)</);

const vPkg = pkg.version;
const vManifest = manifest.version;
const vConst = constMatch ? constMatch[1] : null;
const vHtml = htmlMatch ? htmlMatch[1] : null;

if (!vPkg || vPkg !== vManifest || vPkg !== vConst || vPkg !== vHtml) {
  fail(
    `Version mismatch detected! package.json=${vPkg}, manifest.json=${vManifest}, src/constants.js=${vConst}, preview/index.html=${vHtml}`
  );
}

// 4. Collect all JS/MJS files and check syntax + relative ES module imports
function collectJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(full, out);
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

const jsFiles = collectJsFiles(rootDir);
for (const file of jsFiles) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    fail(`Syntax error in ${path.relative(rootDir, file)}:\n${err.stderr?.toString() || err.message}`);
  }

  const content = fs.readFileSync(file, 'utf8');
  const importRegex = /\bfrom\s+['"](\.[^'"]+)['"]/g;
  let match;
  while ((match = importRegex.exec(content)) !== null) {
    const spec = match[1];
    const resolved = path.resolve(path.dirname(file), spec);
    if (!fs.existsSync(resolved)) {
      fail(`Broken relative import "${spec}" in ${path.relative(rootDir, file)}`);
    }
  }
}

console.log(`[check:OK] Version v${vPkg} synchronized across all 4 files; ${jsFiles.length} JS modules syntax & import verified.`);
