import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { createApi } from "../api.mjs";

const base = "/uselockin/";
const wallet = "4NmcrQN3k4FekCM7ir4sENY3DVy4eyJTVa2DHHdXUUj5";
const signature =
  "PktqkP4Ry6pwq5ov2Z7Hcorc6m8pkdKkUV6LMsBULfVYGM68Xb7EL3XeBDLSVdU898CemmF6vfjaeSvDMgviUUA";

async function call(
  api,
  route,
  method = "GET",
  body = "",
  contentType = "application/json",
) {
  const request = Object.assign(Readable.from([body]), {
    method,
    url: base + "api/" + route,
    headers: { "content-type": contentType },
  });
  const result = { headers: {} };
  const response = {
    setHeader(name, value) {
      result.headers[name] = value;
    },
    writeHead(status, headers) {
      Object.assign(result.headers, headers);
      result.status = status;
    },
    end(value) {
      result.body = JSON.parse(value);
    },
  };
  await api(request, response, () =>
    assert.fail("Request fell through the API"),
  );
  return result;
}

test("routes validate faucet inputs before contacting Predict", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://pm-amm-devnet.vercel.app/api/faucet");
    assert.deepEqual(JSON.parse(init.body), { wallet });
    return Response.json({ ok: true, amount: 1000, signature });
  });
  const api = createApi(base, "test-key");
  assert.equal((await call(api, "faucet")).status, 405);
  assert.equal(
    (await call(api, "faucet", "POST", "{}", "text/plain")).status,
    415,
  );
  assert.equal(
    (await call(api, "faucet", "POST", "x".repeat(300))).status,
    413,
  );
  assert.equal(
    (await call(api, "faucet", "POST", '{"wallet":"invalid"}')).status,
    400,
  );
  assert.equal(
    (await call(api, "faucet", "POST", JSON.stringify({ wallet: "1".repeat(33) })))
      .status,
    400,
  );
  assert.equal(upstream.mock.calls.length, 0);
  const receipt = await call(api, "faucet", "POST", JSON.stringify({ wallet }));
  assert.equal(receipt.status, 200);
  assert.equal(receipt.body.signature, signature);
  assert.equal(upstream.mock.calls.length, 1);
});

test("reports mainnet without offering devnet test funds", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch");
  const api = createApi(base, "test-key", "mainnet");
  assert.equal((await call(api, "health")).body.network, "mainnet");
  assert.equal(
    (await call(api, "faucet", "POST", JSON.stringify({ wallet }))).status,
    404,
  );
  assert.equal(upstream.mock.calls.length, 0);
});

test("coalesces compatible signed updates and reports upstream health without credentials", async (t) => {
  const proof = { solana: { encoding: "base64", data: "signed-proof" } };
  const expected = { proof: proof.solana.data };
  const upstream = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).host, "pyth-lazer.dourolabs.app");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body).priceFeedIds, [6]);
    assert.equal(init.headers.Authorization, "Bearer test-key");
    if (url.endsWith("/latest_price")) {
      return new Response("rate limit exceeded", {
        status: 429,
        headers: { "Retry-After": "20" },
      });
    }
    return Response.json(proof);
  });
  const api = createApi(base, "test-key");
  const timestamp = "pyth/1796200000";
  const result = await Promise.all([
    call(api, timestamp),
    call(api, timestamp),
  ]);
  assert.deepEqual(
    result.map((response) => response.body),
    [expected, expected],
  );
  assert.deepEqual((await call(api, timestamp)).body, expected);
  assert.equal(upstream.mock.calls.length, 1);
  const throttled = await call(api, "pyth/latest");
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers["Retry-After"], "20");
  const health = await call(api, "health");
  assert.equal(health.body.oracle.lastRequest.status, 429);
  assert.equal(JSON.stringify(health.body).includes("test-key"), false);
});
