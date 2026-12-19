use super::*;
use proptest::prelude::*;
use soroban_sdk::testutils::Ledger as _;

// ── Issuer key sets: rotation and revocation ────────────────────────────────
//
// `T0` is an arbitrary non-zero ledger timestamp so windows are not measured
// from the genesis timestamp; `WINDOW` is the grace period a rotation grants the
// key it retires.
const T0: u64 = 1_700_000_000;
const WINDOW: u64 = 90 * 24 * 60 * 60;
/// Last ledger on which a key retired at `T0` with a `WINDOW`-long validity
/// window still verifies.
const T0_WINDOW_END: u64 = T0 + WINDOW;

fn key(seed: u8) -> [u8; 64] {
    [seed; 64]
}

fn register_k0(env: &Env, client: &IssuerRegistryClient<'_>, issuer: &Address) -> BytesN<64> {
    let k0 = BytesN::from_array(env, &key(1));
    client.register_issuer(issuer, &k0, &vec![env, symbol_short!("kyc")]);
    k0
}

/// Rotation keeps a retired key valid for its whole window, which is what stops
/// a key change from invalidating the credentials already issued under it.
#[test]
fn rotate_issuer_key_keeps_retired_key_valid_within_window() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    let k1 = BytesN::from_array(&env, &key(2));

    client.rotate_issuer_key(&issuer, &k1, &(T0 + WINDOW));

    // New issuance uses the new key.
    assert_eq!(client.get_issuer_pubkey(&issuer), k1);
    assert!(client.is_valid_issuer_key(&issuer, &k1));

    // The retired key still verifies: outstanding credentials survive.
    assert!(client.is_valid_issuer_key(&issuer, &k0));
    // Including on the final ledger of its window.
    env.ledger().set_timestamp(T0 + WINDOW);
    assert!(client.is_valid_issuer_key(&issuer, &k0));

    // The window is recorded with the retirement timestamp.
    let keys = client.get_issuer_keys(&issuer);
    assert_eq!(keys.len(), 2);
    let retired = keys.get(1).unwrap();
    assert_eq!(retired.pubkey, k0);
    assert_eq!(retired.retired_at, T0);
    assert_eq!(retired.valid_until, T0_WINDOW_END);
    assert!(!retired.revoked);
}

/// One ledger past the window the retired key stops validating; the current
/// key is unaffected.
#[test]
fn rotated_out_key_stops_validating_after_window() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    let k1 = BytesN::from_array(&env, &key(2));
    client.rotate_issuer_key(&issuer, &k1, &(T0 + WINDOW));

    env.ledger().set_timestamp(T0 + WINDOW + 1);
    assert!(!client.is_valid_issuer_key(&issuer, &k0));
    assert!(client.is_valid_issuer_key(&issuer, &k1));
    // Trust for the credential type is untouched by rotation.
    assert!(client.is_valid_issuer(&issuer, &symbol_short!("kyc")));
}

#[test]
fn rotate_issuer_key_emits_expected_event() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    let k1 = BytesN::from_array(&env, &key(2));

    // Drain the register event.
    let _ = env.events().all();
    client.rotate_issuer_key(&issuer, &k1, &(T0 + WINDOW));

    assert_eq!(
        env.events().all().filter_by_contract(&client.address),
        vec![
            &env,
            (
                client.address.clone(),
                (symbol_short!("iss_reg"), symbol_short!("key_rot")).into_val(&env),
                EventIssuerKeyRotated {
                    issuer,
                    old_pubkey: k0,
                    new_pubkey: k1,
                    old_key_valid_until: T0 + WINDOW,
                }
                .into_val(&env),
            ),
        ],
    );
}

#[test]
#[should_panic(expected = "Contract, #11")]
fn rotate_issuer_key_rejects_the_current_key() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);

    client.rotate_issuer_key(&issuer, &k0, &(T0 + WINDOW));
}

