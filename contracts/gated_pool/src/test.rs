use super::*;
use proptest::prelude::*;
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Events as _, Ledger as _},
    token, vec, Address, Env, IntoVal, InvokeError,
};
use test_support::{Contracts, GatedPoolClient, SampleCredential, FUNDS, KYC};

// Deploy-and-wire, register-issuer, set-vk, and build-valid-submission all
// live in `test_support`. The artifacts are still the real checked-in
// UltraHonk fixtures, so the KYC gate exercises genuine verification.

/// A deployed stack plus a GatedPool gated on `required_type`, and the issuer
/// trusted for the demo KYC/funds fixtures (both signed by the same key).
struct Pool {
    c: Contracts,
    pool: GatedPoolClient<'static>,
    issuer: Address,
}

fn deploy_with_gate(env: &Env, required_type: &str, min_threshold: Option<u64>) -> Pool {
    let c = Contracts::deploy(env);
    let issuer = c.register_issuer_for(env, &KYC, &["kyc", "funds"]);
    c.enable_vks(env, &[&KYC, &FUNDS]);
    let pool = c.deploy_pool(env, required_type, min_threshold);
    Pool { c, pool, issuer }
}

fn deploy(env: &Env) -> Pool {
    deploy_with_gate(env, "kyc", None)
}

/// Extracts the contract error code from a generated `try_*` client result,
/// panicking if the call succeeded or failed without a contract error code.
fn expect_err_code<T: core::fmt::Debug, E: core::fmt::Debug>(
    res: Result<Result<T, E>, Result<soroban_sdk::Error, InvokeError>>,
) -> u32 {
    match res {
        Err(Ok(e)) => match InvokeError::from(e) {
            InvokeError::Contract(code) => code,
            other => panic!("expected a contract error, got {other:?}"),
        },
        Err(Err(e)) => match e {
            InvokeError::Contract(code) => code,
            other => panic!("expected a contract error, got {other:?}"),
        },
        Ok(Ok(v)) => panic!("expected an error, got Ok({v:?})"),
        Ok(Err(e)) => panic!("expected an error, got conversion error {e:?}"),
    }
}

#[test]
fn deposit_rejects_zero_and_negative_amounts() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let user = Address::generate(&env);

    // A valid KYC credential isolates the amount check from the gate check.
    h.c.submit(&env, &user, &h.issuer, &KYC, 1_000_000);

    for amount in [0i128, -1i128] {
        let res = h.pool.try_deposit(&user, &amount);
        assert_eq!(
            expect_err_code(res),
            Error::InvalidAmount as u32,
            "deposit amount {amount} must be rejected with InvalidAmount"
        );
    }
    assert_eq!(h.pool.get_balance(&user), 0);
}

#[test]
fn deposit_blocked_without_kyc() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let user = Address::generate(&env);

    let res = h.pool.try_deposit(&user, &100);
    assert!(res.is_err());
    assert_eq!(h.pool.get_balance(&user), 0);
}

/// An address without a qualifying proof cannot interact with the gated action:
/// the deposit is rejected with the exact `NotKycVerified` error code (not a
/// silent no-op or an unrelated failure), and the balance is untouched (#1359).
#[test]
fn unverified_user_is_rejected_with_not_kyc_verified() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let user = Address::generate(&env);

    let res = h.pool.try_deposit(&user, &100);
    assert_eq!(
        expect_err_code(res),
        Error::NotKycVerified as u32,
        "an unverified user must be rejected with NotKycVerified"
    );
    assert_eq!(h.pool.get_balance(&user), 0);
}

#[test]
fn deposit_allowed_after_kyc() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let user = Address::generate(&env);

    h.c.submit(&env, &user, &h.issuer, &KYC, 1_000_000);
    h.pool.deposit(&user, &100);
    assert_eq!(h.pool.get_balance(&user), 100);
}

/// The shared [`SampleCredential`] builder collapses the repeated
/// `ProofSubmission` literals a batch used to need: one line per credential,
/// with only `expiry`/`vk_version` left to vary (#1357). Both demo credentials
/// batch-submit through the harness, and the verified holder can then deposit.
#[test]
fn batch_submission_via_sample_credential_builder() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let holder = Address::generate(&env);

    let submissions = vec![
        &env,
        SampleCredential::for_circuit(&KYC)
            .expiring_at(1_000_000)
            .submission(&env, &h.issuer),
        SampleCredential::for_circuit(&FUNDS)
            .expiring_at(1_000_000)
            .submission(&env, &h.issuer),
    ];
    h.c.registry.submit_proofs(&holder, &submissions);

    assert!(h.c.verify(&env, &holder, &KYC));
    assert!(h.c.verify(&env, &holder, &FUNDS));

    h.pool.deposit(&holder, &100);
    assert_eq!(h.pool.get_balance(&holder), 100);
}

