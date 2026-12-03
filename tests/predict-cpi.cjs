const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { LiteSVM, FailedTransactionMetadata } = require("litesvm");
const { getTransactionDecoder } = require("@solana/kit");

const [adapterBinary, predictBinary, metaplexBinary, pythBinary] =
  process.argv.slice(2);
if (!adapterBinary || !predictBinary || !metaplexBinary || !pythBinary) {
  throw new Error(
    "Pass the adapter, Predict, Metaplex, and Pyth Pro .so paths in that order.",
  );
}

const { PmAmmClient, PROTOCOL_DAO } = require("@pm-amm/sdk");
const {
  AccountLayout,
  MintLayout,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction: createAta,
} = require("@solana/spl-token");
const {
  Keypair,
  PublicKey,
  Connection,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  ComputeBudgetProgram,
  SystemProgram,
  Ed25519Program,
} = require("@solana/web3.js");

const program = new PublicKey(
  process.env.VITE_PROGRAM_ID || "8FtnFHfXuo3wtiwXDuXuxxK2Bs3P5wFJktNVKWPEVgTm",
);
const predict = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const metadata = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const mint = new PublicKey(
  process.env.VITE_SOLANA_NETWORK === "mainnet"
    ? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    : "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ",
);
// Public Pyth signed data and public devnet verifier accounts captured together.
const fixture = JSON.parse(
  readFileSync(require.resolve("./fixtures/pyth-pro.json"), "utf8"),
);
const start = BigInt(fixture.opening);
const expiry = BigInt(fixture.expiry);
const svm = new LiteSVM().withSigverify(true).withPrecompiles();
const creator = Keypair.generate();
const trader = Keypair.generate();
const resolver = Keypair.generate();
const client = PmAmmClient.readOnly(
  new Connection("http://localhost:8899"),
  predict,
  mint,
);
const id = 974411;
const market = client.marketPda(id);
const marketPda = (seed) =>
  PublicKey.findProgramAddressSync(
    [Buffer.from(seed), market.toBuffer()],
    program,
  )[0];
const authority = marketPda("authority");
const rule = marketPda("rule");
const meta = (pubkey, isWritable = false, isSigner = false) => ({
  pubkey,
  isWritable,
  isSigner,
});
const disc = (name) =>
  createHash("sha256").update(name).digest().subarray(0, 8);
const ata = (owner, m) => getAssociatedTokenAddressSync(m, owner, true);
const ensureAta = (payer, m, owner = payer) =>
  createAta(payer, ata(owner, m), owner, m);
const cu = ComputeBudgetProgram.setComputeUnitLimit({ units: 750000 });

function writeAccount(address, owner, data, lamports = 10_000_000n) {
  svm.setAccount({
    address: address.toBase58(),
    programAddress: owner.toBase58(),
    data,
    executable: false,
    lamports,
    space: BigInt(data.length),
  });
}

function setClock(unixTimestamp) {
  const clock = svm.getClock();
  clock.unixTimestamp = unixTimestamp;
  svm.setClock(clock);
}

function runTransaction(sender, ixs, rejection, name) {
  const message = new TransactionMessage({
    payerKey: sender.publicKey,
    recentBlockhash: svm.latestBlockhash(),
    instructions:
      ixs[0].programId.equals(Ed25519Program.programId) ||
      ixs[0].programId.equals(ComputeBudgetProgram.programId)
        ? ixs
        : [cu, ...ixs],
  });
  const tx = new VersionedTransaction(message.compileToV0Message());
  tx.sign([sender]);
  assert(
    tx.serialize().length <= 1232,
    "Transaction exceeds Solana packet size",
  );
  const result = svm.sendTransaction(
    getTransactionDecoder().decode(tx.serialize()),
  );
  if (rejection) {
    assert(
      result instanceof FailedTransactionMetadata,
      "Expected rejection: " + rejection,
    );
    if (typeof rejection === "string")
      assert(
        result
          .meta()
          .logs()
          .some((line) => line.includes(rejection)),
        result.meta().logs().join("\n"),
      );
  } else {
    assert(
      !(result instanceof FailedTransactionMetadata),
      result.meta?.().logs().join("\n"),
    );
  }
  console.log(name, rejection ? "rejected as expected" : "passed");
}

function decodeMarket() {
  return client.program.coder.accounts.decode(
    "market",
    Buffer.from(svm.getAccount(market.toBase58()).data),
  );
}