#[test]
#[should_panic(expected = "Contract, #8")]
fn rotate_issuer_key_rejects_reuse_of_a_retired_key() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    client.rotate_issuer_key(&issuer, &BytesN::from_array(&env, &key(2)), &(T0 + WINDOW));

    // Re-installing k0 would revive the credentials signed with it.
    client.rotate_issuer_key(&issuer, &k0, &(T0 + 2 * WINDOW));
}

#[test]
#[should_panic(expected = "Contract, #10")]
fn rotate_issuer_key_rejects_a_window_that_already_closed() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    register_k0(&env, &client, &issuer);

    client.rotate_issuer_key(&issuer, &BytesN::from_array(&env, &key(2)), &T0);
}

#[test]
#[should_panic(expected = "Contract, #10")]
fn rotate_issuer_key_rejects_a_window_beyond_the_cap() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    register_k0(&env, &client, &issuer);

    client.rotate_issuer_key(
        &issuer,
        &BytesN::from_array(&env, &key(2)),
        &(T0 + MAX_KEY_RETENTION_SECS + 1),
    );
}

#[test]
#[should_panic(expected = "Contract, #9")]
fn rotate_issuer_key_fails_once_the_history_is_full() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    register_k0(&env, &client, &issuer);

    // Every rotation retires a key that stays inside its window, so the history
    // fills up to the cap and the next rotation has nowhere to go.
    for i in 0..MAX_RETIRED_KEYS {
        let next = BytesN::from_array(&env, &key(2 + i as u8));
        client.rotate_issuer_key(&issuer, &next, &(T0 + WINDOW));
    }
    let full = BytesN::from_array(&env, &key(2 + MAX_RETIRED_KEYS as u8));
    client.rotate_issuer_key(&issuer, &full, &(T0 + WINDOW));
}

/// Retired keys are pruned once their window closes, so an issuer with a long
/// lifetime can keep rotating.
#[test]
fn expired_keys_are_pruned_and_do_not_block_future_rotations() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    let k1 = BytesN::from_array(&env, &key(2));
    let k2 = BytesN::from_array(&env, &key(3));

    // k0 is retired with a window that closes before the next rotation.
    client.rotate_issuer_key(&issuer, &k1, &(T0 + 100));
    env.ledger().set_timestamp(T0 + 200);
    client.rotate_issuer_key(&issuer, &k2, &(T0 + 300));

    let keys = client.get_issuer_keys(&issuer);
    assert_eq!(keys.len(), 2);
    assert_eq!(keys.get(0).unwrap().pubkey, k2);
    assert_eq!(keys.get(1).unwrap().pubkey, k1);
    assert!(!client.is_valid_issuer_key(&issuer, &k0));
}

/// Emergency revocation of a retired key is immediate: the difference from
/// rotation is that the window is ignored.
#[test]
fn revoke_issuer_key_kills_a_retired_key_inside_its_window() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    let k1 = BytesN::from_array(&env, &key(2));
    client.rotate_issuer_key(&issuer, &k1, &(T0 + WINDOW));

    // Drain the rotation event.
    let _ = env.events().all();
    client.revoke_issuer_key(&issuer, &k0);

    assert!(!client.is_valid_issuer_key(&issuer, &k0));
    // The replacement key and the issuer's trust are untouched.
    assert!(client.is_valid_issuer_key(&issuer, &k1));
    assert!(client.is_valid_issuer(&issuer, &symbol_short!("kyc")));
}

