'use strict';

// Validates every committed .env example file (#1385).
//
// Example env files are copied verbatim into real .env files, so they must
// (1) stay valid KEY=value syntax that dotenv-style loaders parse the same way,
// and (2) never carry real credentials. This test finds every `.env*.example`
// file in the repository and checks both. It needs nothing beyond Node.
//
// Run: node --test test/env-example.test.js

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

// Directories that hold installed or generated files, never committed examples.
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  '.next',
  'dist',
  'build',
  'coverage',
  '.nyc_output',
]);

const EXAMPLE_FILE = /^\.env(\.[\w-]+)*\.example$/;

function findEnvExamples(dir = REPO_ROOT, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) findEnvExamples(path.join(dir, entry.name), found);
    } else if (entry.isFile() && EXAMPLE_FILE.test(entry.name)) {
      found.push(path.relative(REPO_ROOT, path.join(dir, entry.name)).split(path.sep).join('/'));
    }
  }
  return found.sort();
}

// ── Syntax ──────────────────────────────────────────────────────────────────

const ASSIGNMENT = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
// A commented-out assignment such as `# API_KEY=` or `#DATABASE_URL=...`.
const COMMENTED_ASSIGNMENT = /^#\s*([A-Z_][A-Z0-9_]*)=(\S*)/;

function unquote(raw) {
  const value = raw.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);
    if (end === -1) return { error: 'unterminated quoted value' };
    const rest = value.slice(end + 1).trim();
    if (rest !== '' && !rest.startsWith('#')) {
      return { error: 'text after the closing quote' };
    }
    return { value: value.slice(1, end) };
  }
  return { value };
}

// Returns { entries, comments, errors }. Every non-blank line must be a
// comment or a KEY=value assignment.
function parseEnvExample(text) {
  const entries = [];
  const comments = [];
  const errors = [];
  text.split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim();
    const lineNo = index + 1;
    if (line === '') return;
    if (line.startsWith('#')) {
      const m = COMMENTED_ASSIGNMENT.exec(line);
      if (m) comments.push({ key: m[1], value: m[2], line: lineNo, commented: true });
      comments.push({ text: line, line: lineNo });
      return;
    }
    const m = ASSIGNMENT.exec(line);
    if (!m) {
      errors.push(`line ${lineNo}: not a KEY=value assignment or comment: ${line.slice(0, 60)}`);
      return;
    }
    const parsed = unquote(m[2]);
    if (parsed.error) {
      errors.push(`line ${lineNo}: ${m[1]}: ${parsed.error}`);
      return;
    }
    entries.push({ key: m[1], value: parsed.value, line: lineNo });
  });
  return { entries, comments, errors };
}

// ── Secrets ─────────────────────────────────────────────────────────────────

// Keys whose value is a credential. Their example value must be empty or an
// obvious placeholder.
const SECRET_KEY = /(SECRET|PRIVATE|PASSWORD|PASSWD|TOKENS?$|API_KEY$|ACCESS_KEY$|ENCRYPTION_KEY$|SIGNING_KEY$|CREDENTIALS?$|DSN$)/;
// Settings about a secret rather than the secret itself: limits, timeouts,
// file paths, header names. RATE_LIMIT_MAX_API_KEY is a request count, and
// DB_SSL_KEY_PATH is a path.
const NOT_A_SECRET = /(^|_)(MAX|MIN|LIMIT|TTL|TIMEOUT|SECONDS|MS|COUNT|SIZE|ENABLED|PATH|FILE|HEADER)(_|$)/;

function isSecretKey(key) {
  return SECRET_KEY.test(key) && !NOT_A_SECRET.test(key);
}

const PLACEHOLDER = /^(<[^<>]+>|\$\{[A-Z0-9_]+\}|.*\b(your|changeme|change[-_]me|replace[-_]?me|placeholder|example|redacted)\b.*|x{3,}|\*{3,}|\.{3})$/i;

function isPlaceholder(value) {
  return value === '' || PLACEHOLDER.test(value);
}

