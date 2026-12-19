# Adding a New Locale

Step-by-step guide for community translators and frontend contributors adding a new language to `StellarCred`.

## Directory Layout

Translation assets and locale configuration live across two directories under `frontend/`:

- `frontend/public/locales/<locale>/` — Namespace JSON translation files (for example, `common.json`, `verify.json`, `badge.json`).
- `frontend/i18n/` — Locale registry, fallback rules, formatting helpers, and type/key definitions.

Confirm the exact locale tag format (for example, `fr`, `pt-BR`, `es`) and existing namespace filenames in `frontend/public/locales/en/` before creating files.

## Steps to Add a Locale

1. **Copy the reference locale:** Duplicate the base English namespace JSON files from `frontend/public/locales/en/` into `frontend/public/locales/<locale>/`.
2. **Translate values while preserving keys and placeholders:** Keep JSON keys, ICU/interpolation tokens (such as `{{address}}`), and HTML/Markdown structure intact.
3. **Register the locale:** Add `<locale>` to the supported locales list and metadata in `frontend/i18n/` (including fallback and RTL/LTR direction settings if applicable).
4. **Add UI/routing coverage:** Update any language switcher labels or tests that assert the supported locale list.

## Verifying Translation Keys

Run a key-parity and JSON syntax check against the base `en` locale so missing or extra keys are caught before CI:

```bash
node -e '
const fs = require("fs");
const path = require("path");
const baseDir = "frontend/public/locales/en";
const targetDir = "frontend/public/locales/<locale>";
const flatten = (obj, prefix = "") =>
  Object.entries(obj).flatMap(([k, v]) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? flatten(v, prefix ? `${prefix}.${k}` : k)
      : [prefix ? `${prefix}.${k}` : k]
  );
for (const file of fs.readdirSync(baseDir).filter((f) => f.endsWith(".json"))) {
  const baseKeys = new Set(flatten(JSON.parse(fs.readFileSync(path.join(baseDir, file), "utf8"))));
  const targetPath = path.join(targetDir, file);
  if (!fs.existsSync(targetPath)) { console.error(`Missing file: ${targetPath}`); process.exitCode = 1; continue; }
  const targetKeys = new Set(flatten(JSON.parse(fs.readFileSync(targetPath, "utf8"))));
  const missing = [...baseKeys].filter((k) => !targetKeys.has(k));
  const extra = [...targetKeys].filter((k) => !baseKeys.has(k));
  if (missing.length || extra.length) {
    console.error(`${file}: missing=${JSON.stringify(missing)} extra=${JSON.stringify(extra)}`);
    process.exitCode = 1;
  }
}
'