/// Emergency revocation of the CURRENT key is immediate too: the issuer's
/// trust dies until a rotation to a fresh key restores it, and the revocation
/// emits `key_revk` with `was_current: true`.
#[test]
fn revoke_issuer_key_kills_current_key_and_emits_event() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    let k1 = BytesN::from_array(&env, &key(2));
    let k2 = BytesN::from_array(&env, &key(3));
    client.rotate_issuer_key(&issuer, &k1, &(T0 + WINDOW));

    // Drain the rotation event.
    let _ = env.events().all();
    client.revoke_issuer_key(&issuer, &k1);
    // Captured before the read-only checks below: a subsequent query starts a
    // fresh invocation and discards the recorded events.
    let events = env.events().all().filter_by_contract(&client.address);

    assert!(!client.is_valid_issuer_key(&issuer, &k1));
    assert!(!client.is_valid_issuer(&issuer, &symbol_short!("kyc")));
    // k0 was retired, not revoked: its credentials are unaffected.
    assert!(client.is_valid_issuer_key(&issuer, &k0));

    assert_eq!(
        events,
        vec![
            &env,
            (
                client.address.clone(),
                (symbol_short!("iss_reg"), symbol_short!("key_revk")).into_val(&env),
                EventIssuerKeyRevoked {
                    issuer: issuer.clone(),
                    pubkey: k1.clone(),
                    was_current: true,
                    revoked_at: T0,
                }
                .into_val(&env),
            ),
        ],
    );

    // Rotating to a fresh key restores issuance; the revoked key stays dead.
    client.rotate_issuer_key(&issuer, &k2, &(T0 + WINDOW));
    assert!(client.is_valid_issuer_key(&issuer, &k2));
    assert!(client.is_valid_issuer(&issuer, &symbol_short!("kyc")));
    assert!(!client.is_valid_issuer_key(&issuer, &k1));

    let keys = client.get_issuer_keys(&issuer);
    assert_eq!(keys.len(), 3);
    assert_eq!(keys.get(0).unwrap().pubkey, k2);
    assert!(!keys.get(0).unwrap().revoked);
    assert!(!keys.get(1).unwrap().revoked); // k0
    assert!(keys.get(2).unwrap().revoked); // k1, revoked at retirement
}

#[test]
#[should_panic(expected = "Contract, #6")]
fn revoke_issuer_key_rejects_an_unknown_key() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    register_k0(&env, &client, &issuer);

    client.revoke_issuer_key(&issuer, &BytesN::from_array(&env, &key(9)));
}

#[test]
#[should_panic(expected = "Contract, #7")]
fn revoke_issuer_key_rejects_a_second_revocation() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    client.revoke_issuer_key(&issuer, &k0);
    client.revoke_issuer_key(&issuer, &k0);
}

#[test]
#[should_panic(expected = "Contract, #6")]
fn revoke_issuer_key_rejects_a_key_whose_window_closed() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    client.rotate_issuer_key(&issuer, &BytesN::from_array(&env, &key(2)), &(T0 + WINDOW));

    env.ledger().set_timestamp(T0 + WINDOW + 1);
    // The key already validates nothing, so there is nothing to revoke.
    client.revoke_issuer_key(&issuer, &k0);
}

/// Revoking the issuer kills every key it ever held.
#[test]
fn full_issuer_revocation_invalidates_the_whole_key_set() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    let k1 = BytesN::from_array(&env, &key(2));
    client.rotate_issuer_key(&issuer, &k1, &(T0 + WINDOW));

    client.revoke_issuer(&issuer);

    assert!(!client.is_valid_issuer(&issuer, &symbol_short!("kyc")));
    assert!(!client.is_valid_issuer_key(&issuer, &k0));
    assert!(!client.is_valid_issuer_key(&issuer, &k1));
    // The key set itself is still readable for audit purposes.
    assert_eq!(client.get_issuer_keys(&issuer).len(), 2);
}

#[test]
fn get_issuer_keys_reports_the_current_key_first() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    // An issuer that never rotated has exactly one key: the current one.
    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    let keys = client.get_issuer_keys(&issuer);
    assert_eq!(keys.len(), 1);
    assert_eq!(keys.get(0).unwrap().pubkey, k0);
    assert_eq!(keys.get(0).unwrap().retired_at, 0);
    assert_eq!(keys.get(0).unwrap().valid_until, 0);
    assert!(!keys.get(0).unwrap().revoked);
    assert!(client.is_valid_issuer_key(&issuer, &k0));

    // Unknown issuers have no key set.
    assert!(client.get_issuer_keys(&Address::generate(&env)).is_empty());
}

