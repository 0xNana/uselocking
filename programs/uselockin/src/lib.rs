use anchor_lang::{
    prelude::*,
    solana_program::{
        instruction::{AccountMeta, Instruction},
        program::{get_return_data, invoke, invoke_signed},
    },
    system_program::{self, Transfer},
};
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};
use solana_sha256_hasher::hash;

declare_id!("8FtnFHfXuo3wtiwXDuXuxxK2Bs3P5wFJktNVKWPEVgTm");

const PREDICT: Pubkey = pubkey!("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
#[cfg(feature = "mainnet")]
const COLLATERAL: Pubkey = pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
#[cfg(not(feature = "mainnet"))]
const COLLATERAL: Pubkey = pubkey!("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const PYTH: Pubkey = pubkey!("pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt");
const PYTH_STORAGE: Pubkey = pubkey!("3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL");
const INSTRUCTIONS: Pubkey = pubkey!("Sysvar1nstructions1111111111111111111111111");
const ED25519: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");
const VERIFY_PYTH: [u8; 8] = [180, 193, 120, 55, 189, 135, 203, 83];
const SOL_USD: u32 = 6;
const ONE_SECOND_CHANNEL: u8 = 4;
const MICROS_PER_SECOND: u64 = 1_000_000;
const PAYLOAD_MAGIC: u32 = 2_479_346_549;
const ENVELOPE_HEADER_LENGTH: usize = 102;
const PRICE_PAYLOAD_LENGTH: usize = 41;
const INIT_PREDICT: [u8; 8] = [35, 35, 189, 193, 155, 48, 170, 203];
const RESOLVE_PREDICT: [u8; 8] = [155, 23, 80, 173, 46, 74, 23, 239];
const MARKET_NAME: &str = "SOL above opening price?";
const OPENING_MAX_AGE: i64 = 90;
const CREATION_RENT_BUDGET: u64 = 50_000_000;

#[program]
pub mod uselockin {
    use super::*;

    pub fn open_market(ctx: Context<OpenMarket>, market_id: u64, proof: Vec<u8>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let opening = verified_price(
            &ctx.accounts.oracle,
            ctx.accounts.creator.to_account_info(),
            ctx.accounts.system_program.to_account_info(),
            &proof,
        )?;
        let now_us = second_in_micros(now)?;
        require!(
            opening.timestamp <= now_us
                && now_us.saturating_sub(opening.updated_at)
                    <= OPENING_MAX_AGE as u64 * MICROS_PER_SECOND,
            SettlementError::OpeningTime
        );
        let opening_time = i64::try_from(opening.timestamp / MICROS_PER_SECOND)
            .map_err(|_| SettlementError::OpeningTime)?;
        // Predict rejects durations of exactly 300 seconds.
        let expiry = now + 301;
        let a = &ctx.accounts;
        let market = a.market.key();
        let bump = [ctx.bumps.authority];
        let seeds: &[&[u8]] = &[b"authority", market.as_ref(), &bump];

        // Predict uses its authority as a System Program payer for market and Metaplex rent.
        let previous_balance = a.authority.lamports();
        system_program::transfer(
            CpiContext::new(
                a.system_program.to_account_info(),
                Transfer {
                    from: a.creator.to_account_info(),
                    to: a.authority.to_account_info(),
                },
            ),
            CREATION_RENT_BUDGET,
        )?;

        let mut data = INIT_PREDICT.to_vec();
        market_id.serialize(&mut data)?;
        expiry.serialize(&mut data)?;
        MARKET_NAME.serialize(&mut data)?;
        5000u16.serialize(&mut data)?;
        let accounts = [
            (a.authority.to_account_info(), true, true),
            (a.market.to_account_info(), false, true),
            (a.collateral_mint.to_account_info(), false, false),
            (a.yes_mint.to_account_info(), false, true),
            (a.no_mint.to_account_info(), false, true),
            (a.vault.to_account_info(), false, true),
            (a.yes_metadata.to_account_info(), false, true),
            (a.no_metadata.to_account_info(), false, true),
            (a.metadata_program.to_account_info(), false, false),
            (a.system_program.to_account_info(), false, false),
            (a.token_program.to_account_info(), false, false),
            (a.rent.to_account_info(), false, false),
        ];
        predict_cpi(data, accounts, a.predict_program.to_account_info(), seeds)?;

        let refund = a.authority.lamports().saturating_sub(previous_balance);
        if refund > 0 {
            system_program::transfer(
                CpiContext::new_with_signer(
                    a.system_program.to_account_info(),
                    Transfer {
                        from: a.authority.to_account_info(),
                        to: a.creator.to_account_info(),
                    },
                    &[seeds],
                ),
                refund,
            )?;
        }

        ctx.accounts.rule.set_inner(Rule {
            market,
            opening_price: opening.price,
            opening_time,
            expiry,
            closing_price: 0,
            closing_time: 0,
            closing_proof_hash: [0; 32],
            outcome: 0,
            oracle_program: PYTH,
            feed_id: SOL_USD,
            channel: ONE_SECOND_CHANNEL,
        });
        Ok(())
    }

    pub fn settle(ctx: Context<Settle>, proof: Vec<u8>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let rule = &mut ctx.accounts.rule;
        require!(rule.outcome == 0, SettlementError::AlreadySettled);
        require!(now >= rule.expiry, SettlementError::MarketOpen);

        require!(
            rule.oracle_program == PYTH
                && rule.feed_id == SOL_USD
                && rule.channel == ONE_SECOND_CHANNEL,
            SettlementError::WrongOracle
        );
        let closing = verified_price(
            &ctx.accounts.oracle,
            ctx.accounts.submitter.to_account_info(),
            ctx.accounts.system_program.to_account_info(),
            &proof,
        )?;
        let yes = settlement_side(
            rule.expiry,
            rule.opening_price,
            closing.price,
            closing.timestamp,
        )?;

        let market = ctx.accounts.market.key();
        let bump = [ctx.bumps.authority];
        let seeds: &[&[u8]] = &[b"authority", market.as_ref(), &bump];
        let mut data = RESOLVE_PREDICT.to_vec();
        // The Predict Side instruction enum uses Yes = 0, No = 1.
        data.push(u8::from(!yes));
        predict_cpi(
            data,
            [
                (ctx.accounts.authority.to_account_info(), true, false),
                (ctx.accounts.market.to_account_info(), false, true),
            ],
            ctx.accounts.predict_program.to_account_info(),
            seeds,
        )?;

        rule.closing_price = closing.price;
        rule.closing_time = rule.expiry;
        rule.closing_proof_hash = hash(&proof).to_bytes();
        rule.outcome = if yes { 1 } else { 2 };
        Ok(())
    }
}

struct SignedPrice {
    timestamp: u64,
    updated_at: u64,
    price: i64,
}

fn second_in_micros(seconds: i64) -> Result<u64> {
    u64::try_from(seconds)
        .ok()
        .and_then(|value| value.checked_mul(MICROS_PER_SECOND))
        .ok_or_else(|| error!(SettlementError::WrongProofTime))
}

fn verified_price<'info>(
    oracle: &PythAccounts<'info>,
    payer: AccountInfo<'info>,
    system: AccountInfo<'info>,
    message: &[u8],
) -> Result<SignedPrice> {
    require!(
        message.len() == ENVELOPE_HEADER_LENGTH + PRICE_PAYLOAD_LENGTH,
        SettlementError::InvalidProof
    );

    // Locate the preceding verifier. Pyth checks that its offsets reference this exact message.
    let instructions = oracle.instructions.to_account_info();
    let current_index = load_current_index_checked(&instructions)?;
    let ed25519_index = (0..current_index)
        .rev()
        .find_map(|index| {
            let instruction =
                load_instruction_at_checked(usize::from(index), &instructions).ok()?;
            (instruction.program_id == ED25519).then_some(index)
        })
        .ok_or_else(|| error!(SettlementError::InvalidProof))?;
    let mut data = VERIFY_PYTH.to_vec();
    message.serialize(&mut data)?;
    ed25519_index.serialize(&mut data)?;
    0u8.serialize(&mut data)?;
    invoke(
        &Instruction {
            program_id: PYTH,
            data,
            accounts: vec![
                AccountMeta::new(*payer.key, true),
                AccountMeta::new_readonly(oracle.storage.key(), false),
                AccountMeta::new(oracle.treasury.key(), false),
                AccountMeta::new_readonly(*system.key, false),
                AccountMeta::new_readonly(oracle.instructions.key(), false),
            ],
        },
        &[
            payer,
            oracle.storage.to_account_info(),
            oracle.treasury.to_account_info(),
            system,
            oracle.instructions.to_account_info(),
            oracle.program.to_account_info(),
        ],
    )?;
    let (verifier, returned) = get_return_data().ok_or(SettlementError::InvalidProof)?;
    require_keys_eq!(verifier, PYTH, SettlementError::WrongOracle);
    // VerifyMessage returns the signer's 32-byte key followed by its Borsh Vec payload.
    let mut result = returned.get(32..).ok_or(SettlementError::InvalidProof)?;
    let payload: Vec<u8> = read_field(&mut result)?;
    require!(
        result.is_empty() && payload == message[ENVELOPE_HEADER_LENGTH..],
        SettlementError::InvalidProof
    );
    parse_price(&payload)
}

fn read_field<T: AnchorDeserialize>(input: &mut &[u8]) -> Result<T> {
    T::deserialize(input).map_err(|_| error!(SettlementError::InvalidProof))
}

fn parse_price(mut input: &[u8]) -> Result<SignedPrice> {
    // Pyth's little-endian standard payload with one feed and three price properties.
    require!(
        read_field::<u32>(&mut input)? == PAYLOAD_MAGIC,
        SettlementError::InvalidProof
    );
    let timestamp: u64 = read_field(&mut input)?;
    require!(
        read_field::<u8>(&mut input)? == ONE_SECOND_CHANNEL
            && read_field::<u8>(&mut input)? == 1
            && read_field::<u32>(&mut input)? == SOL_USD,
        SettlementError::WrongFeed
    );
    require!(
        read_field::<u8>(&mut input)? == 3,
        SettlementError::InvalidProof
    );
    let mut price = None;
    let mut exponent = None;
    let mut updated_at = None;
    for _ in 0..3 {
        match read_field::<u8>(&mut input)? {
            0 if price.is_none() => price = Some(read_field::<i64>(&mut input)?),
            4 if exponent.is_none() => exponent = Some(read_field::<i16>(&mut input)?),
            12 if updated_at.is_none() => {
                updated_at = Some(
                    read_field::<Option<u64>>(&mut input)?.ok_or(SettlementError::InvalidPrice)?,
                );
            }
            _ => return err!(SettlementError::InvalidProof),
        }
    }
    let price = price.ok_or(SettlementError::InvalidPrice)?;
    let updated_at = updated_at.ok_or(SettlementError::InvalidPrice)?;
    require!(
        input.is_empty() && timestamp % MICROS_PER_SECOND == 0,
        SettlementError::InvalidProof
    );
    require!(
        price > 0 && exponent == Some(-8),
        SettlementError::InvalidPrice
    );
    require!(
        updated_at > 0
            && updated_at <= timestamp
            && timestamp - updated_at <= OPENING_MAX_AGE as u64 * MICROS_PER_SECOND,
        SettlementError::InvalidPrice
    );
    Ok(SignedPrice {
        timestamp,
        updated_at,
        price,
    })
}

fn settlement_side(expiry: i64, opening: i64, price: i64, timestamp: u64) -> Result<bool> {
    require!(
        timestamp == second_in_micros(expiry)?,
        SettlementError::WrongProofTime
    );
    Ok(price > opening)
}

fn predict_cpi<'info, const N: usize>(
    data: Vec<u8>,
    accounts: [(AccountInfo<'info>, bool, bool); N],
    program: AccountInfo<'info>,
    seeds: &[&[u8]],
) -> Result<()> {
    let metas = accounts
        .iter()
        .map(|(account, signer, writable)| AccountMeta {
            pubkey: *account.key,
            is_signer: *signer,
            is_writable: *writable,
        })
        .collect();
    let infos: Vec<_> = accounts
        .into_iter()
        .map(|(account, _, _)| account)
        .chain([program])
        .collect();
    invoke_signed(
        &Instruction {
            program_id: PREDICT,
            accounts: metas,
            data,
        },
        &infos,
        &[seeds],
    )?;
    Ok(())
}

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct OpenMarket<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(init, payer = creator, space = 8 + Rule::INIT_SPACE, seeds = [b"rule", market.key().as_ref()], bump)]
    pub rule: Account<'info, Rule>,
    #[account(mut, seeds = [b"authority", market.key().as_ref()], bump)]
    pub authority: SystemAccount<'info>,
    #[account(mut, seeds = [b"market", &market_id.to_le_bytes()], bump, seeds::program = PREDICT)]
    /// CHECK: Predict initializes this PDA in the CPI.
    pub market: UncheckedAccount<'info>,
    #[account(address = COLLATERAL)]
    /// CHECK: Fixed collateral mint for this build. Predict validates the mint.
    pub collateral_mint: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"yes_mint", market.key().as_ref()], bump, seeds::program = PREDICT)]
    /// CHECK: Predict initializes this mint PDA.
    pub yes_mint: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"no_mint", market.key().as_ref()], bump, seeds::program = PREDICT)]
    /// CHECK: Predict initializes this mint PDA.
    pub no_mint: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"vault", market.key().as_ref()], bump, seeds::program = PREDICT)]
    /// CHECK: Predict initializes this vault PDA.
    pub vault: UncheckedAccount<'info>,
    #[account(mut)]
    /// CHECK: Metaplex validates the YES metadata PDA against the YES mint.
    pub yes_metadata: UncheckedAccount<'info>,
    #[account(mut)]
    /// CHECK: Metaplex validates the NO metadata PDA against the NO mint.
    pub no_metadata: UncheckedAccount<'info>,
    #[account(address = pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"), executable)]
    /// CHECK: Fixed Metaplex program.
    pub metadata_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    #[account(address = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), executable)]
    /// CHECK: Fixed SPL Token program.
    pub token_program: UncheckedAccount<'info>,
    pub rent: Sysvar<'info, Rent>,
    pub oracle: PythAccounts<'info>,
    #[account(address = PREDICT, executable)]
    /// CHECK: Fixed Predict program.
    pub predict_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(mut)]
    pub submitter: Signer<'info>,
    #[account(mut, has_one = market, seeds = [b"rule", market.key().as_ref()], bump)]
    pub rule: Account<'info, Rule>,
    #[account(seeds = [b"authority", market.key().as_ref()], bump)]
    pub authority: SystemAccount<'info>,
    #[account(mut, owner = PREDICT)]
    /// CHECK: Checked against the rule, and Predict checks the market and authority in its CPI.
    pub market: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    pub oracle: PythAccounts<'info>,
    #[account(address = PREDICT, executable)]
    /// CHECK: Fixed Predict program.
    pub predict_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct PythAccounts<'info> {
    #[account(address = PYTH, executable)]
    /// CHECK: Fixed, executable Pyth Pro verifier.
    pub program: UncheckedAccount<'info>,
    #[account(address = PYTH_STORAGE, owner = PYTH)]
    /// CHECK: The verifier decodes its own canonical storage account.
    pub storage: UncheckedAccount<'info>,
    #[account(mut)]
    /// CHECK: The verifier checks this account against the treasury in its storage.
    pub treasury: UncheckedAccount<'info>,
    #[account(address = INSTRUCTIONS)]
    /// CHECK: Fixed instructions sysvar used by the verifier.
    pub instructions: UncheckedAccount<'info>,
}

