#![no_std]
//! GatedPool
//!
//! A DeFi pool that gates **deposits** behind a valid KYC proof in the
//! ProofRegistry. Withdrawals are open to the authorized balance owner even
//! after their credential expires or is revoked.
//!
//! ### Real Token Transfer & Demo Modes
//! - **Real Token Transfer Mode**: When initialized with a token address
//!   (`token: Some(Address)`), `deposit` and `withdraw` perform real token
//!   transfers using the Soroban `token::Client`. The pool contract holds
//!   the deposited tokens. In `deposit`, tokens are transferred from caller to
//!   the pool before balance updates. In `withdraw`, tokens are transferred from
//!   the pool to the caller before reducing the balance. If any transfer fails
//!   (e.g., insufficient funds or authorization rejection), the transaction
//!   reverts immediately, preventing state divergence.
//! - **Reference Demo Mode**: When initialized with `token: None`, balances are
//!   tracked as a self-contained internal ledger without moving actual token
//!   value. This mode is explicitly intended for isolated reference demos.

use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error,
    symbol_short, token, Address, Env, Symbol, Vec,
};

// ------------------------------------------------------------------

/// Payload emitted when a caller successfully deposits into the gated pool.
/// Topics: (symbol_short!("gate_pool"), symbol_short!("deposit"))
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventDeposit {
    /// The address that authorized the deposit and whose pool balance grew.
    pub caller: Address,
    /// The deposited amount, in the configured token's smallest units.
    pub amount: i128,
    /// The caller's pool balance after the deposit was applied.
    pub new_balance: i128,
}

/// Payload emitted when a caller successfully withdraws from the gated pool.
/// Topics: (symbol_short!("gate_pool"), symbol_short!("withdraw"))
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventWithdraw {
    /// The address that authorized the withdrawal.
    pub caller: Address,
    /// The withdrawn amount, in the configured token's smallest units.
    pub amount: i128,
    /// The caller's pool balance after the withdrawal was applied.
    pub new_balance: i128,
}

// Persistent-entry lifetime management (~5s ledgers).
const DAY_IN_LEDGERS: u32 = 17280;
const BALANCE_BUMP_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const BALANCE_TTL: u32 = 120 * DAY_IN_LEDGERS;

// ------------------------------------------------------------------
// Semantic version: MAJOR.MINOR.PATCH
// Increment MAJOR on breaking changes (new entry points, changed ABI)
// Increment MINOR on additive changes (new events, new query endpoints)
// Increment PATCH on bug fixes with no ABI changes
const CONTRACT_VERSION: u32 = 1_002_000; // 1.2.0 encoded as (major * 1000000) + (minor * 1000) + patch

/// Typed client for the deployed ProofRegistry contract. Declared as an
/// interface so this contract links only the client, not the registry's
/// exported wasm symbols.
#[contractclient(name = "RegistryClient")]
pub trait RegistryInterface {
    /// Asks the ProofRegistry whether `holder` currently holds a verified,
    /// unexpired and unrevoked proof of `credential_type`.
    ///
    /// - `holder` is the credential subject whose claim is being checked.
    /// - `credential_type` is the required claim symbol (e.g. `kyc`).
    /// - `min_threshold`, when set, requires the proof's attribute value to
    ///   meet or exceed it.
    /// - `trusted_issuers`, when set, restricts acceptance to proofs issued
    ///   by one of the listed issuer addresses; `None` accepts any issuer the
    ///   registry itself trusts.
    ///
    /// Returns `true` only when a qualifying claim exists for `holder`.
    fn check_claim(
        env: Env,
        holder: Address,
        credential_type: Symbol,
        min_threshold: Option<u64>,
        trusted_issuers: Option<Vec<Address>>,
    ) -> bool;
}

/// Storage keys for the contract's instance and persistent entries.
#[contracttype]
pub enum DataKey {
    /// Deployed ProofRegistry contract address consulted for the gate.
    Registry,
    /// Required credential type (claim symbol) a depositor must prove.
    RequiredType,
    /// Optional minimum attribute threshold the proof must satisfy.
    MinThreshold,
    /// Optional token contract enabling real transfers on deposit/withdraw.
    Token,
    /// Per-address pool balance, in the configured token's smallest units.
    Balance(Address),
    /// Address authorized to update the pool's deposit gate configuration.
    Admin,
}

/// Contract errors surfaced to callers through `panic_with_error!`.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// A constructor-initialized setting was read before the constructor ran.
    NotInitialized = 1,
    /// The caller has no currently-valid proof for the configured claim.
    NotKycVerified = 2,
    /// A deposit or withdrawal amount was zero or negative.
    InvalidAmount = 3,
    /// A withdrawal exceeded the caller's recorded pool balance.
    InsufficientBalance = 4,
    /// The caller is not the configured pool administrator.
    Unauthorized = 5,
}