// Shapes of real key material. Checked on every line, comments included,
// because a "commented-out example" is still published with the repository.
const SECRET_SHAPES = [
  { name: 'Stellar secret seed', re: /\bS[A-Z2-7]{55}\b/ },
  { name: 'PEM private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: '32-byte hex key', re: /\b(?:0x)?[0-9a-fA-F]{64}\b/ },
  { name: 'AWS access key id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'Stripe live key', re: /\b[sr]k_live_[A-Za-z0-9]{16,}\b/ },
];

// Credentials embedded in a URL are allowed only for local development hosts:
// localhost, loopback addresses, or a single-label docker-compose service name
// such as `postgres` or `replica1`. Anything with a dot is a real host.
const URL_WITH_USERINFO = /\b[a-z][a-z0-9+.-]*:\/\/([^\s/@:]+):([^\s/@]+)@([^\s/:?#,]+)/gi;

function isLocalHost(host) {
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    host.endsWith('.localhost') ||
    /^[a-z0-9-]+$/i.test(host)
  );
}

function findSecretProblems({ entries, comments }) {
  const problems = [];
  const assignments = [...entries, ...comments.filter((c) => c.commented)];
  for (const { key, value, line, commented } of assignments) {
    if (isSecretKey(key) && !isPlaceholder(value)) {
      const where = commented ? 'commented-out ' : '';
      problems.push(`line ${line}: ${where}${key} has a value; leave it empty or use a placeholder like <your-${key.toLowerCase().replace(/_/g, '-')}>`);
    }
  }
  const lines = [
    ...entries.map((e) => ({ line: e.line, text: e.value })),
    ...comments.filter((c) => c.text !== undefined),
  ];
  for (const { line, text } of lines) {
    for (const { name, re } of SECRET_SHAPES) {
      if (re.test(text)) problems.push(`line ${line}: looks like a ${name}`);
    }
    for (const m of text.matchAll(URL_WITH_USERINFO)) {
      const [, , password, host] = m;
      if (!isPlaceholder(password) && !isLocalHost(host)) {
        problems.push(`line ${line}: URL embeds credentials for non-local host ${host}`);
      }
    }
  }
  return problems;
}

function checkEnvExample(text) {
  const parsed = parseEnvExample(text);
  return [...parsed.errors, ...findSecretProblems(parsed)];
}

// ── Tests ───────────────────────────────────────────────────────────────────

const files = findEnvExamples();

describe('.env example files (#1385)', () => {
  test('discovery finds the committed example files', () => {
    // Guards against the walk silently finding nothing and every check passing.
    for (const expected of ['.env.example', 'frontend/.env.example', 'services/indexer/.env.example']) {
      assert.ok(files.includes(expected), `${expected} not found; found: ${files.join(', ')}`);
    }
  });

  for (const file of files) {
    test(`${file} parses cleanly and has no real credentials`, () => {
      const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
      const { entries } = parseEnvExample(text);
      assert.ok(entries.length > 0, `${file} defines no variables`);
      const problems = checkEnvExample(text);
      assert.deepEqual(problems, [], `${file}:\n  ${problems.join('\n  ')}`);
    });
  }
});

// The checker itself, so a regression in it cannot pass every file by accident.
describe('env example checker', () => {
  test('accepts empty secrets, placeholders, comments and local dev URLs', () => {
    const ok = [
      '# comment',
      '',
      'ISSUER_PRIVATE_KEY=',
      'SESSION_SECRET=<your-session-secret>',
      'PLAID_SECRET=changeme',
      'export LOG_LEVEL=info',
      'NETWORK_PASSPHRASE=Test SDF Network ; September 2015',
      'QUOTED="Test SDF Network ; September 2015"',
      'DATABASE_URL=postgres://indexer:indexer@localhost:5432/indexer',
      '# REPLICAS=postgres://indexer:indexer@replica1:5432/indexer',
      '# API_KEY=',
      'STELLARCRED_REGISTRY_ID=CBEXHUMCNS4TJWNYXRFJNIWCNUW62MHAXL4JOBT764CLMHAPNJKIRWXV',
      'RATE_LIMIT_MAX_API_KEY=600',
    ].join('\n');
    assert.deepEqual(checkEnvExample(ok), []);
  });

  test('rejects lines that are not KEY=value', () => {
    assert.equal(checkEnvExample("cat > .env.example << 'EOF'").length, 1);
    assert.equal(checkEnvExample('EOF').length, 1);
    assert.equal(checkEnvExample('BAD KEY=1').length, 1);
    assert.equal(checkEnvExample('QUOTED="unterminated').length, 1);
  });

  test('rejects a filled-in secret, active or commented out', () => {
    assert.equal(checkEnvExample('ISSUER_PRIVATE_KEY=hunter2').length, 1);
    assert.equal(checkEnvExample('UPSTASH_REDIS_REST_TOKEN=AbC123').length, 1);
    assert.equal(checkEnvExample('# WEBHOOK_SIGNING_SECRET=s3cr3t').length, 1);
  });

  test('rejects key material by shape, even under a harmless name or in a comment', () => {
    // Built at runtime so no secret-shaped literal is committed.
    const seed = 'S' + 'B'.repeat(55);
    const hex = 'ab'.repeat(32);
    assert.ok(checkEnvExample(`FOO=${seed}`).length >= 1);
    assert.ok(checkEnvExample(`# example: ${hex}`).length >= 1);
    assert.ok(checkEnvExample(`# -----BEGIN EC ${'PRIVATE'} KEY-----`).length >= 1);
  });

  test('rejects URL credentials for a real host', () => {
    assert.equal(
      checkEnvExample('DATABASE_URL=postgres://admin:pa55@db.example-prod.com:5432/app').length,
      1,
    );
  });
});