#[test]
fn refresh_issuer_keys_ttl_keeps_the_key_history_readable() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    let k1 = BytesN::from_array(&env, &key(2));
    client.rotate_issuer_key(&issuer, &k1, &(T0 + WINDOW));

    // Drain the rotation event: a refresh must not emit one.
    let _ = env.events().all();
    client.refresh_issuer_keys_ttl(&issuer);
    assert!(env
        .events()
        .all()
        .filter_by_contract(&client.address)
        .events()
        .is_empty());

    assert_eq!(client.get_issuer_keys(&issuer).len(), 2);
    assert!(client.is_valid_issuer_key(&issuer, &k0));
    assert!(client.is_valid_issuer_key(&issuer, &k1));
}

#[test]
#[should_panic(expected = "Contract, #2")]
fn refresh_issuer_keys_ttl_rejects_an_unknown_issuer() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, client) = deploy_issuer_registry(&env);

    client.refresh_issuer_keys_ttl(&Address::generate(&env));
}

#[test]
fn refresh_issuer_keys_ttl_requires_admin_role() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    register_k0(&env, &client, &issuer);

    let res = client.mock_auths(&[]).try_refresh_issuer_keys_ttl(&issuer);
    assert!(res.is_err());
}

#[test]
#[should_panic(expected = "Contract, #12")]
fn register_issuer_rejects_a_pubkey_change() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);

    // This used to silently invalidate every credential signed with k0.
    client.register_issuer(
        &issuer,
        &BytesN::from_array(&env, &key(2)),
        &vec![&env, symbol_short!("kyc")],
    );
    assert_eq!(client.get_issuer_pubkey(&issuer), k0);
}

/// Re-registration is still the way to update credential types; only the pubkey
/// is pinned.
#[test]
fn register_issuer_still_updates_credential_types_with_the_same_key() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    assert!(!client.is_valid_issuer(&issuer, &symbol_short!("age")));

    client.register_issuer(
        &issuer,
        &k0,
        &vec![&env, symbol_short!("kyc"), symbol_short!("age")],
    );

    assert!(client.is_valid_issuer(&issuer, &symbol_short!("age")));
    assert_eq!(client.get_issuer_pubkey(&issuer), k0);
}

#[test]
fn rotate_issuer_key_requires_admin_role() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);
    let contract_id = client.address.clone();

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    let k1 = BytesN::from_array(&env, &key(2));
    let args = (issuer.clone(), k1.clone(), T0_WINDOW_END);

    let delegate = Address::generate(&env);
    let stranger = Address::generate(&env);
    client.grant_role(&symbol_short!("admin"), &delegate);

    // The admin-role holder can rotate.
    client
        .mock_auths(&[MockAuth {
            address: &delegate,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "rotate_issuer_key",
                args: args.clone().into_val(&env),
                sub_invokes: &[],
            },
        }])
        .rotate_issuer_key(&issuer, &k1, &(T0 + WINDOW));
    assert_eq!(client.get_issuer_pubkey(&issuer), k1);

    // A non-holder cannot.
    let res = client
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "rotate_issuer_key",
                args: args.into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_rotate_issuer_key(&issuer, &k1, &(T0 + WINDOW));
    assert!(res.is_err());
    assert_eq!(client.get_issuer_pubkey(&issuer), k1);
    // k0 was still retired, so its window is open.
    assert!(client.is_valid_issuer_key(&issuer, &k0));
}

#[test]
fn revoke_issuer_key_requires_admin_role() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (_admin, client) = deploy_issuer_registry(&env);

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);

    // No admin authorisation at all: the revocation must not go through.
    let res = client.mock_auths(&[]).try_revoke_issuer_key(&issuer, &k0);
    assert!(res.is_err());
    assert!(client.is_valid_issuer_key(&issuer, &k0));

    // The admin role holder can.
    client.revoke_issuer_key(&issuer, &k0);
    assert!(!client.is_valid_issuer_key(&issuer, &k0));
}

