#!/usr/bin/env bash
# Regenerate Prover.toml for every credential circuit: compute the Poseidon2
# commitment (via the commit circuit) and the issuer's Schnorr signature over it
# (via sign.js), then write the circuit inputs. Run before circuits/scripts/build.sh.
set -euo pipefail
export PATH="$HOME/.nargo/bin:$HOME/.bb/bin:$PATH"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPTS="$ROOT/scripts"
COMMIT="$ROOT/commit"

# Fail fast, before any Prover.toml is touched. commit() runs inside $(...),
# where set -e does not apply, and pipes `nargo execute 2>&1` into grep, which
# swallows "command not found". Without nargo the script would otherwise exit 0
# after rewriting every Prover.toml with a zero commitment.
# shellcheck source=require-nargo.sh
source "$SCRIPTS/require-nargo.sh"
require_nargo

commit() { # value salt -> canonical decimal commitment (2-arity)
  printf 'value = "%s"\nsalt = "%s"\n' "$1" "$2" > "$COMMIT/Prover.toml"
  local raw
  raw=$(cd "$COMMIT" && nargo execute 2>&1 | grep "Circuit output" | sed -E 's/.*Field\((-?[0-9]+)\).*/\1/')
  RAW="$raw" node -e 'const r=21888242871839275222246405745257275088548364400416034343698204186575808495617n;let x=BigInt(process.env.RAW);if(x<0n)x+=r;console.log(x.toString())'
}

commit3() { # value1 value2 salt -> canonical decimal commitment (3-arity, for employment)
  printf 'status = "%s"\nseniority = "%s"\nsalt = "%s"\n' "$1" "$2" "$3" > "$ROOT/commit3/Prover.toml"
  local raw
  raw=$(cd "$ROOT/commit3" && nargo execute 2>&1 | grep "Circuit output" | sed -E 's/.*Field\((-?[0-9]+)\).*/\1/')
  RAW="$raw" node -e 'const r=21888242871839275222246405745257275088548364400416034343698204186575808495617n;let x=BigInt(process.env.RAW);if(x<0n)x+=r;console.log(x.toString())'
}

echo "kyc_proof..."
C=$(commit 42 7)
{ echo "secret = \"42\""; echo "salt = \"7\""; echo "commitment = \"$C\""; node "$SCRIPTS"/sign.js "$C"; } \
  > "$ROOT/kyc_proof/Prover.toml"

echo "age_proof..."
C=$(commit 3650 12345)
{ echo "date_of_birth = \"3650\""; echo "salt = \"12345\""; echo "commitment = \"$C\""; \
  echo "current_date = \"20000\""; echo "threshold_years = \"18\""; node "$SCRIPTS"/sign.js "$C"; } \
  > "$ROOT/age_proof/Prover.toml"

echo "income_proof..."
C=$(commit 250000 99)
{ echo "income = \"250000\""; echo "salt = \"99\""; echo "commitment = \"$C\""; \
  echo "threshold = \"200000\""; node "$SCRIPTS"/sign.js "$C"; } \
  > "$ROOT/income_proof/Prover.toml"

echo "accreditation_proof..."
C=$(commit 1500000 99)
{ echo "net_worth = \"1500000\""; echo "salt = \"99\""; echo "commitment = \"$C\""; \
  echo "threshold = \"1000000\""; node "$SCRIPTS"/sign.js "$C"; } \
  > "$ROOT/accreditation_proof/Prover.toml"

echo "funds_proof..."
C=$(commit 250000 99)
{ echo "balance = \"250000\""; echo "salt = \"99\""; echo "commitment = \"$C\""; \
  echo "threshold = \"200000\""; node "$SCRIPTS"/sign.js "$C"; } \
  > "$ROOT/funds_proof/Prover.toml"

echo "range_proof..."
C=$(commit 40000 2024)
{ echo "value = \"40000\""; echo "salt = \"2024\""; echo "commitment = \"$C\""; \
  echo "min = \"30000\""; echo "max = \"50000\""; node "$SCRIPTS"/sign.js "$C"; } \
  > "$ROOT/range_proof/Prover.toml"

echo "date_range..."
C=$(commit 3650 12345)
{ echo "issued_at = \"3650\""; echo "salt = \"12345\""; echo "commitment = \"$C\""; \
  echo "window_start = \"3000\""; echo "window_end = \"4000\""; node "$SCRIPTS/sign.js" "$C"; } \
  > "$ROOT/date_range/Prover.toml"

echo "jurisdiction_proof (denylist)..."
C=$(commit 566 77)
{ echo "jurisdiction = \"566\""; echo "salt = \"77\""; echo "commitment = \"$C\""; \
  echo "denylist = \"true\""; node "$SCRIPTS"/sign.js "$C"; } \
  > "$ROOT/jurisdiction_proof/Prover.toml"
{ echo "country_code = \"566\""; echo "salt = \"77\""; echo "commitment = \"$C\""; \
  echo "restricted = [\"840\", \"364\", \"408\", \"0\", \"0\", \"0\", \"0\", \"0\"]"; \
  echo "mode = \"0\""; node "$SCRIPTS"/sign.js "$C"; } \
 > "$ROOT/jurisdiction_proof/Prover.toml"

echo "jurisdiction_proof (allowlist)..."
C=$(commit 566 77)
{ echo "country_code = \"566\""; echo "salt = \"77\""; echo "commitment = \"$C\""; \
  echo "restricted = [\"566\", \"276\", \"356\", \"0\", \"0\", \"0\", \"0\", \"0\"]"; \
  echo "mode = \"1\""; node "$SCRIPTS"/sign.js "$C"; } \
  > "$ROOT/jurisdiction_proof/Prover_allowlist.toml"

