# StellarCred Circuit Library

Shared Noir helpers for the StellarCred credential circuits. The crate is named
`credential_lib` and its source is in [`src/lib.nr`](src/lib.nr). Each circuit
imports this library so that every credential type uses the same commitment and
signature rules.

## Helpers

| Function | Kind | Purpose |
|----------|------|---------|
| `assert_committed_and_signed` | Public | Checks that `Poseidon2([value, salt], 2)` equals `commitment` and that the issuer's secp256k1 signature over the commitment is valid. This is the trust base for every credential proof. |
| `eval_policy` | Public | Evaluates a bounded boolean policy over several committed attributes. Clauses are joined by AND and terms inside a clause are joined by OR. Returns `1` when the policy passes and `0` otherwise. |
| `derive_nullifier` | Public | Returns `Poseidon2([secret, app_context], 2)`. Gives one stable nullifier per application context without linking a holder across contexts. |
| `eval_threshold` | Private | Compares one attribute value against a threshold for the operator in a policy term. Returns `1` for true and `0` for false. `eval_policy` calls this helper. |

## Policy Types and Constants

`eval_policy` uses the types and constants below. They set the fixed circuit
shape and the operator encoding for policy terms.

| Item | Kind | Value or fields | Purpose |
|------|------|-----------------|---------|
| `MAX_TERMS` | Global (`u32`) | `8` | Maximum number of policy terms. |
| `MAX_CLAUSES` | Global (`u32`) | `4` | Maximum number of clauses joined by AND. |
| `OP_LT` | Global (`u8`) | `0` | Threshold operator: value is less than the threshold. |
| `OP_LE` | Global (`u8`) | `1` | Threshold operator: value is less than or equal to the threshold. |
| `OP_GT` | Global (`u8`) | `2` | Threshold operator: value is greater than the threshold. |
| `OP_GE` | Global (`u8`) | `3` | Threshold operator: value is greater than or equal to the threshold. |
| `OP_EQ` | Global (`u8`) | `4` | Threshold operator: value equals the threshold. |
| `Term` | Struct | `active`, `is_membership`, `attr_index`, `op`, `threshold`, `set_root` | One policy term. `active` turns the term on or off, and `is_membership` selects membership instead of a threshold check. |

## Tests

The crate has unit tests for `derive_nullifier` in
[`src/lib.nr`](src/lib.nr). They check three properties:

- The same secret and context always give the same nullifier.
- Different contexts give different nullifiers for one secret.
- Different secrets give different nullifiers in one context.

Run them from the `circuits` directory:

```bash
nargo test --package credential_lib
```

## Security Notes

- `assert_committed_and_signed` is the base of all credential proofs. A change
  here changes the security of every circuit and invalidates deployed
  verification keys.
- The issuer signs the commitment directly without hashing it first. The
  signature is checked over the big-endian bytes of `commitment`.
- A valid signature only proves that someone signed the commitment. The on-chain
  registry lookup is still required to prove that the signer is a trusted
  issuer.