/// Property: a retired key is valid throughout its window and invalid on the
/// very next ledger, for any window length the contract accepts.
#[test]
fn prop_retired_key_is_valid_only_within_its_window() {
    let config = proptest::test_runner::Config {
        cases: 10,
        ..proptest::test_runner::Config::default()
    };
    let mut runner = proptest::test_runner::TestRunner::new(config);
    runner
        .run(&(1u64..MAX_KEY_RETENTION_SECS,), |(window,)| {
            let env = Env::default();
            env.mock_all_auths();
            env.ledger().set_timestamp(T0);
            let (_admin, client) = deploy_issuer_registry(&env);

            let issuer = Address::generate(&env);
            let k0 = register_k0(&env, &client, &issuer);
            let k1 = BytesN::from_array(&env, &key(2));
            client.rotate_issuer_key(&issuer, &k1, &(T0 + window));

            env.ledger().set_timestamp(T0 + window);
            prop_assert!(
                client.is_valid_issuer_key(&issuer, &k0),
                "Retired key must still verify on the last ledger of its window"
            );

            env.ledger().set_timestamp(T0 + window + 1);
            prop_assert!(
                !client.is_valid_issuer_key(&issuer, &k0),
                "Retired key must stop verifying past its window"
            );
            prop_assert!(
                client.is_valid_issuer_key(&issuer, &k1),
                "Current key must stay valid after a rotation"
            );
            Ok(())
        })
        .unwrap();
}

// ── Two-step credential trust update tests (#901) ──────────────────────

#[test]
fn propose_trust_update_by_non_admin_panics() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, client) = deploy_issuer_registry(&env);
    let trust = TrustUpdateClient::new(&env, &client.address);
    let issuer = Address::generate(&env);

    let res = trust.mock_auths(&[]).try_propose_trust_update(
        &TrustAction::RevokeIssuer(issuer),
        &String::from_str(&env, "attempted by non-admin"),
    );
    assert!(res.is_err());
    assert!(trust.pending_trust_update().is_none());
}

#[test]
fn approve_trust_update_without_pending_panics() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, client) = deploy_issuer_registry(&env);
    let trust = TrustUpdateClient::new(&env, &client.address);

    let res = trust.try_approve_trust_update();
    assert!(res.is_err());
}

#[test]
fn propose_then_approve_executes_underlying_action() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, client) = deploy_issuer_registry(&env);
    let trust = TrustUpdateClient::new(&env, &client.address);
    let issuer = Address::generate(&env);
    let pubkey = BytesN::from_array(&env, &[7u8; 64]);
    client.register_issuer(&issuer, &pubkey, &vec![&env, symbol_short!("kyc")]);

    // Proposal alone does not mutate state.
    trust.propose_trust_update(
        &TrustAction::RevokeIssuer(issuer.clone()),
        &String::from_str(&env, "routine cleanup"),
    );
    assert!(trust.pending_trust_update().is_some());
    assert!(client.is_valid_issuer(&issuer, &symbol_short!("kyc")));

    // Hand the admin role to a different address, then approve as it so the
    // approver differs from the stored proposer.
    let other_admin = Address::generate(&env);
    client.propose_admin(&other_admin);
    client.accept_admin();
    assert_eq!(client.admin(), other_admin);
    trust.approve_trust_update();

    assert!(trust.pending_trust_update().is_none());
    // The approved revoke action ran: the issuer is no longer valid.
    assert!(!client.is_valid_issuer(&issuer, &symbol_short!("kyc")));
}

#[test]
fn self_approval_is_forbidden() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, client) = deploy_issuer_registry(&env);
    let trust = TrustUpdateClient::new(&env, &client.address);
    let issuer = Address::generate(&env);

    trust.propose_trust_update(
        &TrustAction::RevokeIssuer(issuer),
        &String::from_str(&env, "self-approval attempt"),
    );

    // Same admin (the proposer) tries to approve.
    let res = trust.try_approve_trust_update();
    assert!(res.is_err());

    // Proposal still pending.
    assert!(trust.pending_trust_update().is_some());
}

