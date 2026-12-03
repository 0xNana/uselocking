import { Buffer } from "buffer";
import { PmAmmClient, CU, PROTOCOL_DAO, SWAP_FEE_BPS } from "@pm-amm/sdk";
import { solanaNetwork } from "../network.mjs";
import { estimateSwapOutput, i80f48ToNumber } from "@pm-amm/sdk/math";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  unpackAccount,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Connection,
  Ed25519Program,
  LAMPORTS_PER_SOL,
  PublicKey,
  SendTransactionError,
  SYSVAR_CLOCK_PUBKEY,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

import {
  decodePythProof,
  pythChannel,
  pythFeed,
  pythOracleKeys,
  pythProgram,
  pythProofArgument,
  pythStorage,
  verifyPythInstruction,
} from "./pyth-proof.js";

export const program = new PublicKey(
  import.meta.env.VITE_PROGRAM_ID ||
    "8FtnFHfXuo3wtiwXDuXuxxK2Bs3P5wFJktNVKWPEVgTm",
);
const predict = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
export const network = solanaNetwork(import.meta.env.VITE_SOLANA_NETWORK);
export const mainnet = network === "mainnet";
export const collateralName = mainnet ? "USDC" : "mUSDC";
export const openingLiquidity = 50;
// The adapter advances this much SOL for Predict's account creation,
// then refunds whatever remains. Rule rent and network fees are separate.
const openingRentAdvance = 0.05;
const mint = new PublicKey(
  mainnet
    ? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    : "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ",
);
const connection = new Connection(
  import.meta.env.VITE_RPC_URL ||
    (mainnet
      ? "https://api.mainnet-beta.solana.com"
      : "https://api.devnet.solana.com"),
  "confirmed",
);
const client = PmAmmClient.readOnly(connection, predict, mint);
let mainnetCheck;

async function checkNetwork() {
  if (!mainnet) return;

  mainnetCheck ??= connection
    .getGenesisHash()
    .then((hash) => {
      if (hash !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d")
        throw new Error("The configured RPC is not on Solana mainnet.");
    })
    .catch((error) => {
      mainnetCheck = undefined;
      throw error;
    });
  await mainnetCheck;
}
const commitment = "confirmed";
const budgetFirst = import.meta.env.VITE_PYTH_BUDGET_FIRST === "true";
const openDiscriminator = [116, 19, 123, 75, 217, 244, 69, 44];
const settleDiscriminator = [175, 42, 185, 87, 144, 131, 102, 212];
const ruleDiscriminator = Buffer.from([82, 10, 53, 40, 250, 61, 143, 130]);
const ruleSize = 150;

const key = (pubkey, isWritable = false, isSigner = false) => ({
  pubkey,
  isWritable,
  isSigner,
});
const pda = (kind, market) =>
  PublicKey.findProgramAddressSync(
    [Buffer.from(kind), market.toBuffer()],
    program,
  )[0];
export const explorer = (kind, id) =>
  "https://explorer.solana.com/" +
  kind +
  "/" +
  id +
  (mainnet ? "" : "?cluster=devnet");
const heavy = () =>
  ComputeBudgetProgram.setComputeUnitLimit({ units: CU.HEAVY });

const ata = (payer, tokenMint, owner = payer) =>
  createAssociatedTokenAccountIdempotentInstruction(
    payer,
    getAssociatedTokenAddressSync(tokenMint, owner, true),
    owner,
    tokenMint,
  );

export function toMicro(text) {
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(text.trim()))
    throw new Error("Use a positive amount with up to six decimal places.");
  const [whole, fraction = ""] = text.trim().split(".");
  const amount = Number(whole) * 1e6 + Number(fraction.padEnd(6, "0"));
  if (amount === 0) throw new Error("The amount must be greater than zero.");
  return amount;
}

