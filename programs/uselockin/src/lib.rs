use anchor_lang::{
    prelude::*,
    solana_program::{
        instruction::{AccountMeta, Instruction},
        program::invoke_signed,
    },
    system_program::{self, Transfer},
};
use pyth_solana_receiver_sdk::price_update::{PriceUpdateV2, VerificationLevel};

declare_id!("5VLQMwduBqyRd83y12Fi3KZB27r6wAwZGFoCFXncmmDt");

const PREDICT: Pubkey = pubkey!("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const COLLATERAL: Pubkey = pubkey!("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const SOL_USD: [u8; 32] = [
    0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1c, 0x5d, 0x1e, 0x3e, 0x50, 0x6e, 0x2e, 0x3c,
    0x02, 0xa0, 0xa5, 0x97, 0xa1, 0x18, 0x0c, 0x5e, 0x5a, 0x4b, 0x89, 0x17, 0xb8, 0x80, 0xb5, 0x6d,
];
const INIT_PREDICT: [u8; 8] = [35, 35, 189, 193, 155, 48, 170, 203];
const RESOLVE_PREDICT: [u8; 8] = [155, 23, 80, 173, 46, 74, 23, 239];
const MARKET_NAME: &str = "SOL above opening price?";
const OPENING_MAX_AGE: i64 = 90;
const CREATION_RENT_BUDGET: u64 = 20_000_000;

#[program]
pub mod uselockin {
    use super::*;

    pub fn open_market(ctx: Context<OpenMarket>, market_id: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let opening = verified_price(&ctx.accounts.opening_update)?;
        require!(
            opening.publish_time <= now && opening.publish_time >= now - OPENING_MAX_AGE,
            SettlementError::OpeningTime
        );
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
            opening_time: opening.publish_time,
            expiry,
            closing_price: 0,
            closing_time: 0,
            closing_update: Pubkey::default(),
            outcome: 0,
        });
        Ok(())
    }

    pub fn settle(ctx: Context<Settle>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let rule = &mut ctx.accounts.rule;
        require!(rule.outcome == 0, SettlementError::AlreadySettled);
        require!(now >= rule.expiry, SettlementError::MarketOpen);
        let closing = verified_price(&ctx.accounts.closing_update)?;
        let yes = settlement_side(
            rule.expiry,
            now,
            rule.opening_price,
            closing.price,
            closing.prev_publish_time,
            closing.publish_time,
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
        rule.closing_time = closing.publish_time;
        rule.closing_update = ctx.accounts.closing_update.key();
        rule.outcome = if yes { 1 } else { 2 };
        Ok(())
    }
}

fn verified_price(
    update: &PriceUpdateV2,
) -> Result<&pyth_solana_receiver_sdk::price_update::PriceFeedMessage> {
    let message = &update.price_message;
    require!(
        update.verification_level == VerificationLevel::Full,
        SettlementError::PartialProof
    );
    require!(message.feed_id == SOL_USD, SettlementError::WrongFeed);
    require!(
        message.price > 0 && message.exponent == -8,
        SettlementError::InvalidPrice
    );
    Ok(message)
}

fn settlement_side(
    expiry: i64,
    now: i64,
    opening: i64,
    price: i64,
    previous: i64,
    published: i64,
) -> Result<bool> {
    // A freshness window alone gives callers a choice of several conflicting prices.
    require!(
        previous < expiry && published >= expiry && published <= now,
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
    /// CHECK: Fixed devnet mint. Predict validates SPL Mint ownership and data.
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
    pub opening_update: Box<Account<'info, PriceUpdateV2>>,
    #[account(address = PREDICT, executable)]
    /// CHECK: Fixed Predict program.
    pub predict_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(mut, has_one = market, seeds = [b"rule", market.key().as_ref()], bump)]
    pub rule: Account<'info, Rule>,
    #[account(seeds = [b"authority", market.key().as_ref()], bump)]
    pub authority: SystemAccount<'info>,
    #[account(mut, owner = PREDICT)]
    /// CHECK: Checked against the rule, and Predict checks the market and authority in its CPI.
    pub market: UncheckedAccount<'info>,
    pub closing_update: Box<Account<'info, PriceUpdateV2>>,
    #[account(address = PREDICT, executable)]
    /// CHECK: Fixed Predict program.
    pub predict_program: UncheckedAccount<'info>,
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
    pub closing_update: Pubkey,
    pub outcome: u8,
}

#[error_code]
pub enum SettlementError {
    #[msg("The opening price must be recent and cannot be in the future.")]
    OpeningTime,
    #[msg("The Pyth update needs full verification.")]
    PartialProof,
    #[msg("This market requires the SOL/USD Pyth feed.")]
    WrongFeed,
    #[msg("The price must be positive with exponent -8.")]
    InvalidPrice,
    #[msg("The market is still open.")]
    MarketOpen,
    #[msg("The proof must be the first SOL/USD update at or after expiry.")]
    WrongProofTime,
    #[msg("This market has already settled.")]
    AlreadySettled,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settlement_requires_the_first_update_and_breaks_ties_as_no() {
        assert!(settlement_side(100, 103, 20, 21, 99, 100).unwrap());
        assert!(!settlement_side(100, 103, 20, 20, 99, 102).unwrap());
        assert!(!settlement_side(100, 103, 20, 19, 99, 100).unwrap());
        assert!(settlement_side(100, 103, 20, 21, 98, 99).is_err());
        assert!(settlement_side(100, 103, 20, 21, 100, 101).is_err());
        assert!(settlement_side(100, 103, 20, 21, 99, 104).is_err());
    }
}