#[test]
fn cancel_trust_update_clears_pending() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, client) = deploy_issuer_registry(&env);
    let trust = TrustUpdateClient::new(&env, &client.address);
    let issuer = Address::generate(&env);

    trust.propose_trust_update(
        &TrustAction::RevokeIssuer(issuer),
        &String::from_str(&env, "will be cancelled"),
    );
    assert!(trust.pending_trust_update().is_some());

    trust.cancel_trust_update();
    assert!(trust.pending_trust_update().is_none());

    // Approve after cancel must fail.
    let res = trust.try_approve_trust_update();
    assert!(res.is_err());
}

#[test]
fn reject_trust_update_clears_pending() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, client) = deploy_issuer_registry(&env);
    let trust = TrustUpdateClient::new(&env, &client.address);
    let issuer = Address::generate(&env);

    trust.propose_trust_update(
        &TrustAction::RevokeIssuer(issuer),
        &String::from_str(&env, "will be rejected"),
    );

    trust.reject_trust_update(&String::from_str(&env, "not authorised"));
    assert!(trust.pending_trust_update().is_none());
}

#[test]
fn propose_trust_update_overwrites_pending() {
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, client) = deploy_issuer_registry(&env);
    let trust = TrustUpdateClient::new(&env, &client.address);
    let issuer_a = Address::generate(&env);
    let issuer_b = Address::generate(&env);

    trust.propose_trust_update(
        &TrustAction::RevokeIssuer(issuer_a),
        &String::from_str(&env, "first"),
    );
    trust.propose_trust_update(
        &TrustAction::RevokeIssuer(issuer_b),
        &String::from_str(&env, "second overwrites first"),
    );

    // Only the second is pending.
    let pending = trust.pending_trust_update().unwrap();
    assert_eq!(
        pending.rationale,
        String::from_str(&env, "second overwrites first")
    );
}

#[test]
fn revoke_issuer_key_bypasses_proposal_queue() {
    // Break-glass semantics: `revoke_issuer_key` remains callable directly
    // by an admin with no pending proposal, exactly as documented in
    // docs/contract-signer-rotation-runbook.md. This test guards that
    // property from #901's changes.
    let env = Env::default();
    env.mock_all_auths();
    let (_admin, client) = deploy_issuer_registry(&env);
    let trust = TrustUpdateClient::new(&env, &client.address);
    let issuer = Address::generate(&env);
    let pubkey = BytesN::from_array(&env, &[9u8; 64]);

    client.register_issuer(
        &issuer,
        &pubkey,
        &Vec::from_array(&env, [symbol_short!("kyc")]),
    );

    // No proposal exists.
    assert!(trust.pending_trust_update().is_none());

    // Break-glass revocation fires directly.
    client.revoke_issuer_key(&issuer, &pubkey);

    // And no proposal was created as a side effect.
    assert!(trust.pending_trust_update().is_none());
}

// ── Non-admin rejection across all admin-only methods (#1352) ──────────