export async function readMarketDirectory() {
  await checkNetwork();
  const accounts = await connection.getProgramAccounts(program, {
    commitment,
    dataSlice: { offset: 0, length: 113 },
    filters: [
      { dataSize: ruleSize },
      {
        memcmp: {
          offset: 0,
          bytes: ruleDiscriminator.toString("base64"),
          encoding: "base64",
        },
      },
    ],
  });
  return accounts
    .flatMap(({ pubkey, account }) => {
      const data = account.data;
      if (data.length !== 113 || !data.subarray(0, 8).equals(ruleDiscriminator))
        return [];
      const address = new PublicKey(data.subarray(8, 40));
      if (!pubkey.equals(pda("rule", address))) return [];
      return [
        {
          address,
          expiry: Number(data.readBigInt64LE(56)),
          opening: Number(data.readBigInt64LE(40)) / 1e8,
          closing: Number(data.readBigInt64LE(64)) / 1e8,
          outcome: data[112],
        },
      ];
    })
    .sort((a, b) => b.expiry - a.expiry);
}

export async function readMarket(address) {
  await checkNetwork();
  const ruleAddress = pda("rule", address);
  const [account, marketAccount] = await connection.getMultipleAccountsInfo([
    ruleAddress,
    address,
  ]);
  if (!account || !marketAccount)
    throw new Error(
      "No lockin rule and Predict market were found at that address.",
    );
  if (!marketAccount.owner.equals(predict))
    throw new Error("The market account is not owned by Predict.");
  const market = client.program.coder.accounts.decode(
    "market",
    marketAccount.data,
  );
  const d = account.data;
  if (
    !account.owner.equals(program) ||
    d.length !== ruleSize ||
    !d.subarray(0, 8).equals(ruleDiscriminator) ||
    !new PublicKey(d.subarray(8, 40)).equals(address) ||
    !market.authority.equals(pda("authority", address)) ||
    !market.collateralMint.equals(mint) ||
    !new PublicKey(d.subarray(113, 145)).equals(pythProgram) ||
    d.readUInt32LE(145) !== pythFeed ||
    d[149] !== pythChannel
  )
    throw new Error("The market rule or authority is invalid.");
  const expiry = Number(d.readBigInt64LE(56));
  const outcome = d[112];
  if (
    market.endTs.toNumber() !== expiry ||
    market.resolved !== Boolean(outcome) ||
    market.winningSide !== outcome
  ) {
    throw new Error(
      "The Predict market and its settlement rule disagree. Refresh to retry.",
    );
  }
  return {
    address,
    ruleAddress,
    expiry,
    outcome,
    start: market.startTs.toNumber(),
    openingTime: Number(d.readBigInt64LE(48)),
    opening: Number(d.readBigInt64LE(40)) / 1e8,
    closing: Number(d.readBigInt64LE(64)) / 1e8,
    proofTime: Number(d.readBigInt64LE(72)),
    proofHash: outcome ? d.subarray(80, 112).toString("hex") : undefined,
    pricing: {
      lZero: i80f48ToNumber(market.lZero),
      yes: i80f48ToNumber(market.reserveYes),
      no: i80f48ToNumber(market.reserveNo),
      accrualTime: market.lastAccrualTs.toNumber(),
    },
  };
}

export function estimateTrade(market, side, amount, now) {
  const { lZero, yes, no, accrualTime } = market.pricing;
  const remaining = market.expiry - now;
  const previous = market.expiry - accrualTime;
  if (market.outcome || remaining <= 0 || previous <= 0 || lZero <= 0) return 0;
  const scale = Math.min(1, Math.sqrt(remaining / previous));
  const fee = Number((BigInt(amount) * BigInt(SWAP_FEE_BPS)) / 10_000n);
  const { output } = estimateSwapOutput(
    yes * scale,
    no * scale,
    lZero * Math.sqrt(remaining),
    amount - fee,
    side,
  );
  return Number.isSafeInteger(Math.floor(output))
    ? Math.max(0, Math.floor(output))
    : 0;
}

function tokenBalance(address, account, expectedMint, wallet) {
  if (!account) return 0;
  const token = unpackAccount(address, account);
  if (!token.mint.equals(expectedMint) || !token.owner.equals(wallet))
    throw new Error("A token account did not match the connected wallet.");
  return Number(token.amount) / 1e6;
}

export async function portfolioPositions(markets, wallet) {
  const portfolio = new Map();
  for (let offset = 0; offset < markets.length; offset += 50) {
    const group = markets.slice(offset, offset + 50);
    const mints = group.flatMap((address) => [
      client.yesMint(address),
      client.noMint(address),
    ]);
    const accounts = mints.map((tokenMint) =>
      getAssociatedTokenAddressSync(tokenMint, wallet),
    );
    const balances = await connection.getMultipleAccountsInfo(accounts);
    group.forEach((address, index) => {
      const yes = index * 2;
      const no = yes + 1;
      const holding = [yes, no].map((i) =>
        tokenBalance(accounts[i], balances[i], mints[i], wallet),
      );
      portfolio.set(address.toBase58(), holding);
    });
  }
  return portfolio;
}

