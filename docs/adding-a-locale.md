# Adding a New Locale

Step-by-step guide for community translators and frontend contributors adding a new language to `StellarCred`.

## Directory Layout

- `frontend/messages/<locale>.json` — one message catalog per locale (`en.json`, `es.json`), loaded by next-intl through `frontend/i18n.config.ts`.
- `frontend/i18n/request.ts` — server-side locale and message resolution.

## Steps to Add a Locale

1. **Copy the reference locale:** copy `frontend/messages/en.json` to `frontend/messages/<locale>.json`.
2. **Translate values while preserving keys and placeholders:** keep JSON keys and interpolation tokens (such as `{network}`) intact.
3. **Register the locale:** add `<locale>` to `locales`, `messages`, and `localeNames` in `frontend/i18n.config.ts`.
4. **Add UI/routing coverage:** the header language switcher picks locales up from the config; update tests that assert the supported locale list.

## Verifying Translation Keys

Run the parity check, which compares keys and placeholders against `en.json`:

```bash
cd frontend && pnpm check:i18n
```
