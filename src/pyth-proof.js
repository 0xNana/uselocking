import { Buffer } from "buffer";
import {
  Ed25519Program,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  TransactionInstruction,
} from "@solana/web3.js";

export const pythProgram = new PublicKey(
  "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt",
);
export const pythStorage = new PublicKey(
  "3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL",
);
export const pythFeed = 6;
export const pythChannel = 4;

export function decodePythProof(encoded) {
  if (
    typeof encoded !== "string" ||
    !/^[A-Za-z0-9+/]{191}=$/.test(encoded.trim())
  ) {
    throw new Error(
      "Paste a base64 Pyth Pro SOL/USD proof with the three required price fields.",
    );
  }
  const proof = Buffer.from(encoded.trim(), "base64");
  if (
    proof.length !== 143 ||
    proof.readUInt32LE(0) !== 2_182_742_457 ||
    proof.readUInt16LE(100) !== 41
  ) {
    throw new Error("Pyth did not return the expected Solana proof format.");
  }
  return proof;
}

export function pythOracleKeys(treasury) {
  return [pythProgram, pythStorage, treasury, SYSVAR_INSTRUCTIONS_PUBKEY].map(
    (pubkey, index) => ({
      pubkey,
      isWritable: index === 2,
      isSigner: false,
    }),
  );
}

export function pythProofArgument(proof) {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(proof.length);
  return Buffer.concat([length, proof]);
}

export function verifyPythInstruction(proof, consumerIndex, envelopeOffset) {
  // The Ed25519 precompile reads the envelope from the consumer instruction.
  const data = Buffer.alloc(16);
  data[0] = 1;
  [
    envelopeOffset + 4,
    consumerIndex,
    envelopeOffset + 68,
    consumerIndex,
    envelopeOffset + 102,
    proof.readUInt16LE(100),
    consumerIndex,
  ].forEach((value, index) => data.writeUInt16LE(value, 2 + index * 2));
  return new TransactionInstruction({
    keys: [],
    programId: Ed25519Program.programId,
    data,
  });
}
