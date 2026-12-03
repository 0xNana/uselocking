export function solanaNetwork(value = "devnet") {
  if (value !== "devnet" && value !== "mainnet")
    throw new Error("VITE_SOLANA_NETWORK must be devnet or mainnet.");

  return value;
}