/// The GatedPool contract: deposits gated behind a ProofRegistry KYC proof,
/// withdrawals open to the balance owner. See the crate-level docs for the
/// real-token and reference-demo operating modes.
#[contract]
pub struct GatedPool;

#[contractimpl]
impl GatedPool {
    /// Stores the immutable deployment configuration for the pool.
    ///
    /// # Arguments
    ///
    /// - `registry` — the deployed ProofRegistry contract address consulted
    ///   for the deposit gate.
    /// - `required_type` — the credential type (claim symbol) a depositor must
    ///   prove, e.g. `kyc`.
    /// - `min_threshold` — optional minimum attribute threshold the proof must
    ///   satisfy; `None` accepts any verified proof of the required type.
    /// - `token` — optional token contract address. When `Some`, deposits and
    ///   withdrawals move real tokens through the pool; when `None`, balances
    ///   are tracked as an internal reference ledger only.
    ///
    /// Runs at deployment; no caller authorization is required.
    ///
    /// Panics with [`Error::NotInitialized`] if the contract has already been
    /// initialized (i.e. `DataKey::Registry` is present in instance storage),
    /// preventing a second constructor call from overwriting the registry
    /// address that depositors' funds depend on.
    pub fn __constructor(
        env: Env,
        registry: Address,
        required_type: Symbol,
        min_threshold: Option<u64>,
        token: Option<Address>,
        admin: Address,
    ) {
        if env.storage().instance().has(&DataKey::Registry) {
            panic_with_error!(&env, Error::NotInitialized);
        }
        env.storage().instance().set(&DataKey::Registry, &registry);
        env.storage()
            .instance()
            .set(&DataKey::RequiredType, &required_type);
        env.storage()
            .instance()
            .set(&DataKey::MinThreshold, &min_threshold);
        if let Some(t) = token {
            env.storage().instance().set(&DataKey::Token, &t);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
    }

    /// Returns the contract version as an encoded u32.
    /// Encoding: (major * 1000000) + (minor * 1000) + patch
    /// Example: 1.2.3 -> 1002003
    pub fn version(env: Env) -> u32 {
        let _ = env; // Silence unused warning
        CONTRACT_VERSION
    }

    /// Deposits `amount` into the pool on behalf of `caller`.
    ///
    /// Requires a currently-valid proof for the configured claim: the pool
    /// calls ProofRegistry's `check_claim` for `caller`, the configured
    /// credential type and threshold, and any registry-trusted issuer.
    ///
    /// # Arguments
    ///
    /// - `caller` — the address depositing; must be the authorized signer.
    /// - `amount` — the amount to deposit, in the configured token's smallest
    ///   units; must be positive.
    ///
    /// # Authorization
    ///
    /// `caller` must authorize this invocation (`require_auth`).
    ///
    /// # Errors
    ///
    /// - [`Error::InvalidAmount`] — `amount` is zero or negative.
    /// - [`Error::NotKycVerified`] — no currently-valid proof of the required
    ///   claim exists for `caller`.
    /// - a token transfer panic (insufficient funds or authorization) reverts
    ///   the whole transaction when real-token mode is configured.
    ///
    /// # Events
    ///
    /// Emits an [`EventDeposit`] payload with the caller, amount, and new
    /// balance on success.
    #[allow(deprecated)]
    pub fn deposit(env: Env, caller: Address, amount: i128) {
        caller.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }

        let registry = RegistryClient::new(&env, &Self::registry(&env));
        let verified = registry.check_claim(
            &caller,
            &Self::required_type(&env),
            &Self::min_threshold(&env),
            &None,
        );
        if !verified {
            panic_with_error!(&env, Error::NotKycVerified);
        }

        // Compute the new balance before any external call. A running balance
        // that would exceed `i128::MAX` is rejected as an invalid amount rather
        // than overflowing (which panics under `overflow-checks = true`).
        let balance = Self::balance_of(&env, &caller)
            .checked_add(amount)
            .unwrap_or_else(|| panic_with_error!(&env, Error::InvalidAmount));

        // If real token is configured, perform transfer from caller to pool contract.
        // Transfer failure (e.g. insufficient funds) will panic and revert the transaction,
        // preventing the internal ledger balance from diverging.
        if let Some(token_addr) = env.storage().instance().get::<_, Address>(&DataKey::Token) {
            let token_client = token::Client::new(&env, &token_addr);
            token_client.transfer(&caller, env.current_contract_address(), &amount);
        }

        Self::set_balance(&env, &caller, balance);

        env.events().publish(
            (symbol_short!("gate_pool"), symbol_short!("deposit")),
            EventDeposit {
                caller,
                amount,
                new_balance: balance,
            },
        );
    }