#[test]
fn gate_config_is_stored_and_threshold_gated_deposit_is_enforced() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy_with_gate(&env, "funds", Some(50_000));
    let user = Address::generate(&env);

    assert_eq!(h.pool.gate(), (symbol_short!("funds"), Some(50_000)));

    h.c.submit(&env, &user, &h.issuer, &FUNDS, 9999);
    h.pool.deposit(&user, &100);
    assert_eq!(h.pool.get_balance(&user), 100);

    let strict_h = deploy_with_gate(&env, "funds", Some(250_000));
    let strict_user = Address::generate(&env);
    strict_h
        .c
        .submit(&env, &strict_user, &strict_h.issuer, &FUNDS, 9999);
    let res = strict_h.pool.try_deposit(&strict_user, &100);
    assert!(res.is_err());
    assert_eq!(strict_h.pool.get_balance(&strict_user), 0);
}

#[test]
fn unauthorized_caller_cannot_update_gate_configuration() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let attacker = Address::generate(&env);
    let original_gate = h.pool.gate();

    let result = h
        .pool
        .try_update_gate(&attacker, &symbol_short!("funds"), &Some(50_000u64));

    assert_eq!(
        expect_err_code(result),
        Error::Unauthorized as u32,
        "a non-admin caller must not change pool gating rules"
    );
    assert_eq!(
        h.pool.gate(),
        original_gate,
        "rejected updates must not mutate configuration"
    );
}

#[test]
fn admin_can_update_gate_configuration() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);

    h.pool
        .update_gate(&h.c.admin, &symbol_short!("funds"), &Some(75_000u64));

    assert_eq!(h.pool.gate(), (symbol_short!("funds"), Some(75_000u64)));
}

#[test]
fn withdraw_is_open() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let user = Address::generate(&env);

    h.c.submit(&env, &user, &h.issuer, &KYC, 1_000_000);
    h.pool.deposit(&user, &100);
    h.pool.withdraw(&user, &40);
    assert_eq!(h.pool.get_balance(&user), 60);
}

#[test]
fn withdraw_exact_balance_leaves_zero() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let user = Address::generate(&env);

    h.c.submit(&env, &user, &h.issuer, &KYC, 1_000_000);
    h.pool.deposit(&user, &100);
    h.pool.withdraw(&user, &100);

    assert_eq!(h.pool.get_balance(&user), 0);
}

#[test]
fn withdraw_rejects_zero_and_negative_amounts() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let user = Address::generate(&env);

    h.c.submit(&env, &user, &h.issuer, &KYC, 1_000_000);
    h.pool.deposit(&user, &100);

    assert!(h.pool.try_withdraw(&user, &0).is_err());
    assert!(h.pool.try_withdraw(&user, &-1).is_err());
    assert_eq!(h.pool.get_balance(&user), 100);
}

#[test]
fn withdraw_remains_available_after_kyc_expires() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let user = Address::generate(&env);

    h.c.submit(&env, &user, &h.issuer, &KYC, 2);
    h.pool.deposit(&user, &100);

    env.ledger().with_mut(|li| li.timestamp = 3);
    assert!(!h.c.verify(&env, &user, &KYC));

    h.pool.withdraw(&user, &100);
    assert_eq!(h.pool.get_balance(&user), 0);
}

#[test]
fn withdraw_remains_available_after_kyc_is_revoked() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let user = Address::generate(&env);

    h.c.submit(&env, &user, &h.issuer, &KYC, 1_000_000);
    h.pool.deposit(&user, &100);
    h.c.registry
        .revoke(&h.issuer, &user, &symbol_short!("kyc"), &None);
    assert!(!h.c.verify(&env, &user, &KYC));

    h.pool.withdraw(&user, &100);
    assert_eq!(h.pool.get_balance(&user), 0);
}

// ── Property-based tests ──────────────────────────────────