echo "employment_proof..."
# Commitment binds BOTH status (1=employed) AND the holder's specific
# seniority so the issuer's signature attests to tenure, not just the
# binary "is employed" tag.
C=$(commit3 1 5 11)
{ echo "employment_status = \"1\""; echo "seniority = \"5\""; echo "salt = \"11\""; \
  echo "commitment = \"$C\""; echo "min_seniority = \"3\""; node "$SCRIPTS"/sign.js "$C"; } \
  > "$ROOT/employment_proof/Prover.toml"

echo "fractional_ownership..."
# Commitment binds BOTH the tokenized RWA asset_id (1) AND the holder's
# private holding_balance (5 out of total_supply=100, i.e. 500 bps >= 250 bps).
C=$(commit3 1 5 11)
{ echo "holding_balance = \"5\""; echo "salt = \"11\""; echo "commitment = \"$C\""; \
  echo "asset_id = \"1\""; echo "total_supply = \"100\""; echo "min_share_bps = \"250\""; \
  node "$SCRIPTS"/sign.js "$C"; } \
  > "$ROOT/fractional_ownership/Prover.toml"

echo "set_membership..."
# Allowlist: [840, 276, 566, 356] — ISO 3166-1 numeric codes for US, Germany,
# Nigeria, Israel (a small sample covering varied regions).
# We prove membership for value 840 (US, leaf index 0).
SM_VALUES="840 276 566 356"
SM_MEMBER="840"
SM_SALT="42"
C=$(commit $SM_MEMBER $SM_SALT)
# Compute merkle_root and the Merkle path lines for the member value.
MERKLE_ROOT=$(node "$SCRIPTS"/merkle_tree.js root $SM_VALUES)
MERKLE_LINES=$(node "$SCRIPTS"/merkle_tree.js path $SM_VALUES --for $SM_MEMBER)
{
  echo "value = \"$SM_MEMBER\""
  echo "salt = \"$SM_SALT\""
  echo "commitment = \"$C\""
  echo "$MERKLE_LINES"
  node "$SCRIPTS"/sign.js "$C"
} > "$ROOT/set_membership/Prover.toml"

echo "age_verification..."
AV_DOB="20040229"
AV_SALT="12345"
AV_C=$(commit "$AV_DOB" "$AV_SALT")
{
  echo "dob_yyyymmdd = \"$AV_DOB\""
  echo "salt = \"$AV_SALT\""
  echo "commitment = \"$AV_C\""
  echo "current_utc_timestamp = \"1740787200\""
  echo "tz_offset_biased_minutes = \"720\""
  echo "threshold_years = \"21\""
  node "$SCRIPTS"/sign.js "$AV_C"
} > "$ROOT/age_verification/Prover.toml"

echo "composite_policy..."
# Multi-credential boolean evaluation tree (#1029):
#   KYC (slot 0 present) AND (Accredited (slot 1 >= 1_000_000) OR Institutional (slot 2 == 1))
# Holder presents KYC (value=42, salt=7) and Accredited (value=1500000, salt=99);
# Institutional (slot 2) and slot 3 are absent, proving atomic ZK disjunction.
CP_KYC_C=$(commit 42 7)
CP_ACCR_C=$(commit 1500000 99)
CP_KYC_C="$CP_KYC_C" CP_ACCR_C="$CP_ACCR_C" SCRIPTS="$SCRIPTS" node -e '
  const { sign, pubkey } = require(process.env.SCRIPTS + "/sign.js");
  const arr = (u) => "[" + Array.from(u).join(", ") + "]";
  const zeros64 = "[" + new Array(64).fill(0).join(", ") + "]";
  const s0 = sign(BigInt(process.env.CP_KYC_C));
  const s1 = sign(BigInt(process.env.CP_ACCR_C));
  const pk = pubkey();
  const pkx = arr(pk.x);
  const pky = arr(pk.y);
  console.log([
    "# Composite boolean tree policy:",
    "#   KYC (slot 0 present) AND (Accredited (slot 1 >= 1_000_000) OR Institutional (slot 2 == 1))",
    "values = [\"42\", \"1500000\", \"0\", \"0\"]",
    "salts = [\"7\", \"99\", \"0\", \"0\"]",
    "present = [true, true, false, false]",
    `commitments = ["${process.env.CP_KYC_C}", "${process.env.CP_ACCR_C}", "0", "0"]`,
    `issuer_xs = [${pkx}, ${pkx}, ${pkx}, ${pkx}]`,
    `issuer_ys = [${pky}, ${pky}, ${pky}, ${pky}]`,
    `sigs = [${arr(s0.sig)}, ${arr(s1.sig)}, ${zeros64}, ${zeros64}]`,
    "node_types = [1, 1, 1, 3, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]",
    "node_lefts = [0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]",
    "node_rights = [0, 0, 0, 2, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]",
    "node_cred_indices = [0, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]",
    "node_ops = [0, 3, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]",
    "node_thresholds = [\"0\", \"1000000\", \"1\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\"]",
    "node_threshold_maxs = [\"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\", \"0\"]",
    "node_count = \"5\"",
  ].join("\n"));
' > "$ROOT/composite_policy/Prover.toml"

echo "done. demo issuer public key:"
node "$SCRIPTS"/sign.js --pubkey
