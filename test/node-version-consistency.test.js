const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

/**
 * Extracts the leading Node.js major version integer from `.nvmrc`,
 * `package.json` `engines.node`, or a CI workflow `NODE_VERSION` value.
 */
function parseMajorVersion(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const match = trimmed.match(/^(?:[<>]=?|[~^]=?|\s)*v?(\d+)(?:\.(?:\d+|x|\*)){0,2}\b/i);
  if (!match) {
    return null;
  }
  const major = Number.parseInt(match[1], 10);
  return Number.isInteger(major) && major > 0 ? major : null;
}

/**
 * Extracts the default Node.js version configured in `.github/workflows/ci.yml`.
 */
function extractCiNodeVersion(workflowContent) {
  const envMatch = workflowContent.match(/^\s*NODE_VERSION:\s*['"]?([^'"#\r\n]+?)['"]?\s*(?:#.*)?$/m);
  if (envMatch) {
    return envMatch[1].trim();
  }
  const stepMatch = workflowContent.match(/^\s*node-version:\s*['"]?(\d[^'"#\r\n]*)['"]?\s*(?:#.*)?$/m);
  if (stepMatch) {
    return stepMatch[1].trim();
  }
  return null;
}

/**
 * Checks Node.js major-version consistency across `.nvmrc` (if present),
 * root `package.json` `engines.node` (if present), and `.github/workflows/ci.yml`.
 */
function checkNodeVersionConsistency(repoRoot) {
  const sources = [];
  const mismatches = [];

  const nvmrcPath = path.join(repoRoot, '.nvmrc');
  if (fs.existsSync(nvmrcPath)) {
    const raw = fs.readFileSync(nvmrcPath, 'utf8').trim();
    const major = parseMajorVersion(raw);
    if (major === null) {
      mismatches.push(`.nvmrc contains an unparseable Node.js version: ${JSON.stringify(raw)}`);
    } else {
      sources.push({ source: '.nvmrc', raw, major });
    }
  }

  const pkgPath = path.join(repoRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const enginesNode = pkg?.engines?.node;
    if (typeof enginesNode === 'string' && enginesNode.trim().length > 0) {
      const raw = enginesNode.trim();
      const major = parseMajorVersion(raw);
      if (major === null) {
        mismatches.push(
          `package.json engines.node contains an unparseable Node.js version: ${JSON.stringify(raw)}`
        );
      } else {
        sources.push({ source: 'package.json engines.node', raw, major });
      }
    }
  }

  const ciWorkflowPath = path.join(repoRoot, '.github', 'workflows', 'ci.yml');
  if (fs.existsSync(ciWorkflowPath)) {
    const workflowContent = fs.readFileSync(ciWorkflowPath, 'utf8');
    const raw = extractCiNodeVersion(workflowContent);
    if (raw !== null) {
      const major = parseMajorVersion(raw);
      if (major === null) {
        mismatches.push(
          `.github/workflows/ci.yml contains an unparseable Node.js version: ${JSON.stringify(raw)}`
        );
      } else {
        sources.push({ source: '.github/workflows/ci.yml', raw, major });
      }
    }
  }

  for (let i = 0; i < sources.length; i += 1) {
    for (let j = i + 1; j < sources.length; j += 1) {
      const a = sources[i];
      const b = sources[j];
      if (
        a.source === 'package.json engines.node' &&
        b.source === '.github/workflows/ci.yml' &&
        a.raw.startsWith('>=') &&
        b.major >= a.major
      ) {
        continue;
      }
      if (
        b.source === 'package.json engines.node' &&
        a.source === '.github/workflows/ci.yml' &&
        b.raw.startsWith('>=') &&
        a.major >= b.major
      ) {
        continue;
      }
      if (a.major !== b.major) {
        mismatches.push(
          `Node.js major version mismatch: ${a.source} specifies ${JSON.stringify(a.raw)} (major ${a.major}) vs ${b.source} specifies ${JSON.stringify(b.raw)} (major ${b.major})`
        );
      }
    }
  }

  return {
    ok: mismatches.length === 0,
    sources,
    mismatches,
  };
}

function createFixture({ nvmrc, enginesNode, ciWorkflow }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stellarcred-node-version-'));
  if (nvmrc !== undefined) {
    fs.writeFileSync(path.join(dir, '.nvmrc'), `${nvmrc}\n`, 'utf8');
  }
  const pkg = { name: 'fixture', version: '0.0.0' };
  if (enginesNode !== undefined) {
    pkg.engines = { node: enginesNode };
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8');
  if (ciWorkflow !== undefined) {
    const workflowDir = path.join(dir, '.github', 'workflows');
    fs.mkdirSync(workflowDir, { recursive: true });
    fs.writeFileSync(path.join(workflowDir, 'ci.yml'), ciWorkflow, 'utf8');
  }
  return dir;
}

describe('Node.js .nvmrc, package.json engines.node, and CI workflow consistency (#1390)', () => {
  it('verifies repository Node.js version configuration is consistent across present sources', () => {
    const result = checkNodeVersionConsistency(REPO_ROOT);
    assert.equal(
      result.ok,
      true,
      `Expected consistent Node.js major versions, found:\n${result.mismatches.join('\n')}`
    );
    const ciSource = result.sources.find((entry) => entry.source === '.github/workflows/ci.yml');
    assert.ok(ciSource, '.github/workflows/ci.yml must declare a Node.js version');
    assert.equal(typeof ciSource.major, 'number');
    assert.ok(ciSource.major >= 20, `Expected CI Node major >= 20, got ${ciSource.major}`);
  });

  it('passes when .nvmrc, package.json engines.node, and CI workflow agree on major version', () => {
    const dir = createFixture({
      nvmrc: 'v20.11.1',
      enginesNode: '>=20.0.0 <21.0.0',
      ciWorkflow: 'env:\n  NODE_VERSION: "20"\n',
    });
    try {
      const result = checkNodeVersionConsistency(dir);
      assert.equal(result.ok, true, result.mismatches.join('\n'));
      assert.equal(result.sources.length, 3);
      assert.deepEqual(
        result.sources.map((s) => s.major),
        [20, 20, 20]
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes when .nvmrc is absent and package.json engines.node matches CI workflow', () => {
    const dir = createFixture({
      enginesNode: '^20.10.0',
      ciWorkflow: 'env:\n  NODE_VERSION: "20"\n',
    });
    try {
      const result = checkNodeVersionConsistency(dir);
      assert.equal(result.ok, true, result.mismatches.join('\n'));
      assert.equal(result.sources.length, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports clear mismatch details when .nvmrc diverges from package.json engines.node', () => {
    const dir = createFixture({
      nvmrc: '22',
      enginesNode: '>=20.0.0',
      ciWorkflow: 'env:\n  NODE_VERSION: "20"\n',
    });
    try {
      const result = checkNodeVersionConsistency(dir);
      assert.equal(result.ok, false);
      assert.ok(
        result.mismatches.some(
          (msg) =>
            msg.includes('.nvmrc') &&
            msg.includes('package.json engines.node') &&
            msg.includes('major 22') &&
            msg.includes('major 20')
        ),
        `Expected clear .nvmrc vs package.json mismatch message, got: ${result.mismatches.join('; ')}`
      );
      assert.ok(
        result.mismatches.some(
          (msg) =>
            msg.includes('.nvmrc') &&
            msg.includes('.github/workflows/ci.yml') &&
            msg.includes('major 22') &&
            msg.includes('major 20')
        ),
        `Expected clear .nvmrc vs ci.yml mismatch message, got: ${result.mismatches.join('; ')}`
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports clear mismatch details when package.json engines.node diverges from CI workflow', () => {
    const dir = createFixture({
      enginesNode: '>=22',
      ciWorkflow: 'env:\n  NODE_VERSION: "20"\n',
    });
    try {
      const result = checkNodeVersionConsistency(dir);
      assert.equal(result.ok, false);
      assert.equal(result.mismatches.length, 1);
      assert.match(result.mismatches[0], /package\.json engines\.node/);
      assert.match(result.mismatches[0], /\.github\/workflows\/ci\.yml/);
      assert.match(result.mismatches[0], /major 22/);
      assert.match(result.mismatches[0], /major 20/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports an error when .nvmrc contains an unparseable version string', () => {
    const dir = createFixture({
      nvmrc: 'lts/*',
      enginesNode: '>=20',
    });
    try {
      const result = checkNodeVersionConsistency(dir);
      assert.equal(result.ok, false);
      assert.ok(
        result.mismatches.some((msg) => msg.includes('.nvmrc') && msg.includes('unparseable')),
        `Expected unparseable .nvmrc message, got: ${result.mismatches.join('; ')}`
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
