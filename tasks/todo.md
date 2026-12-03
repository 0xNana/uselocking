# lockin launch checklist

- [x] Production HTTP entry point serves the app and keeps oracle credentials server-side.
- [x] Wallet funding flow validates addresses and shows a Predict faucet receipt.
- [x] Round directory and portfolio support selection, pricing, proof inspection, and payouts.
- [x] Build, API smoke checks, browser checks, and Predict CPI test pass.
- [x] Fresh Pyth Pro adapter is deployed to devnet and verified against the local build.
- [ ] Live devnet proof, trade, settlement, and claim are verified in Explorer.
- [x] Public app is published to Vercel, with signed Pyth proof fetching verified on devnet.
- [ ] Repeatable rounds have an operator, liquidity budget, and oracle outage monitoring.
