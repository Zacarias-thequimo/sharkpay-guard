#![no_std]
//! SharkPay Guard — on-chain spending policy for an autonomous payment agent.
//!
//! What this contract enforces on-chain:
//!   * who the owner and the agent are, and which SEP-41 asset contract the
//!     policy refers to;
//!   * an allowlist of merchant addresses the agent may pay;
//!   * a hard per-transaction limit and a daily limit (atomic units, i128);
//!   * an expiry timestamp and an owner kill-switch (revoke/unrevoke);
//!   * an append-only record of how much the agent has authorized per UTC day.
//!
//! `authorize_spend` must be invoked (and succeed) by the agent *before* the
//! app signs the actual x402 payment. The payment itself is still a transfer
//! from the agent's own account: this contract is an authorization registry /
//! gate, NOT a vault or custody account. It cannot stop a compromised agent
//! key from transferring funds directly; it makes the honest app path
//! enforceable and auditable on-chain. See docs/ONCHAIN.md.
//!
//! `auto_limit` is stored and reported (via `check().requires_approval`) but
//! does not block on-chain: amounts above it need human approval off-chain,
//! amounts above `hard_limit` are blocked here unconditionally.
//!
//! The `day` argument is days since the Unix epoch (UTC). It must equal the
//! current ledger day, otherwise the agent could reset its daily budget by
//! simply passing a different day number.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, symbol_short, Address,
    Env, Symbol, Vec,
};

/// ~30 days of ledgers (ledger closes roughly every 5 seconds).
const TTL_EXTEND_TO: u32 = 30 * 24 * 60 * 60 / 5;
const TTL_THRESHOLD: u32 = TTL_EXTEND_TO / 2;
const SECONDS_PER_DAY: u64 = 86_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    InvalidLimits = 3,
    InvalidAmount = 4,
    Revoked = 5,
    Expired = 6,
    MerchantNotAllowed = 7,
    HardLimitExceeded = 8,
    DailyLimitExceeded = 9,
    WrongDay = 10,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    pub owner: Address,
    pub agent: Address,
    /// SEP-41 asset contract this policy applies to (e.g. demo USDC SAC).
    pub asset_contract: Address,
    /// Atomic units at/below which the app may sign without human approval.
    pub auto_limit: i128,
    /// Atomic units above which a single spend is always blocked on-chain.
    pub hard_limit: i128,
    /// Atomic units cap on the sum authorized per UTC day.
    pub daily_limit: i128,
    /// Unix timestamp (seconds) after which spends are blocked. 0 = no expiry.
    pub expires_at: u64,
    pub revoked: bool,
    pub allowed_merchants: Vec<Address>,
}

