# lockin launch plan

Lockin is a place to trade and track short, rule-settled markets. SOL/USD is the first feed. The longer-term product lets market creators bring liquidity and audiences while traders reuse a wallet, position dashboard, and a public settlement record across rounds. The initial experience should let a new devnet user fund a wallet, choose a round, trade, inspect settlement, and claim a payout from a shared URL.

Predict owns trading and redemption. The adapter owns enforceable settlement. The product layer should read verifiable accounts, serve signed oracle data without exposing the API key, and make a pending proof visible. The launch version can run on one Node process and Solana RPC. A persistent indexer and a funded round operator belong after the live loop is proven. The public release depends on compatible signed oracle updates and an authorized hosting target.

## Work order

1. Serve the production build and API together under /uselockin/. Verify static routes, health and failure responses.
2. Put test funding in the wallet flow. Verify wallet validation, the funding response, and balance refresh.
3. Let users browse open, awaiting-proof and settled rounds. Deep links use validated market accounts. Show positions with outstanding tokens and claimable balances across rounds.
4. Capture real devnet evidence. Create a round, trade with separate wallets, settle and claim. Record Explorer signatures and the actual round state. Publish the verified build to the selected host.
5. Operate repeatable rounds with monitored oracle ingestion, funded liquidity, proof retention, and public usage metrics before broadening assets or market templates.

## Oracle launch decision

The Pyth Pro adapter uses the one-second SOL/USD channel and proves the exact expiry timestamp. The local test runs the deployed Pyth Pro and Predict bytecode against genuine signed quotes. It verifies that an invalid signature or a wrong timestamp leaves the market pending, then settles and claims with valid data. The live market and its Explorer receipts are the remaining release test.
