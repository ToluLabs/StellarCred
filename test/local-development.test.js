const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

describe('Local development bootstrap and Standalone E2E (#1101/#1102)', () => {
  it('provides Makefile and npm one-command entry points', () => {
    const makefile = fs.readFileSync(path.join(root, 'Makefile'), 'utf8');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.match(makefile, /^dev-setup:/m);
    assert.match(makefile, /^e2e-local:/m);
    assert.strictEqual(pkg.scripts.bootstrap, 'bash scripts/dev-bootstrap.sh');
    assert.strictEqual(pkg.scripts['e2e:local'], 'bash scripts/e2e-local.sh');
  });

  it('defines an ephemeral Standalone Quickstart service', () => {
    const compose = fs.readFileSync(path.join(root, 'docker-compose.standalone.yml'), 'utf8');
    assert.match(compose, /stellar\/quickstart:/);
    assert.match(compose, /--local/);
    assert.match(compose, /--enable core,horizon,rpc/);
  });

  it('makes bootstrap idempotent and seed/deployment state reusable', () => {
    const bootstrap = fs.readFileSync(path.join(root, 'scripts/dev-bootstrap.sh'), 'utf8');
    assert.match(bootstrap, /docker compose/);
    assert.match(bootstrap, /local-deployment\.env/);
    assert.match(bootstrap, /FORCE_DEPLOY/);
    assert.match(bootstrap, /build-contracts|cargo build/);
    assert.match(bootstrap, /build\.sh/);
  });

  it('fails local E2E unless all three proofs verify', () => {
    const e2e = fs.readFileSync(path.join(root, 'scripts/e2e-local.sh'), 'utf8');
    assert.match(e2e, /grep -c '✅ Yes'/);
    assert.match(e2e, /\$verified" -ne 3/);
  });

  it('runs a PR-safe local Standalone job without protected secrets', () => {
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/e2e.yml'), 'utf8');
    assert.match(workflow, /pull_request:/);
    assert.match(workflow, /local-standalone:/);
    assert.match(workflow, /make dev-setup/);
    assert.match(workflow, /make e2e-local/);
  });
});
