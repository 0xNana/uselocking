import bs58 from "bs58";

const feed = 6;
const faucet = "https://pm-amm-devnet.vercel.app/api/faucet";

function json(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

async function requestFunds(request, response) {
  if (request.method !== "POST")
    return json(response, 405, { error: "Use POST." });
  if (
    request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
    "application/json"
  ) {
    return json(response, 415, { error: "Send a JSON wallet address." });
  }
  let body = "";
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    body += chunk.toString();
    if (body.length > 256) {
      request.resume();
      return json(response, 413, { error: "Wallet request is too large." });
    }
  }
  let wallet;
  try {
    const input = JSON.parse(body).wallet;
    if (
      typeof input !== "string" ||
      !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(input) ||
      bs58.decode(input).length !== 32
    ) {
      throw new Error("Invalid wallet");
    }
    wallet = input;
  } catch {
    return json(response, 400, {
      error: "Enter a valid Solana wallet address.",
    });
  }
  try {
    const upstream = await fetch(faucet, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ wallet }),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (upstream.status === 429) {
      const retry = upstream.headers.get("retry-after");
      if (retry) response.setHeader("Retry-After", retry);
      return json(response, 429, {
        error: "Predict is limiting faucet requests. Try later.",
      });
    }
    if (!upstream.ok) {
      return json(response, 502, {
        error: "Predict could not fund this wallet.",
      });
    }
    const receipt = await upstream.json();
    if (
      !receipt.ok ||
      !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(receipt.signature ?? "")
    ) {
      return json(response, 502, {
        error: "Predict did not return a funding receipt.",
      });
    }
    return json(response, 200, {
      signature: receipt.signature,
      amount: receipt.amount,
      sol: receipt.sol,
    });
  } catch {
    return json(response, 502, {
      error: "Could not reach the Predict faucet.",
    });
  }
}

export function createApi(base, pythKey, network = "devnet") {
  let lastOracleStatus;
  const cache = new Map();
  const inFlight = new Map();

  async function signedUpdate(timestamp) {
    try {
      const latest = timestamp === "latest";
      const url =
        "https://pyth-lazer.dourolabs.app/v1/" +
        (latest ? "latest_price" : "price");
      const upstream = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + pythKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          channel: "fixed_rate@1000ms",
          formats: ["solana"],
          properties: ["price", "exponent", "feedUpdateTimestamp"],
          priceFeedIds: [feed],
          jsonBinaryEncoding: "base64",
          parsed: true,
          ...(latest ? {} : { timestamp: Number(timestamp) * 1_000_000 }),
        }),
        redirect: "error",
        signal: AbortSignal.timeout(12000),
      });
      lastOracleStatus = {
        status: upstream.status,
        checkedAt: new Date().toISOString(),
      };
      if (upstream.status === 429) {
        return {
          status: 429,
          retry: upstream.headers.get("retry-after"),
          body: {
            error:
              "Pyth is rate-limiting updates. Try later or paste a signed proof.",
          },
        };
      }
      if (!upstream.ok) {
        return {
          status: upstream.status === 404 ? 404 : 502,
          body: {
            error:
              "Pyth returned HTTP " +
              upstream.status +
              " for this price update.",
          },
        };
      }
      const body = await upstream.json();
      if (body.solana?.encoding !== "base64" || !body.solana?.data?.length) {
        lastOracleStatus.status = 502;
        return {
          status: 502,
          body: { error: "Pyth did not return a signed update." },
        };
      }
      const result = { status: 200, body: { proof: body.solana.data } };
      const ttl = timestamp === "latest" ? 2000 : 3_600_000;
      if (cache.size >= 128) cache.delete(cache.keys().next().value);
      cache.set(timestamp, { result, expires: Date.now() + ttl });
      return result;
    } catch {
      lastOracleStatus = { status: 502, checkedAt: new Date().toISOString() };
      return {
        status: 502,
        body: { error: "Could not reach the Pyth price service." },
      };
    }
  }

  return async (request, response, next) => {
    const url = request.url ?? "";
    const path = url.split("?", 1)[0];
    if (path === base.slice(0, -1)) {
      response.writeHead(302, { Location: base + url.slice(path.length) });
      return response.end();
    }
    const prefix = base + "api/";
    if (!path.startsWith(prefix)) return next();
    const route = path.slice(prefix.length);
    if (route === "faucet" && network === "devnet")
      return requestFunds(request, response);
    if (route === "health") {
      if (request.method !== "GET")
        return json(response, 405, { error: "Use GET." });
      return json(response, 200, {
        status: "ok",
        network,
        oracle: {
          configured: Boolean(pythKey),
          lastRequest: lastOracleStatus ?? null,
        },
      });
    }
    if (!route.startsWith("pyth/"))
      return json(response, 404, { error: "API route not found." });
    const timestamp = route.slice(5);
    if (request.method !== "GET" || !/^(latest|[0-9]{10})$/.test(timestamp)) {
      return json(response, 400, {
        error: "Expected latest or a Unix timestamp in seconds.",
      });
    }
    if (!pythKey)
      return json(response, 503, {
        error:
          "A server-side Pyth API key is required to fetch signed updates.",
      });
    const cached = cache.get(timestamp);
    if (cached?.expires > Date.now())
      return json(response, 200, cached.result.body);
    if (cached) cache.delete(timestamp);
    if (!inFlight.has(timestamp)) {
      inFlight.set(
        timestamp,
        signedUpdate(timestamp).finally(() => inFlight.delete(timestamp)),
      );
    }
    const result = await inFlight.get(timestamp);
    if (result.retry) response.setHeader("Retry-After", result.retry);
    return json(response, result.status, result.body);
  };
}
