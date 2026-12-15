#![cfg(test)]

use super::*;
use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _};
use soroban_sdk::{vec, Env};

const DAY: u64 = 20_000; // arbitrary fixed UTC day for tests
const NOW: u64 = DAY * SECONDS_PER_DAY + 3_600; // 01:00 on DAY
const AUTO: i128 = 10_000_000; // 1.0 (7 decimals)
const HARD: i128 = 50_000_000; // 5.0
const DAILY: i128 = 100_000_000; // 10.0

struct Fixture {
    env: Env,
    client: PolicyContractClient<'static>,
    owner: Address,
    agent: Address,
    merchant: Address,
    stranger: Address,
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| li.timestamp = NOW);
    let contract_id = env.register(PolicyContract, ());
    let client = PolicyContractClient::new(&env, &contract_id);
    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let asset = Address::generate(&env);
    let merchant = Address::generate(&env);
    let stranger = Address::generate(&env);
    client.initialize(
        &owner,
        &agent,
        &asset,
        &AUTO,
        &HARD,
        &DAILY,
        &(NOW + 7 * SECONDS_PER_DAY),
        &vec![&env, merchant.clone()],
    );
    Fixture {
        env,
        client,
        owner,
        agent,
        merchant,
        stranger,
    }
}

#[test]
fn allow_records_spend_and_emits_event() {
    let f = setup();
    let check = f.client.check(&f.merchant, &AUTO, &DAY);
    assert!(check.allowed);
    assert!(!check.requires_approval);
    assert_eq!(check.reason, symbol_short!("ok"));

    let total = f.client.authorize_spend(&f.merchant, &AUTO, &DAY);
    assert_eq!(total, AUTO);
    // Events/auths reflect the most recent invocation only: check now,
    // before any further client call.
    assert!(!f.env.events().all().events().is_empty());
    assert_eq!(f.client.spent_on(&DAY), AUTO);

    // Above auto_limit: allowed on-chain, but flagged for human approval.
    let check = f.client.check(&f.merchant, &(AUTO + 1), &DAY);
    assert!(check.allowed);
    assert!(check.requires_approval);
}

#[test]
fn hard_limit_blocks_single_spend() {
    let f = setup();
    assert_eq!(
        f.client.try_authorize_spend(&f.merchant, &(HARD + 1), &DAY),
        Err(Ok(Error::HardLimitExceeded))
    );
    assert_eq!(f.client.spent_on(&DAY), 0);
    assert_eq!(
        f.client.check(&f.merchant, &(HARD + 1), &DAY).reason,
        symbol_short!("hard")
    );
}

#[test]
fn daily_limit_blocks_cumulative_spend() {
    let f = setup();
    // Two spends at the hard limit exactly fill the daily budget.
    assert_eq!(f.client.authorize_spend(&f.merchant, &HARD, &DAY), HARD);
    assert_eq!(f.client.authorize_spend(&f.merchant, &HARD, &DAY), DAILY);
    assert_eq!(
        f.client.try_authorize_spend(&f.merchant, &1, &DAY),
        Err(Ok(Error::DailyLimitExceeded))
    );
    assert_eq!(f.client.spent_on(&DAY), DAILY);
}

#[test]
fn merchant_outside_allowlist_is_blocked_until_added() {
    let f = setup();
    assert!(!f.client.is_merchant_allowed(&f.stranger));
    assert_eq!(
        f.client.try_authorize_spend(&f.stranger, &AUTO, &DAY),
        Err(Ok(Error::MerchantNotAllowed))
    );

    f.client.set_merchant(&f.stranger, &true);
    assert!(f.client.is_merchant_allowed(&f.stranger));
    assert_eq!(f.client.authorize_spend(&f.stranger, &AUTO, &DAY), AUTO);

    f.client.set_merchant(&f.stranger, &false);
    assert_eq!(
        f.client.try_authorize_spend(&f.stranger, &AUTO, &DAY),
        Err(Ok(Error::MerchantNotAllowed))
    );
}