export async function positions(address, wallet) {
  const portfolio = await portfolioPositions([address], wallet);
  return portfolio.get(address.toBase58());
}

export async function walletBalance(wallet) {
  await checkNetwork();
  const collateral = getAssociatedTokenAddressSync(mint, wallet);
  const [sol, token] = await connection.getMultipleAccountsInfo([
    wallet,
    collateral,
  ]);
  return {
    sol: (sol?.lamports ?? 0) / LAMPORTS_PER_SOL,
    usdc: tokenBalance(collateral, token, mint, wallet),
  };
}

export function openingFundingIssue({ sol, usdc }) {
  if (usdc < openingLiquidity)
    return `Opening a round requires ${openingLiquidity} ${collateralName}. Your wallet has ${usdc.toLocaleString("en-US", { maximumFractionDigits: 6 })} ${collateralName}.`;
  if (sol < openingRentAdvance)
    return `Opening a round requires at least ${openingRentAdvance} ${mainnet ? "SOL" : "devnet SOL"} upfront, plus rule rent and transaction fees.`;
  return "";
}

export async function requestTestFunds(wallet) {
  if (mainnet) throw new Error("Test funds are available only on devnet.");
  const response = await fetch(import.meta.env.BASE_URL + "api/faucet", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ wallet: wallet.toBase58() }),
  });
  const result = await response.json();
  if (!response.ok)
    throw new Error(result.error || "The devnet faucet did not complete.");
  return result;
}

function transactionFailure(
  error,
  logs,
  stage,
  message,
  walletReordered = false,
) {
  const raw = typeof error === "string" ? error : JSON.stringify(error);
  const instruction =
    error?.InstructionError?.[0] ??
    raw.match(/Error processing Instruction (\d+)/i)?.[1];
  const failed = message.compiledInstructions[instruction];
  const programId = failed && message.staticAccountKeys[failed.programIdIndex];
  const anchor = logs?.find((line) => line.includes("Error Message:"));
  const detail = anchor?.split("Error Message: ")[1];
  const proofError = walletReordered
    ? "The wallet changed the order of the Pyth proof instructions. Try a devnet wallet that preserves their order."
    : programId?.equals(Ed25519Program.programId)
      ? "Solana could not verify the Pyth proof. Refresh the round and try again."
      : undefined;
  const failure = new Error(
    detail ??
      proofError ??
      raw.replace(/^Transaction simulation failed:\s*/i, ""),
  );
  failure.transactionDetails = [
    stage,
    raw,
    instruction === undefined ? "" : `Instruction index: ${instruction}`,
    programId ? `Program: ${programId.toBase58()}` : "",
    ...(logs ?? []),
  ]
    .filter(Boolean)
    .join("\n");
  return failure;
}

async function rpcFailure(error, stage, message) {
  const rpcError = error instanceof SendTransactionError ? error : error?.cause;
  if (!(rpcError instanceof SendTransactionError)) return error;
  const logs = await rpcError
    .getLogs(connection)
    .catch(() => rpcError.transactionError.logs);
  const description = rpcError.transactionError.message;
  const first = message.compiledInstructions[0];
  const firstProgram = first && message.staticAccountKeys[first.programIdIndex];
  const movedProof = Boolean(
    firstProgram?.equals(Ed25519Program.programId) &&
      /^Transaction simulation failed: Error processing Instruction 1: custom program error: 0x3\b/i.test(
        description,
      ) &&
      logs?.length &&
      logs.every((line) =>
        line.startsWith("Program " + ComputeBudgetProgram.programId.toBase58()),
      ),
  );
  return transactionFailure(description, logs, stage, message, movedProof);
}

function oracleTransaction(proof, consumer, envelopeOffset, units, ...tail) {
  const compute = ComputeBudgetProgram.setComputeUnitLimit({ units });
  const verify = verifyPythInstruction(proof, 2, envelopeOffset);
  return budgetFirst
    ? [compute, verify, consumer, ...tail]
    : [verify, compute, consumer, ...tail];
}