#[account]
#[derive(InitSpace)]
pub struct Rule {
    pub market: Pubkey,
    pub opening_price: i64,
    pub opening_time: i64,
    pub expiry: i64,
    pub closing_price: i64,
    pub closing_time: i64,
    pub closing_proof_hash: [u8; 32],
    pub outcome: u8,
    pub oracle_program: Pubkey,
    pub feed_id: u32,
    pub channel: u8,
}

#[error_code]
pub enum SettlementError {
    #[msg("The opening price must be recent and cannot be in the future.")]
    OpeningTime,
    #[msg("The signed Pyth proof is malformed.")]
    InvalidProof,
    #[msg("This market requires the one-second SOL/USD Pyth feed.")]
    WrongFeed,
    #[msg("The price must be fresh and positive with exponent -8.")]
    InvalidPrice,
    #[msg("The market is still open.")]
    MarketOpen,
    #[msg("The proof must match the exact market expiry second.")]
    WrongProofTime,
    #[msg("This market has already settled.")]
    AlreadySettled,
    #[msg("The proof must use the Pyth verifier locked in the rule.")]
    WrongOracle,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settlement_requires_the_exact_second_and_breaks_ties_as_no() {
        assert!(settlement_side(100, 20, 21, 100_000_000).unwrap());
        assert!(!settlement_side(100, 20, 20, 100_000_000).unwrap());
        assert!(!settlement_side(100, 20, 19, 100_000_000).unwrap());
        assert!(settlement_side(100, 20, 21, 99_999_999).is_err());
        assert!(settlement_side(100, 20, 21, 101_000_000).is_err());
    }
}