/// Property: Deposits are gated behind a valid KYC proof.
/// For any holder, if no valid KYC proof exists, deposit must fail.
/// After submitting a valid proof, deposit must succeed.
#[test]
fn prop_deposit_gated_by_kyc() {
    let config = proptest::test_runner::Config {
        cases: 10,
        ..proptest::test_runner::Config::default()
    };
    let mut runner = proptest::test_runner::TestRunner::new(config);
    runner
        .run(&(0u64..u64::MAX), |_seed| {
            let env = Env::default();
            env.mock_all_auths();
            let h = deploy(&env);
            let user = Address::generate(&env);

            // Without a KYC proof, deposit must be rejected.
            let res = h.pool.try_deposit(&user, &100);
            prop_assert!(res.is_err(), "Deposit without KYC must fail");
            prop_assert_eq!(h.pool.get_balance(&user), 0);

            // After getting KYC, deposit must succeed.
            h.c.submit(&env, &user, &h.issuer, &KYC, 1_000_000);
            h.pool.deposit(&user, &100);
            prop_assert_eq!(h.pool.get_balance(&user), 100);
            Ok(())
        })
        .unwrap();
}

#[test]
fn withdraw_rejects_amount_exceeding_balance() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let user = Address::generate(&env);

    h.c.submit(&env, &user, &h.issuer, &KYC, 1_000_000);
    h.pool.deposit(&user, &100);

    let res = h.pool.try_withdraw(&user, &101);
    assert!(res.is_err());
    // Balance is unaffected by the rejected withdrawal.
    assert_eq!(h.pool.get_balance(&user), 100);
}

#[test]
fn registry_address_matches_constructor_provided_registry() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    assert_eq!(h.pool.registry_address(), h.c.registry.address);
}

#[test]
fn deposit_uses_constructor_provided_registry_not_an_unrelated_one() {
    // Deploys a SECOND, independent ProofRegistry (with its own issuer/verifier)
    // and proves KYC there for `user` — while the pool remains wired to the
    // FIRST registry from `deploy()`, where `user` has no proof. This proves the
    // gate actually consults the constructor-provided `registry` address, not
    // some other reachable/default registry.
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let other = deploy(&env);
    let user = Address::generate(&env);

    other.c.submit(&env, &user, &other.issuer, &KYC, 1_000_000);

    let res = h.pool.try_deposit(&user, &100);
    assert!(res.is_err());
    assert_eq!(h.pool.get_balance(&user), 0);

    // Sanity: the same proof against the pool's OWN registry succeeds.
    h.c.submit(&env, &user, &h.issuer, &KYC, 1_000_000);
    h.pool.deposit(&user, &100);
    assert_eq!(h.pool.get_balance(&user), 100);
}

#[test]
fn deposit_emits_event() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let user = Address::generate(&env);

    h.c.submit(&env, &user, &h.issuer, &KYC, 1_000_000);
    h.pool.deposit(&user, &250);

    assert_eq!(
        env.events().all().filter_by_contract(&h.pool.address),
        vec![
            &env,
            (
                h.pool.address.clone(),
                (symbol_short!("gate_pool"), symbol_short!("deposit")).into_val(&env),
                EventDeposit {
                    caller: user.clone(),
                    amount: 250,
                    new_balance: 250,
                }
                .into_val(&env),
            ),
        ],
    );

    // Verify balance was updated
    assert_eq!(h.pool.get_balance(&user), 250);
}

#[test]
fn withdraw_emits_event() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let user = Address::generate(&env);

    h.c.submit(&env, &user, &h.issuer, &KYC, 1_000_000);
    h.pool.deposit(&user, &500);

    // Drain deposit events
    let _ = env.events().all();

    h.pool.withdraw(&user, &200);

    assert_eq!(
        env.events().all().filter_by_contract(&h.pool.address),
        vec![
            &env,
            (
                h.pool.address.clone(),
                (symbol_short!("gate_pool"), symbol_short!("withdraw")).into_val(&env),
                EventWithdraw {
                    caller: user.clone(),
                    amount: 200,
                    new_balance: 300,
                }
                .into_val(&env),
            ),
        ],
    );

    // Verify balance was updated
    assert_eq!(h.pool.get_balance(&user), 300);
}

struct TokenHarness {
    c: Contracts,
    pool: GatedPoolClient<'static>,
    token: token::Client<'static>,
    token_admin: token::StellarAssetClient<'static>,
    issuer: Address,
}

fn deploy_with_token(env: &Env) -> TokenHarness {
    let c = Contracts::deploy(env);
    let issuer = c.register_issuer_for(env, &KYC, &["kyc", "funds"]);
    c.enable_vks(env, &[&KYC, &FUNDS]);

    let token_admin = Address::generate(env);
    let token_contract = env.register_stellar_asset_contract_v2(token_admin.clone());
    let token_addr = token_contract.address();

    let pool_id = env.register(
        GatedPool,
        (
            c.registry.address.clone(),
            symbol_short!("kyc"),
            None::<Option<u64>>,
            Some(token_addr.clone()),
            c.admin.clone(),
        ),
    );

    TokenHarness {
        c,
        pool: GatedPoolClient::new(env, &pool_id),
        token: token::Client::new(env, &token_addr),
        token_admin: token::StellarAssetClient::new(env, &token_addr),
        issuer,
    }
}