/// Result of the non-mutating `check` view.
/// `reason` is a short symbol: "ok", "init", "revoked", "expired",
/// "merchant", "amount", "hard", "daily" or "day".
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CheckResult {
    pub allowed: bool,
    pub requires_approval: bool,
    pub reason: Symbol,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum DataKey {
    Policy,
    /// Total authorized on a given UTC day (days since epoch).
    Spent(u64),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SpendAuthorized {
    #[topic]
    pub merchant: Address,
    pub amount: i128,
    pub day: u64,
    pub spent_total: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyRevoked {
    pub revoked: bool,
}

#[contract]
pub struct PolicyContract;

fn load_policy(env: &Env) -> Option<Policy> {
    env.storage().instance().get(&DataKey::Policy)
}

fn save_policy(env: &Env, policy: &Policy) {
    env.storage().instance().set(&DataKey::Policy, policy);
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn validate_limits(auto_limit: i128, hard_limit: i128, daily_limit: i128) -> Result<(), Error> {
    if auto_limit < 0 || hard_limit < 0 || daily_limit < 0 || auto_limit > hard_limit {
        return Err(Error::InvalidLimits);
    }
    Ok(())
}

fn dedupe(env: &Env, merchants: Vec<Address>) -> Vec<Address> {
    let mut out = Vec::new(env);
    for m in merchants.iter() {
        if !out.contains(&m) {
            out.push_back(m);
        }
    }
    out
}

/// Shared gate used by both `check` (view) and `authorize_spend` (mutating).
/// Returns the CheckResult describing the first failing rule, if any.
fn evaluate(env: &Env, policy: &Policy, merchant: &Address, amount: i128, day: u64) -> CheckResult {
    let requires_approval = amount > policy.auto_limit;
    let deny = |reason: Symbol| CheckResult {
        allowed: false,
        requires_approval,
        reason,
    };

    if policy.revoked {
        return deny(symbol_short!("revoked"));
    }
    if policy.expires_at != 0 && env.ledger().timestamp() > policy.expires_at {
        return deny(symbol_short!("expired"));
    }
    if amount <= 0 {
        return deny(symbol_short!("amount"));
    }
    if day != env.ledger().timestamp() / SECONDS_PER_DAY {
        return deny(symbol_short!("day"));
    }
    if !policy.allowed_merchants.contains(merchant) {
        return deny(symbol_short!("merchant"));
    }
    if amount > policy.hard_limit {
        return deny(symbol_short!("hard"));
    }
    let spent = spent_on(env, day);
    // checked_add: an overflowing sum is by definition over any daily limit.
    match spent.checked_add(amount) {
        Some(total) if total <= policy.daily_limit => CheckResult {
            allowed: true,
            requires_approval,
            reason: symbol_short!("ok"),
        },
        _ => deny(symbol_short!("daily")),
    }
}

fn spent_on(env: &Env, day: u64) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Spent(day))
        .unwrap_or(0)
}

fn require_owner(env: &Env) -> Result<Policy, Error> {
    let policy = load_policy(env).ok_or(Error::NotInitialized)?;
    policy.owner.require_auth();
    Ok(policy)
}

#[contractimpl]
impl PolicyContract {
    /// One-time initialization. The owner must authorize the call, so the
    /// policy cannot be bound to an owner who never signed. Deploy and
    /// initialize back-to-back: until this runs, anyone could initialize a
    /// freshly deployed instance with themselves as owner.
    pub fn initialize(
        env: Env,
        owner: Address,
        agent: Address,
        asset_contract: Address,
        auto_limit: i128,
        hard_limit: i128,
        daily_limit: i128,
        expires_at: u64,
        allowed_merchants: Vec<Address>,
    ) -> Result<(), Error> {
        if load_policy(&env).is_some() {
            return Err(Error::AlreadyInitialized);
        }
        validate_limits(auto_limit, hard_limit, daily_limit)?;
        owner.require_auth();
        let policy = Policy {
            owner,
            agent,
            asset_contract,
            auto_limit,
            hard_limit,
            daily_limit,
            expires_at,
            revoked: false,
            allowed_merchants: dedupe(&env, allowed_merchants),
        };
        save_policy(&env, &policy);
        Ok(())
    }

    /// Owner-only: rotate agent/asset and change limits/expiry.
    /// The merchant allowlist is managed separately via `set_merchant`.
    pub fn update_policy(
        env: Env,
        agent: Address,
        asset_contract: Address,
        auto_limit: i128,
        hard_limit: i128,
        daily_limit: i128,
        expires_at: u64,
    ) -> Result<(), Error> {
        let mut policy = require_owner(&env)?;
        validate_limits(auto_limit, hard_limit, daily_limit)?;
        policy.agent = agent;
        policy.asset_contract = asset_contract;
        policy.auto_limit = auto_limit;
        policy.hard_limit = hard_limit;
        policy.daily_limit = daily_limit;
        policy.expires_at = expires_at;
        save_policy(&env, &policy);
        Ok(())
    }

    /// Owner-only kill-switch.
    pub fn revoke(env: Env) -> Result<(), Error> {
        let mut policy = require_owner(&env)?;
        policy.revoked = true;
        save_policy(&env, &policy);
        PolicyRevoked { revoked: true }.publish(&env);
        Ok(())
    }

    /// Owner-only: lift the kill-switch.
    pub fn unrevoke(env: Env) -> Result<(), Error> {
        let mut policy = require_owner(&env)?;
        policy.revoked = false;
        save_policy(&env, &policy);
        PolicyRevoked { revoked: false }.publish(&env);
        Ok(())
    }

    /// Owner-only: add (`allowed = true`) or remove a merchant.
    pub fn set_merchant(env: Env, merchant: Address, allowed: bool) -> Result<(), Error> {
        let mut policy = require_owner(&env)?;
        if allowed {
            if !policy.allowed_merchants.contains(&merchant) {
                policy.allowed_merchants.push_back(merchant);
            }
        } else if let Some(idx) = policy.allowed_merchants.first_index_of(&merchant) {
            policy.allowed_merchants.remove(idx);
        }
        save_policy(&env, &policy);
        Ok(())
    }

    /// Agent-only gate the app must call (and see succeed) before signing a
    /// payment. On success records the spend against `day`'s total, emits
    /// `SpendAuthorized`, and returns the new daily total (atomic units).
    pub fn authorize_spend(
        env: Env,
        merchant: Address,
        amount: i128,
        day: u64,
    ) -> Result<i128, Error> {
        let policy = load_policy(&env).ok_or(Error::NotInitialized)?;
        policy.agent.require_auth();

        let result = evaluate(&env, &policy, &merchant, amount, day);
        if !result.allowed {
            return Err(match result.reason {
                r if r == symbol_short!("revoked") => Error::Revoked,
                r if r == symbol_short!("expired") => Error::Expired,
                r if r == symbol_short!("amount") => Error::InvalidAmount,
                r if r == symbol_short!("day") => Error::WrongDay,
                r if r == symbol_short!("merchant") => Error::MerchantNotAllowed,
                r if r == symbol_short!("hard") => Error::HardLimitExceeded,
                _ => Error::DailyLimitExceeded,
            });
        }

        let spent_total = spent_on(&env, day) + amount;
        let key = DataKey::Spent(day);
        env.storage().persistent().set(&key, &spent_total);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);

        SpendAuthorized {
            merchant,
            amount,
            day,
            spent_total,
        }
        .publish(&env);
        Ok(spent_total)
    }

    /// Current policy, or None before `initialize`.
    pub fn get_policy(env: Env) -> Option<Policy> {
        load_policy(&env)
    }

    /// Total authorized on `day` (atomic units).
    pub fn spent_on(env: Env, day: u64) -> i128 {
        spent_on(&env, day)
    }

    pub fn is_merchant_allowed(env: Env, merchant: Address) -> bool {
        match load_policy(&env) {
            Some(policy) => policy.allowed_merchants.contains(&merchant),
            None => false,
        }
    }

    /// Non-mutating preview of `authorize_spend`: same rules, no recording,
    /// no auth required. `requires_approval` flags amounts above auto_limit.
    pub fn check(env: Env, merchant: Address, amount: i128, day: u64) -> CheckResult {
        match load_policy(&env) {
            Some(policy) => evaluate(&env, &policy, &merchant, amount, day),
            None => CheckResult {
                allowed: false,
                requires_approval: false,
                reason: symbol_short!("init"),
            },
        }
    }
}

#[cfg(test)]
mod test;
