const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(REPO_ROOT, '.markdown-link-check.json');
const CONTRIBUTING_PATH = path.join(REPO_ROOT, 'CONTRIBUTING.md');

function loadIgnoreRegexes() {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  const config = JSON.parse(raw);
  assert.ok(Array.isArray(config.ignorePatterns), 'ignorePatterns must be an array');
  assert.ok(config.ignorePatterns.length > 0, 'ignorePatterns must not be empty');
  return config.ignorePatterns.map((entry, idx) => {
    assert.strictEqual(
      typeof entry.pattern,
      'string',
      `ignorePatterns[${idx}].pattern must be a string`
    );
    assert.ok(entry.pattern.length > 0, `ignorePatterns[${idx}].pattern must not be empty`);
    return new RegExp(entry.pattern);
  });
}

function isIgnored(regexes, url) {
  return regexes.some((re) => re.test(url));
}

describe('Markdown link-checker ignore config (#1389)', () => {
  it('is valid JSON with compilable ignorePatterns', () => {
    const regexes = loadIgnoreRegexes();
    assert.ok(regexes.length >= 2);
  });

  it('ignores intentional localhost, loopback, and RFC 2606 example URLs', () => {
    const regexes = loadIgnoreRegexes();
    const ignoredUrls = [
      'http://localhost',
      'https://localhost',
      'http://localhost:3000',
      'https://localhost:3000',
      'http://localhost:3000/api/health',
      'http://localhost:3001/health',
      'http://localhost:3000?debug=1',
      'http://127.0.0.1',
      'http://127.0.0.1:3000/api/health',
      'http://127.0.0.1:4000/health',
      'http://127.0.0.1:8200',
      'http://[::1]:3000',
      'http://0.0.0.0:3000/health',
      'http://example.com',
      'https://example.com',
      'https://example.com/logo.png',
      'https://example.com#section',
      'https://api.example.com/api/health',
      'https://app.example.com/api/ready',
      'https://your-soroban-rpc.example.com',
      'https://your-sentry-or-webhook.example.com/api/events',
      'https://example.org/docs',
      'https://sub.example.net:8443/path',
    ];

    for (const url of ignoredUrls) {
      assert.strictEqual(
        isIgnored(regexes, url),
        true,
        `Expected local/example URL to be ignored: ${url}`
      );
    }
  });

  it('does not ignore real external links or spoofed lookalike hosts', () => {
    const regexes = loadIgnoreRegexes();
    const realUrls = [
      'https://github.com/ToluLabs/StellarCred',
      'https://github.com/ToluLabs/StellarCred/issues/1389',
      'https://stellar.org',
      'https://soroban.stellar.org/docs',
      'https://docs.github.com/en/issues',
      'https://example.com.attacker.org',
      'https://notexample.com',
      'https://myexample.com/path',
      'https://localhost.evil.com',
      'http://127.0.0.1.evil.com',
      'http://127.0.0.10:3000',
    ];

    for (const url of realUrls) {
      assert.strictEqual(
        isIgnored(regexes, url),
        false,
        `Expected real external URL NOT to be ignored: ${url}`
      );
    }
  });

  it('is documented in CONTRIBUTING.md', () => {
    const contributing = fs.readFileSync(CONTRIBUTING_PATH, 'utf8');
    assert.match(contributing, /\.markdown-link-check\.json/);
  });
});