async function send(
  signer,
  ixs,
  {
    signers = [],
    expectedFailure = false,
    onSent = () => {},
    label = "Transaction",
  } = {},
) {
  await checkNetwork();
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash(commitment);
  const message = new TransactionMessage({
    payerKey: signer.publicKey,
    recentBlockhash: blockhash,
    instructions: ixs,
  });
  const tx = new VersionedTransaction(message.compileToV0Message());
  if (signers.length) tx.sign(signers);
  const { value } = await connection
    .simulateTransaction(tx, {
      commitment,
      sigVerify: false,
    })
    .catch(async (error) => {
      throw await rpcFailure(error, "Before wallet approval", tx.message);
    });
  const wrongTime = value.logs?.some((line) =>
    line.includes("Error Code: WrongProofTime"),
  );
  if (value.err && !(expectedFailure && wrongTime))
    throw transactionFailure(
      value.err,
      value.logs,
      "Before wallet approval",
      tx.message,
    );
  if (expectedFailure && !wrongTime)
    throw new Error(
      "The fetched update did not produce the expected wrong-time rejection.",
    );
  if (wrongTime)
    onSent(
      "Wrong timestamp rejected in simulation. Approve in your wallet to record the failed attempt on devnet.",
    );
  const signed = await signer.signTransaction(tx).catch(async (error) => {
    throw await rpcFailure(
      error,
      "During wallet approval. Instruction indices refer to the original transaction.",
      tx.message,
    );
  });
  const verifierIndex = ixs.findIndex((ix) =>
    ix.programId.equals(Ed25519Program.programId),
  );
  if (verifierIndex !== -1) {
    const programAt = (index) => {
      const instruction = signed.message.compiledInstructions[index];
      return (
        instruction &&
        signed.message.staticAccountKeys[instruction.programIdIndex]
      );
    };
    if (
      !programAt(verifierIndex)?.equals(Ed25519Program.programId) ||
      !programAt(2)?.equals(program)
    )
      throw transactionFailure(
        "The signed transaction moved the verifier or Lockin instruction.",
        [],
        "After wallet approval, before submission",
        signed.message,
        true,
      );
  }
  const signature = await connection
    .sendRawTransaction(signed.serialize(), {
      skipPreflight: expectedFailure,
      maxRetries: 3,
    })
    .catch(async (error) => {
      throw await rpcFailure(
        error,
        "RPC preflight after wallet approval",
        signed.message,
      );
    });
  onSent(label + " submitted", signature);
  const result = await connection.confirmTransaction(
    { signature, blockhash, lastValidBlockHeight },
    commitment,
  );
  if (result.value.err && expectedFailure) {
    const request = { commitment, maxSupportedTransactionVersion: 1 };
    let record = await connection.getTransaction(signature, request);
    for (let attempt = 0; !record && attempt < 3; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      record = await connection.getTransaction(signature, request);
    }
    if (
      record?.meta?.logMessages?.some((line) =>
        line.includes("Error Code: WrongProofTime"),
      )
    )
      return signature;
    throw new Error(
      "The attempt failed. Inspect the transaction to verify which instruction rejected it.",
    );
  }
  if (result.value.err) {
    const record = await connection.getTransaction(signature, {
      commitment,
      maxSupportedTransactionVersion: 1,
    });
    throw transactionFailure(
      result.value.err,
      record?.meta?.logMessages,
      "Confirmed on-chain failure",
      signed.message,
    );
  }
  if (expectedFailure)
    throw new Error(
      "The wrong-time transaction unexpectedly succeeded. Reload the market to inspect its state.",
    );
  return signature;
}

async function signedProof(timestamp) {
  const response = await fetch(
    import.meta.env.BASE_URL + "api/pyth/" + timestamp,
  );
  const result = await response.json();
  if (!response.ok)
    throw new Error(result.error || "Pyth has no signed proof for that time.");
  return decodePythProof(result.proof);
}

async function oracleKeys() {
  const config = await connection.getAccountInfo(pythStorage);
  if (!config?.owner.equals(pythProgram) || config.data.length < 72) {
    throw new Error(
      "Pyth Pro verifier configuration is unavailable on " + network + ".",
    );
  }
  return pythOracleKeys(new PublicKey(config.data.subarray(40, 72)));
}

