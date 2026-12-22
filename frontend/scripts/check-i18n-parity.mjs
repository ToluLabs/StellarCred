import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolves relative to scripts/ directory to frontend/messages
const LOCALES_DIR = path.resolve(__dirname, '../messages');
const DEFAULT_LOCALE = 'en.json';

function getLeafEntries(obj, prefix = '', out = new Map()) {
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      getLeafEntries(value, fullKey, out);
    } else {
      out.set(fullKey, value);
    }
  }
  return out;
}

function placeholders(value) {
  if (typeof value !== 'string') return '';
  return [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort().join(',');
}

function runCheck() {
  if (!fs.existsSync(LOCALES_DIR)) {
    console.error(`❌ Locales directory not found at ${LOCALES_DIR}`);
    process.exit(1);
  }

  const files = fs.readdirSync(LOCALES_DIR).filter((f) => f.endsWith('.json'));

  if (!files.includes(DEFAULT_LOCALE)) {
    console.error(`❌ Default locale file ${DEFAULT_LOCALE} missing in ${LOCALES_DIR}`);
    process.exit(1);
  }

  const defaultContent = JSON.parse(
    fs.readFileSync(path.join(LOCALES_DIR, DEFAULT_LOCALE), 'utf8')
  );
  const defaultEntries = getLeafEntries(defaultContent);
  const defaultKeys = new Set(defaultEntries.keys());

  let hasErrors = false;

  for (const file of files) {
    if (file === DEFAULT_LOCALE) continue;

    const content = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, file), 'utf8'));
    const currentEntries = getLeafEntries(content);
    const currentKeys = new Set(currentEntries.keys());

    const missingKeys = [...defaultKeys].filter((k) => !currentKeys.has(k));
    const extraKeys = [...currentKeys].filter((k) => !defaultKeys.has(k));

    const placeholderMismatches = [...defaultKeys].filter(
      (k) => currentKeys.has(k) && placeholders(defaultEntries.get(k)) !== placeholders(currentEntries.get(k)),
    );

    if (missingKeys.length > 0 || extraKeys.length > 0 || placeholderMismatches.length > 0) {
      hasErrors = true;
      console.error(`\n❌ i18n key mismatch found in ${file}:`);
      if (missingKeys.length > 0) {
        console.error(`  Missing keys (present in ${DEFAULT_LOCALE}):`);
        missingKeys.forEach((k) => console.error(`    - ${k}`));
      }
      if (extraKeys.length > 0) {
        console.error(`  Extra keys (not in ${DEFAULT_LOCALE}):`);
        extraKeys.forEach((k) => console.error(`    - ${k}`));
      }
      if (placeholderMismatches.length > 0) {
        console.error('  Placeholder mismatch:');
        placeholderMismatches.forEach((k) => console.error(`    - ${k}`));
      }
    }
  }

  if (hasErrors) {
    console.error('\n❌ Locale key parity check failed.');
    process.exit(1);
  } else {
    console.log(`✅ i18n parity check passed across ${files.length} locale files.`);
  }
}

runCheck();