async function run() {
  const {
    decodePythProof,
    pythProgram,
    pythStorage,
    pythOracleKeys,
    pythProofArgument,
    verifyPythInstruction,
  } = await import("../src/pyth-proof.js");
  svm.addProgramFromFile(pythProgram.toBase58(), pythBinary);
  const storage = Buffer.from(fixture.accounts[0].data, "base64");
  const treasury = new PublicKey(storage.subarray(40, 72));
  [pythStorage, treasury].forEach((address, index) => {
    const snapshot = fixture.accounts[index];
    writeAccount(
      address,
      new PublicKey(snapshot.owner),
      Buffer.from(snapshot.data, "base64"),
      BigInt(snapshot.lamports),
    );
  });
  const oracle = pythOracleKeys(treasury);
  const [opening, wrong, closing] = fixture.proofs.map(decodePythProof);
  const winner =
    closing.readBigInt64LE(122) > opening.readBigInt64LE(122) ? 1 : 2;
  svm.addProgramFromFile(program.toBase58(), adapterBinary);
  svm.addProgramFromFile(predict.toBase58(), predictBinary);
  svm.addProgramFromFile(metadata.toBase58(), metaplexBinary);
  for (const keypair of [creator, trader, resolver])
    svm.airdrop(keypair.publicKey.toBase58(), 1_000_000_000n);
  setClock(start);
  const mintData = Buffer.alloc(MintLayout.span);
  MintLayout.encode(
    {
      mintAuthorityOption: 1,
      mintAuthority: creator.publicKey,
      supply: 2_000_000_000n,
      decimals: 6,
      isInitialized: true,
      freezeAuthorityOption: 0,
      freezeAuthority: PublicKey.default,
    },
    mintData,
  );
  writeAccount(mint, TOKEN_PROGRAM_ID, mintData);
  for (const owner of [creator.publicKey, trader.publicKey]) {
    const d = Buffer.alloc(AccountLayout.span);
    AccountLayout.encode(
      {
        mint,
        owner,
        amount: 1_000_000_000n,
        delegateOption: 0,
        delegate: PublicKey.default,
        state: 1,
        isNativeOption: 0,
        isNative: 0n,
        delegatedAmount: 0n,
        closeAuthorityOption: 0,
        closeAuthority: PublicKey.default,
      },
      d,
    );
    writeAccount(ata(owner, mint), TOKEN_PROGRAM_ID, d);
  }
  const predictInit = await client.ix.initializeMarket({
    authority,
    marketId: id,
    endTs: 0,
    name: "SOL above opening price?",
    initialPriceBps: 5000,
    collateralMint: mint,
  });
  const idData = Buffer.alloc(8);
  idData.writeBigUInt64LE(BigInt(id));
  const open = new TransactionInstruction({
    programId: program,
    data: Buffer.concat([
      disc("global:open_market"),
      idData,
      pythProofArgument(opening),
    ]),
    keys: [
      meta(creator.publicKey, true, true),
      meta(rule, true),
      ...predictInit.keys.map((m) => ({ ...m, isSigner: false })),
      ...oracle,
      meta(predict),
    ],
  });
  const lp = await client.ix.depositLiquidity({
    signer: creator.publicKey,
    market,
    amount: 50_000_000,
    collateralMint: mint,
  });
  const openingProofIx = verifyPythInstruction(opening, 2, 20);
  const openingInstructions =
    process.env.VITE_PYTH_BUDGET_FIRST === "true"
      ? [cu, openingProofIx, open, lp]
      : [openingProofIx, cu, open, lp];
  runTransaction(
    creator,
    openingInstructions,
    null,
    "Predict initialization CPI and liquidity",
  );
  const initial = decodeMarket();
  assert(initial.authority.equals(authority));
  assert.equal(BigInt(initial.endTs.toString()), expiry);
  const yes = client.yesMint(market);
  const no = client.noMint(market);
  const buy = await client.ix.swap({
    signer: trader.publicKey,
    market,
    direction: winner === 1 ? "usdcToYes" : "usdcToNo",
    amountIn: 5_000_000,
    minOutput: 1,
    creatorAuthority: authority,
    collateralMint: mint,
  });
  runTransaction(
    trader,
    [
      ensureAta(trader.publicKey, yes),
      ensureAta(trader.publicKey, no),
      ensureAta(trader.publicKey, mint, authority),
      ensureAta(trader.publicKey, mint, PROTOCOL_DAO),
      buy,
    ],
    null,
    "Predict trade",
  );
  setClock(expiry);
  const direct = await client.ix.resolveMarket({
    signer: creator.publicKey,
    market,
    side: "yes",
  });
  runTransaction(creator, [direct], "Unauthorized", "Creator resolution");
  const settle = (payer, proof, budgetFirst = false) => [
    ...(budgetFirst ? [cu] : []),
    verifyPythInstruction(proof, budgetFirst ? 2 : 1, 12),
    new TransactionInstruction({
      programId: program,
      data: Buffer.concat([disc("global:settle"), pythProofArgument(proof)]),
      keys: [
        meta(payer, true, true),
        meta(rule, true),
        meta(authority),
        meta(market, true),
        meta(SystemProgram.programId),
        ...oracle,
        meta(predict),
      ],
    }),
  ];
  runTransaction(
    trader,
    settle(trader.publicKey, wrong),
    "WrongProofTime",
    "Genuine proof for the wrong second",
  );
  assert.equal(decodeMarket().resolved, false);
  const tampered = Buffer.from(closing);
  tampered[122] ^= 1;
  runTransaction(
    trader,
    settle(trader.publicKey, tampered),
    true,
    "Tampered signed proof",
  );
  assert.equal(decodeMarket().resolved, false);
  runTransaction(
    resolver,
    settle(resolver.publicKey, closing, true),
    null,
    "Settlement by an unrelated wallet with compute budget first",
  );
  assert.equal(decodeMarket().winningSide, winner);
  const ruleBytes = Buffer.from(svm.getAccount(rule.toBase58()).data);
  assert.equal(ruleBytes.length, 150);
  assert(
    ruleBytes
      .subarray(80, 112)
      .equals(createHash("sha256").update(closing).digest()),
  );
  const collateral = ata(trader.publicKey, mint).toBase58();
  const before = Buffer.from(svm.getAccount(collateral).data).readBigUInt64LE(
    64,
  );
  const claim = await client.ix.claimWinnings({
    signer: trader.publicKey,
    market,
    collateralMint: mint,
  });
  runTransaction(trader, [claim], null, "Predict payout");
  const after = Buffer.from(svm.getAccount(collateral).data).readBigUInt64LE(
    64,
  );
  assert(after > before);
  console.log("Payout base units:", String(after - before));
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