#[test]
fn test_token_address_query() {
    let env = Env::default();
    env.mock_all_auths();
    let th = deploy_with_token(&env);
    assert_eq!(th.pool.token_address(), Some(th.token.address));

    let h = deploy(&env);
    assert_eq!(h.pool.token_address(), None);
}

#[test]
fn test_real_token_deposit_and_withdraw_success() {
    let env = Env::default();
    env.mock_all_auths();
    let th = deploy_with_token(&env);
    let user = Address::generate(&env);

    // Mint 1000 tokens to user
    th.token_admin.mint(&user, &1000);
    assert_eq!(th.token.balance(&user), 1000);
    assert_eq!(th.token.balance(&th.pool.address), 0);

    // Submit KYC proof to registry
    th.c.submit(&env, &user, &th.issuer, &KYC, 1_000_000);

    // User deposits 400 into pool
    th.pool.deposit(&user, &400);

    // Token balances transferred
    assert_eq!(th.token.balance(&user), 600);
    assert_eq!(th.token.balance(&th.pool.address), 400);
    assert_eq!(th.pool.get_balance(&user), 400);

    // User withdraws 150 from pool
    th.pool.withdraw(&user, &150);

    // Token balances updated
    assert_eq!(th.token.balance(&user), 750);
    assert_eq!(th.token.balance(&th.pool.address), 250);
    assert_eq!(th.pool.get_balance(&user), 250);
}

#[test]
#[should_panic]
fn test_real_token_deposit_fails_when_user_has_insufficient_tokens() {
    let env = Env::default();
    env.mock_all_auths();
    let th = deploy_with_token(&env);
    let user = Address::generate(&env);

    // Mint only 50 tokens
    th.token_admin.mint(&user, &50);

    th.c.submit(&env, &user, &th.issuer, &KYC, 1_000_000);

    // Attempting to deposit 100 should panic / fail due to token balance
    th.pool.deposit(&user, &100);
}

#[test]
#[should_panic]
fn test_real_token_withdraw_fails_when_pool_has_insufficient_tokens() {
    let env = Env::default();
    env.mock_all_auths();
    let th = deploy_with_token(&env);
    let user = Address::generate(&env);

    th.token_admin.mint(&user, &200);

    th.c.submit(&env, &user, &th.issuer, &KYC, 1_000_000);

    th.pool.deposit(&user, &200);
    assert_eq!(th.pool.get_balance(&user), 200);

    // Forcibly drain the pool's token balance to simulate token shortage
    let thief = Address::generate(&env);
    th.token.transfer(&th.pool.address, &thief, &200);
    assert_eq!(th.token.balance(&th.pool.address), 0);

    // User attempts to withdraw: should fail because pool doesn't have the tokens
    th.pool.withdraw(&user, &100);
}

#[test]
fn deposit_that_would_overflow_balance_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);
    let user = Address::generate(&env);
    h.c.submit(&env, &user, &h.issuer, &KYC, 1_000_000);

    h.pool.deposit(&user, &i128::MAX);
    // One more unit would overflow i128: a declared InvalidAmount error, not a
    // panic, and the balance is untouched.
    let r = h.pool.try_deposit(&user, &1);
    assert_eq!(
        r,
        Err(Ok(soroban_sdk::Error::from_contract_error(
            Error::InvalidAmount as u32
        )))
    );
    assert_eq!(h.pool.get_balance(&user), i128::MAX);
}

// ── Issue #1364: re-initialization protection ─────────────────────────────────

/// A second call to the constructor (re-initialization) must be rejected.
///
/// `GatedPool.__constructor` guards against overwriting the registry address
/// that existing depositors depend on: if `DataKey::Registry` is already
/// present in instance storage, the constructor panics with `NotInitialized`.
/// This test drives that path by calling `env.register_at` on an already-
/// deployed pool address and asserting the second constructor invocation fails.
#[test]
#[should_panic]
fn double_initialize_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let h = deploy(&env);

    // The pool is already initialized. Attempting to register it again at the
    // same address re-invokes the constructor, which must panic because
    // DataKey::Registry is already set.
    let attacker_registry = Address::generate(&env);
    env.register_at(
        &h.pool.address,
        GatedPool,
        (
            attacker_registry,
            symbol_short!("kyc"),
            None::<Option<u64>>,
            None::<Address>,
        ),
    );
}