export async function open(signer, onSent, pastedProof) {
  const fundingIssue = openingFundingIssue(
    await walletBalance(signer.publicKey),
  );
  if (fundingIssue) throw new Error(fundingIssue);
  const info = await connection.getAccountInfo(program);
  if (!info?.executable)
    throw new Error(
      "The Lockin adapter is not deployed at the configured " +
        network +
        " program address.",
    );
  const randomness = globalThis.crypto.getRandomValues(new Uint8Array(6));
  const id = Buffer.alloc(8);
  id.set(randomness);
  const marketId = id.readBigUInt64LE();
  const market = client.marketPda(marketId);
  const authority = pda("authority", market);
  let proof = pastedProof ? decodePythProof(pastedProof) : undefined;
  if (!proof) {
    const clock = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY);
    if (!clock || clock.data.length < 40)
      throw new Error("Could not read the Solana clock.");
    proof = await signedProof(Number(clock.data.readBigInt64LE(32)) - 3);
  }
  const oracle = await oracleKeys();
  const predictInit = await client.ix.initializeMarket({
    authority,
    marketId,
    endTs: 0,
    name: "SOL above opening price?",
    initialPriceBps: 5000,
    collateralMint: mint,
  });
  const openIx = new TransactionInstruction({
    programId: program,
    data: Buffer.concat([
      Buffer.from(openDiscriminator),
      id,
      pythProofArgument(proof),
    ]),
    keys: [
      key(signer.publicKey, true, true),
      key(pda("rule", market), true),
      ...predictInit.keys.map((meta) => ({ ...meta, isSigner: false })),
      ...oracle,
      key(predict),
    ],
  });
  const liquidity = await client.ix.depositLiquidity({
    signer: signer.publicKey,
    market,
    amount: openingLiquidity * 1_000_000,
    collateralMint: mint,
  });
  await send(signer, oracleTransaction(proof, openIx, 20, 750_000, liquidity), {
    onSent,
    label: "Market and liquidity",
  });
  return market;
}

export async function trade(signer, state, side, amount, minimum, onSent) {
  const owner = signer.publicKey;
  const market = state.address;
  const authority = pda("authority", market);
  const swap = await client.ix.swap({
    signer: owner,
    market,
    direction: side === "yes" ? "usdcToYes" : "usdcToNo",
    amountIn: amount,
    minOutput: minimum,
    creatorAuthority: authority,
    collateralMint: mint,
  });
  return send(
    signer,
    [
      heavy(),
      ata(owner, mint),
      ata(owner, client.yesMint(market)),
      ata(owner, client.noMint(market)),
      ata(owner, mint, PROTOCOL_DAO),
      ata(owner, mint, authority),
      swap,
    ],
    { onSent, label: side.toUpperCase() + " trade" },
  );
}

export async function settle(signer, state, wrong, onSent, pastedProof) {
  if (mainnet && wrong)
    throw new Error("The wrong-timestamp demo runs on devnet.");
  const proof = pastedProof
    ? decodePythProof(pastedProof)
    : await signedProof(wrong ? state.expiry - 20 : state.expiry);
  const ix = new TransactionInstruction({
    programId: program,
    data: Buffer.concat([
      Buffer.from(settleDiscriminator),
      pythProofArgument(proof),
    ]),
    keys: [
      key(signer.publicKey, true, true),
      key(state.ruleAddress, true),
      key(pda("authority", state.address)),
      key(state.address, true),
      key(SystemProgram.programId),
      ...(await oracleKeys()),
      key(predict),
    ],
  });
  return send(signer, oracleTransaction(proof, ix, 12, 350_000), {
    expectedFailure: wrong,
    label: wrong ? "Wrong-time attempt" : "Settlement",
    onSent,
  });
}

export async function claim(signer, state, onSent) {
  const owner = signer.publicKey;
  const market = state.address;
  const instruction = await client.ix.claimWinnings({
    signer: owner,
    market,
    amount: 0,
    collateralMint: mint,
  });
  return send(
    signer,
    [
      heavy(),
      ata(owner, mint),
      ata(owner, client.yesMint(market)),
      ata(owner, client.noMint(market)),
      instruction,
    ],
    { onSent, label: "Payout claim" },
  );
}
