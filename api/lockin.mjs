import { createApi } from "../api.mjs";
import { solanaNetwork } from "../network.mjs";

const api = createApi(
  "/",
  process.env.PYTH_API_KEY,
  solanaNetwork(process.env.VITE_SOLANA_NETWORK),
);

export default function handler(request, response) {
  const route = request.query?.route;
  if (typeof route === "string") request.url = "/api/" + route;
  return api(request, response, () => response.writeHead(404).end());
}