/// Every admin-only entry point must reject a random non-admin address.
///
/// The stranger authorizes each call themselves, so the failure must come
/// from the contract's admin/role check rather than from a missing auth
/// entry. All privileged state stays unchanged after each rejected call.
#[test]
fn non_admin_cannot_call_admin_only_methods() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let (admin, client) = deploy_issuer_registry(&env);
    let contract_id = client.address.clone();

    let issuer = Address::generate(&env);
    let k0 = register_k0(&env, &client, &issuer);
    let k1 = BytesN::from_array(&env, &key(2));
    let new_admin = Address::generate(&env);
    let target = Address::generate(&env);

    let stranger = Address::generate(&env);
    assert_ne!(stranger, admin);
    assert!(!client.has_role(&symbol_short!("admin"), &stranger));

    let kyc = vec![&env, symbol_short!("kyc")];
    let metadata_name = Some(String::from_str(&env, "Sneaky"));
    let rationale = String::from_str(&env, "stranger attempt");

    // register_issuer
    let res = client
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "register_issuer",
                args: (target.clone(), k1.clone(), kyc.clone()).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_register_issuer(&target, &k1, &kyc);
    assert!(res.is_err());
    assert!(!client.is_valid_issuer(&target, &symbol_short!("kyc")));

    // revoke_issuer
    let res = client
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "revoke_issuer",
                args: (issuer.clone(),).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_revoke_issuer(&issuer);
    assert!(res.is_err());
    assert!(client.is_valid_issuer(&issuer, &symbol_short!("kyc")));

    // set_issuer_metadata
    let res = client
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "set_issuer_metadata",
                args: (
                    issuer.clone(),
                    metadata_name.clone(),
                    None::<String>,
                    None::<String>,
                )
                    .into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_set_issuer_metadata(&issuer, &metadata_name, &None, &None);
    assert!(res.is_err());
    assert!(client.get_issuer_metadata(&issuer).is_none());

    // rotate_issuer_key
    let res = client
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "rotate_issuer_key",
                args: (issuer.clone(), k1.clone(), T0_WINDOW_END).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_rotate_issuer_key(&issuer, &k1, &T0_WINDOW_END);
    assert!(res.is_err());
    assert_eq!(client.get_issuer_pubkey(&issuer), k0);

    // revoke_issuer_key
    let res = client
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "revoke_issuer_key",
                args: (issuer.clone(), k0.clone()).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_revoke_issuer_key(&issuer, &k0);
    assert!(res.is_err());
    assert!(client.is_valid_issuer_key(&issuer, &k0));

    // refresh_issuer_keys_ttl
    let res = client
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "refresh_issuer_keys_ttl",
                args: (issuer.clone(),).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_refresh_issuer_keys_ttl(&issuer);
    assert!(res.is_err());

    // propose_admin
    let res = client
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "propose_admin",
                args: (new_admin.clone(),).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_propose_admin(&new_admin);
    assert!(res.is_err());
    assert_eq!(client.pending_admin(), None);

    // cancel_admin_proposal
    let res = client
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "cancel_admin_proposal",
                args: ().into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_cancel_admin_proposal();
    assert!(res.is_err());

    // grant_role
    let res = client
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "grant_role",
                args: (symbol_short!("admin"), stranger.clone()).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_grant_role(&symbol_short!("admin"), &stranger);
    assert!(res.is_err());
    assert!(!client.has_role(&symbol_short!("admin"), &stranger));
    assert!(client.has_role(&symbol_short!("admin"), &admin));

    // revoke_role
    let res = client
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "revoke_role",
                args: (symbol_short!("admin"), admin.clone()).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_revoke_role(&symbol_short!("admin"), &admin);
    assert!(res.is_err());
    assert!(client.has_role(&symbol_short!("admin"), &admin));

    // propose_trust_update
    let trust = TrustUpdateClient::new(&env, &contract_id);
    let action = TrustAction::RevokeIssuer(issuer.clone());
    let res = trust
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "propose_trust_update",
                args: (action.clone(), rationale.clone()).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_propose_trust_update(&action, &rationale);
    assert!(res.is_err());
    assert!(trust.pending_trust_update().is_none());

    // approve_trust_update
    let res = trust
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "approve_trust_update",
                args: ().into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_approve_trust_update();
    assert!(res.is_err());

    // cancel_trust_update
    let res = trust
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "cancel_trust_update",
                args: ().into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_cancel_trust_update();
    assert!(res.is_err());

    // reject_trust_update
    let res = trust
        .mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "reject_trust_update",
                args: (rationale.clone(),).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_reject_trust_update(&rationale);
    assert!(res.is_err());

    // The root admin and the issuer record never changed.
    assert_eq!(client.admin(), admin);
    assert!(client.is_valid_issuer(&issuer, &symbol_short!("kyc")));
}