#[test]
fn revoke_blocks_and_unrevoke_restores() {
    let f = setup();
    f.client.revoke();
    assert!(f.client.get_policy().unwrap().revoked);
    assert_eq!(
        f.client.try_authorize_spend(&f.merchant, &AUTO, &DAY),
        Err(Ok(Error::Revoked))
    );
    assert_eq!(f.client.spent_on(&DAY), 0);

    f.client.unrevoke();
    assert_eq!(f.client.authorize_spend(&f.merchant, &AUTO, &DAY), AUTO);
}

#[test]
fn expiry_blocks_after_deadline() {
    let f = setup();
    // Jump past expires_at (NOW + 7 days); day must track the ledger too.
    let later = NOW + 8 * SECONDS_PER_DAY;
    f.env.ledger().with_mut(|li| li.timestamp = later);
    let later_day = later / SECONDS_PER_DAY;
    assert_eq!(
        f.client.try_authorize_spend(&f.merchant, &AUTO, &later_day),
        Err(Ok(Error::Expired))
    );
    assert_eq!(
        f.client.check(&f.merchant, &AUTO, &later_day).reason,
        symbol_short!("expired")
    );
}

#[test]
fn wrong_day_cannot_reset_daily_budget() {
    let f = setup();
    assert_eq!(
        f.client.try_authorize_spend(&f.merchant, &AUTO, &(DAY + 1)),
        Err(Ok(Error::WrongDay))
    );
    assert_eq!(
        f.client.try_authorize_spend(&f.merchant, &AUTO, &(DAY - 1)),
        Err(Ok(Error::WrongDay))
    );
}

#[test]
fn invalid_amount_and_double_initialize_are_rejected() {
    let f = setup();
    assert_eq!(
        f.client.try_authorize_spend(&f.merchant, &0, &DAY),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        f.client.try_authorize_spend(&f.merchant, &-5, &DAY),
        Err(Ok(Error::InvalidAmount))
    );
    let asset = Address::generate(&f.env);
    assert_eq!(
        f.client.try_initialize(
            &f.owner,
            &f.agent,
            &asset,
            &AUTO,
            &HARD,
            &DAILY,
            &0,
            &vec![&f.env, f.merchant.clone()],
        ),
        Err(Ok(Error::AlreadyInitialized))
    );
}

#[test]
fn update_policy_requires_owner_auth() {
    let f = setup();
    let asset = f.client.get_policy().unwrap().asset_contract;

    // With all auths mocked the owner update goes through and takes effect.
    f.client
        .update_policy(&f.agent, &asset, &AUTO, &HARD, &(DAILY * 2), &0);
    // The recorded authorization is the owner's (checked before any other
    // client call, as auths reflect the most recent invocation).
    let auths = f.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, f.owner);
    assert_eq!(f.client.get_policy().unwrap().daily_limit, DAILY * 2);

    // Without any mocked authorization the same call must fail: require_auth
    // on the owner is not satisfied by an arbitrary caller.
    f.env.mock_auths(&[]);
    assert!(f
        .client
        .try_update_policy(&f.agent, &asset, &AUTO, &HARD, &DAILY, &0)
        .is_err());
    assert!(f.client.try_revoke().is_err());
    assert!(f.client.try_set_merchant(&f.stranger, &true).is_err());
    // Policy unchanged by the failed calls.
    assert_eq!(f.client.get_policy().unwrap().daily_limit, DAILY * 2);
    assert!(!f.client.get_policy().unwrap().revoked);
}

#[test]
fn authorize_spend_requires_agent_auth() {
    let f = setup();
    f.env.mock_auths(&[]);
    assert!(f
        .client
        .try_authorize_spend(&f.merchant, &AUTO, &DAY)
        .is_err());
    assert_eq!(f.client.spent_on(&DAY), 0);
}