    /// Withdraws `amount` from the caller's pool balance.
    ///
    /// Withdrawal does not require a current credential: a holder retains
    /// access to their own funds after the credential used for deposit expires
    /// or is revoked.
    ///
    /// # Arguments
    ///
    /// - `caller` — the address withdrawing; must be the authorized signer and
    ///   the owner of the balance being reduced.
    /// - `amount` — the amount to withdraw, in the configured token's smallest
    ///   units; must be positive and not exceed the caller's balance.
    ///
    /// # Authorization
    ///
    /// `caller` must authorize this invocation (`require_auth`).
    ///
    /// # Errors
    ///
    /// - [`Error::InvalidAmount`] — `amount` is zero or negative.
    /// - [`Error::InsufficientBalance`] — `amount` exceeds the caller's
    ///   recorded balance.
    /// - a token transfer panic reverts the whole transaction when real-token
    ///   mode is configured, leaving the internal balance unchanged.
    ///
    /// # Events
    ///
    /// Emits an [`EventWithdraw`] payload with the caller, amount, and new
    /// balance on success.
    #[allow(deprecated)]
    pub fn withdraw(env: Env, caller: Address, amount: i128) {
        caller.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let balance = Self::balance_of(&env, &caller);
        if amount > balance {
            panic_with_error!(&env, Error::InsufficientBalance);
        }
        let remaining = balance
            .checked_sub(amount)
            .unwrap_or_else(|| panic_with_error!(&env, Error::InsufficientBalance));

        // If real token is configured, transfer from pool contract to caller.
        // Transfer failure will panic and revert the transaction, leaving caller balance intact.
        if let Some(token_addr) = env.storage().instance().get::<_, Address>(&DataKey::Token) {
            let token_client = token::Client::new(&env, &token_addr);
            token_client.transfer(&env.current_contract_address(), &caller, &amount);
        }

        Self::set_balance(&env, &caller, remaining);

        env.events().publish(
            (symbol_short!("gate_pool"), symbol_short!("withdraw")),
            EventWithdraw {
                caller,
                amount,
                new_balance: remaining,
            },
        );
    }

    /// Returns `account`'s current pool balance, or `0` when the address has
    /// never deposited. Read-only; no authorization required.
    pub fn get_balance(env: Env, account: Address) -> i128 {
        Self::balance_of(&env, &account)
    }

    /// Returns the deployed ProofRegistry contract address configured by the
    /// constructor.
    ///
    /// # Errors
    ///
    /// - [`Error::NotInitialized`] — the constructor has not run.
    pub fn registry_address(env: Env) -> Address {
        Self::registry(&env)
    }

    /// Returns the configured token contract address, or `None` when the pool
    /// runs in reference-demo (internal ledger) mode. Read-only.
    pub fn token_address(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Token)
    }

    /// Returns the deposit gate configuration as
    /// `(required_type, min_threshold)`: the credential type a depositor must
    /// prove and, optionally, the minimum attribute threshold that proof must
    /// satisfy.
    ///
    /// # Errors
    ///
    /// - [`Error::NotInitialized`] — the constructor has not run.
    pub fn gate(env: Env) -> (Symbol, Option<u64>) {
        (Self::required_type(&env), Self::min_threshold(&env))
    }

    /// Updates the credential requirements for future deposits. Only the
    /// administrator supplied at deployment may change the gate.
    ///
    /// The admin address must authorize the invocation. A different address
    /// is rejected with Unauthorized, even if it authorizes itself.
    pub fn update_gate(
        env: Env,
        admin: Address,
        required_type: Symbol,
        min_threshold: Option<u64>,
    ) {
        admin.require_auth();
        let configured_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotInitialized));
        if admin != configured_admin {
            panic_with_error!(&env, Error::Unauthorized);
        }

        env.storage()
            .instance()
            .set(&DataKey::RequiredType, &required_type);
        env.storage()
            .instance()
            .set(&DataKey::MinThreshold, &min_threshold);
    }

    fn balance_of(env: &Env, account: &Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Balance(account.clone()))
            .unwrap_or(0)
    }

    fn set_balance(env: &Env, account: &Address, balance: i128) {
        let key = DataKey::Balance(account.clone());
        env.storage().persistent().set(&key, &balance);
        env.storage()
            .persistent()
            .extend_ttl(&key, BALANCE_BUMP_THRESHOLD, BALANCE_TTL);
    }

    fn registry(env: &Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Registry)
            .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized))
    }

    fn required_type(env: &Env) -> Symbol {
        env.storage()
            .instance()
            .get(&DataKey::RequiredType)
            .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized))
    }

    fn min_threshold(env: &Env) -> Option<u64> {
        env.storage()
            .instance()
            .get(&DataKey::MinThreshold)
            .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized))
    }
}

#[cfg(test)]
mod test;

#[cfg(test)]
mod integration;
