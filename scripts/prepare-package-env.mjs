// Copies the WooPOS runtime .env into the packaged app resources so the installed
// desktop app reads its configuration automatically (no manual copying on the till).
//
// Source lookup order (first found wins):
//   1. WOOPOS_PACKAGE_ENV_FILE (explicit path, e.g. a per-store production config)
//   2. apps/desktop/.env
//   3. <repo root>/.env
//
// Output: apps/desktop/release-config/app.env -> bundled as resources/app.env
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const desktopDir = path.join(root, 'apps', 'desktop');

const candidates = [
  process.env.WOOPOS_PACKAGE_ENV_FILE,
  path.join(desktopDir, '.env'),
  path.join(root, '.env'),
].filter(Boolean);

const source = candidates.find((p) => fs.existsSync(p));
if (!source) {
  console.error(
    'Packaging aborted: no .env found to bundle. Create apps/desktop/.env or <repo>/.env ' +
      '(see .env.example), or set WOOPOS_PACKAGE_ENV_FILE.',
  );
  process.exit(1);
}

const raw = fs.readFileSync(source, 'utf8');
const values = {};
for (const rawLine of raw.split(/\r?\n/)) {
  const line = rawLine.trim();
  if (!line || line.startsWith('#')) continue;
  const eq = line.indexOf('=');
  if (eq <= 0) continue;
  let val = line.slice(eq + 1).trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1);
  } else {
    val = val.replace(/\s+#.*$/, '').trim();
  }
  values[line.slice(0, eq).trim()] = val;
}

const mode = values.WOOPOS_ENV;
if (mode !== 'production' && mode !== 'development') {
  console.error(`Packaging aborted: ${source} must set WOOPOS_ENV=production or WOOPOS_ENV=development.`);
  process.exit(1);
}
if (mode === 'production') {
  const required = [
    'WOOPOS_WP_URL',
    'WOOPOS_HMAC_SECRET',
    'WOOPOS_PRINTER_NAME',
    'WOOPOS_SHOP_TIN',
  ];
  const missing = required.filter((k) => !values[k]);
  const problems = [];
  if (missing.length) problems.push(`missing: ${missing.join(', ')}`);
  for (const k of ['WOOPOS_WP_URL', 'WOOPOS_GRA_URL']) {
    if (values[k] && !values[k].startsWith('https://')) problems.push(`${k} must use https://`);
  }
  if (problems.length) {
    console.error(
      `Packaging aborted: ${source} has WOOPOS_ENV=production but ${problems.join('; ')}.\n` +
        'The installed app would refuse to start. Fix the .env, or use WOOPOS_ENV=development for testing.',
    );
    process.exit(1);
  }
}

const outDir = path.join(desktopDir, 'release-config');
fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(source, path.join(outDir, 'app.env'));
console.log(`Bundling runtime config from ${source} -> resources/app.env`);
