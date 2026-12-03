# Lockin

**Five-minute SOL/USD prediction markets with on-chain settlement.** Trade YES if you think SOL will finish above its opening price, or NO if you think it will finish at or below it. Lockin records the market terms on Solana before trading starts. After expiry, any wallet can submit the signed Pyth price for the exact settlement second.

[Launch the app](https://uselockin-seven.vercel.app/app/) · [Explore a settled round](https://uselockin-seven.vercel.app/app/?market=7pM1ZtoUhGjq2evoBRuP9aD51faHBnV67BMykcUqp66U) · [Verify the settlement transaction](https://explorer.solana.com/tx/22c6K288WkXhgUKozyeR8seRZeo1tRQzwyBK2yJ3Qf3DX6KD1ELfU4LGWsmfmU1KT2HZM37PNa37v2e75JPWURxi?cluster=devnet)

The hosted app runs on **Solana devnet** and uses test funds.

[![Lockin landing page with a verified SOL/USD round](docs/images/lockin-landing.webp)](https://uselockin-seven.vercel.app/)

## Try the demo

1. Connect a Wallet Standard wallet set to devnet. Use the Predict faucet in the app to get test SOL and mUSDC.
2. Choose an open round or create one with 50 mUSDC in starting liquidity. Pick YES or NO and confirm your trade. The preview uses Predict’s current reserves and fees, and the transaction enforces your slippage limit.
3. After expiry, open **Settlement** and choose **Try wrong timestamp**. The adapter rejects the genuine Pyth update for an earlier second and the round stays pending.
4. Switch to a second wallet and choose **Submit matching proof**. The adapter verifies the update and resolves the market. Open the transaction in Solana Explorer.
5. From a wallet holding winning shares, choose **Claim payout**. Predict redeems those shares for mUSDC. Choose **Play again** to return to the next prediction.

[![Lockin trading app showing a settled YES round with the opening and closing prices](docs/images/lockin-trading.webp)](https://uselockin-seven.vercel.app/app/?market=7pM1ZtoUhGjq2evoBRuP9aD51faHBnV67BMykcUqp66U)

## How settlement works

- **Creation.** Lockin verifies the signed opening price and stores the Predict market, Pyth verifier, SOL/USD feed, one-second channel, opening threshold, and expiry in a program-derived account. The round lasts 301 seconds because Predict requires more than 300.
- **Verification.** Solana’s Ed25519 instruction verifies the signature, and the Pyth Pro verifier authenticates the message. The adapter checks the configured feed and channel, a positive price with the expected exponent, and an exact timestamp match. YES requires a closing price strictly above the threshold. A decline or tie resolves NO.
- **Resolution.** The market’s program-derived authority signs the Predict resolution instruction. Predict settlement and the proof snapshot are written in the same transaction. A missing or invalid proof leaves the round pending.

The adapter’s upgrade authority can change future program behavior. Predict and Pyth also have their own program upgrade policies. The adapter exposes no instruction to withdraw the creator share of Predict swap fees from its authority account. [Devnet adapter on Solana Explorer](https://explorer.solana.com/address/8FtnFHfXuo3wtiwXDuXuxxK2Bs3P5wFJktNVKWPEVgTm?cluster=devnet) · [Predict market interface](https://github.com/sparkfun-labs/pm-amm/blob/d5b407b6dbb83272e7dcd5b767270d5fd64786f1/doc/api-reference.md) · [Pyth verification on Solana](https://docs.pyth.network/pro/use-prices-on-blockchain/solana)

## Run locally

Install Node.js 24 or newer. Install Rust and the Solana CLI if you plan to build or test the on-chain program.

```sh
npm ci
cp -n .env.example .env
npm run dev
```

[Local landing page](http://localhost:5173/uselockin/) · [Local trading app](http://localhost:5173/uselockin/app/) · [Local API health](http://localhost:5173/uselockin/api/health)

| Variable | Purpose |
| --- | --- |
| `PYTH_API_KEY` | Server-only Pyth Pro credential for automatic proof fetching. The app also accepts pasted signed proofs. |
| `VITE_SOLANA_NETWORK` | Solana cluster. Defaults to `devnet`. |
| `VITE_PROGRAM_ID` | Settlement adapter address. Defaults to the hosted devnet adapter. |
| `VITE_RPC_URL` | Optional browser-facing RPC override for the selected cluster. |
| `VITE_PYTH_BUDGET_FIRST` | Defaults to `false` for the deployed devnet adapter. Use `true` after deploying a build that supports a preceding Compute Budget instruction. |

## Build and test

```sh
npm run build
npm run test:api
cargo test --workspace --locked
cargo build-sbf -- --locked
```

To reproduce the settlement and payout integration test, build the adapter, fetch the devnet program bytecode, and run the test against the included public Pyth proof fixtures.

```sh
solana --url devnet program dump GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y /tmp/uselockin-predict.so
solana --url devnet program dump metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s /tmp/uselockin-metaplex.so
solana --url devnet program dump pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt /tmp/lockin-pyth-pro.so
npm run test:cpi -- target/deploy/uselockin.so /tmp/uselockin-predict.so /tmp/uselockin-metaplex.so /tmp/lockin-pyth-pro.so
```

The integration test opens and trades a round, rejects direct creator resolution and invalid oracle proofs, settles from an unrelated wallet, and checks the trader’s payout balance.

## Project structure

| Path | Responsibility |
| --- | --- |
| [`programs/uselockin`](programs/uselockin) | Anchor program for market creation, price verification, and Predict settlement. |
| [`src`](src) | Vite frontend, wallet integration, market reads, and transactions. |
| [`api.mjs`](api.mjs) and [`api/lockin.mjs`](api/lockin.mjs) | Pyth proof endpoint, Predict devnet faucet, and Vercel API handler. |
| [`tests`](tests) | API and local Solana integration tests. |

## Deploy

The hosted build uses [`vercel.json`](vercel.json) to serve the landing page at `/`, the app at `/app/`, and the API under `/api/`. Add `PYTH_API_KEY` as a sensitive server-side production variable. The [production health endpoint](https://uselockin-seven.vercel.app/api/health) reports the Solana cluster and the oracle’s last response when available.

To host the Node build directly, run `npm ci`, `npm run build`, and `npm start`. This entry point serves the app under `/uselockin/` and reads `PORT` and `HOST` from the environment.

A separate on-chain deployment needs its own funded signer and matching program IDs in `declare_id!`, `Anchor.toml`, and `VITE_PROGRAM_ID`. The mainnet build uses `cargo build-sbf -- --locked --features mainnet`, `VITE_SOLANA_NETWORK=mainnet`, and a browser-compatible mainnet RPC with `getProgramAccounts`. It pins Circle’s Solana USDC mint and disables the devnet faucet and wrong-timestamp demo. Opening a round requires 50 USDC plus SOL for account rent and transaction fees.
