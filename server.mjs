import { createReadStream, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, loadEnv } from "vite";
import { createApi } from "./api.mjs";
import { solanaNetwork } from "./network.mjs";
import { basePath } from "./vite.config.js";

const root = fileURLToPath(new URL(".", import.meta.url));
const production = process.argv.includes("--production");
const appPath = basePath + "app/";
const apiForMode = (mode) => {
  const env = loadEnv(mode, root, "");
  return createApi(
    basePath,
    process.env.PYTH_API_KEY || env.PYTH_API_KEY,
    solanaNetwork(process.env.VITE_SOLANA_NETWORK ?? env.VITE_SOLANA_NETWORK),
  );
};

if (production) {
  const api = apiForMode("production");
  const dist = fileURLToPath(new URL("./dist/", import.meta.url));
  if (!existsSync(dist + "index.html"))
    throw new Error("Build lockin before starting the production server.");
  const types = {
    css: "text/css; charset=utf-8",
    html: "text/html; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    png: "image/png",
  };
  const http = createHttpServer((request, response) => {
    async function serve() {
      const url = request.url ?? "";
      const path = url.split("?", 1)[0];
      if (path === "/") {
        response.writeHead(302, { Location: basePath + url.slice(1) });
        return response.end();
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { Allow: "GET, HEAD" });
        return response.end();
      }
      const relative = path.slice(basePath.length);
      const landing = path === basePath || path === basePath + "index.html";
      const query = url.slice(path.length);
      if (
        path === appPath.slice(0, -1) ||
        (landing && new URLSearchParams(query).has("market"))
      ) {
        response.writeHead(302, { Location: appPath + query });
        return response.end();
      }
      const app = path === appPath || path === appPath + "index.html";
      const asset =
        path.startsWith(basePath) &&
        /^assets\/[\w.-]+\.(css|js)$/.test(relative);
      const favicon = path === basePath + "favicon.png";
      if (!landing && !app && !asset && !favicon) {
        response.writeHead(404);
        return response.end("Not found");
      }
      const file =
        dist + (landing ? "index.html" : app ? "app/index.html" : relative);
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) {
        response.writeHead(404);
        return response.end("Not found");
      }
      response.writeHead(200, {
        "Content-Type": types[file.split(".").at(-1)],
        "Content-Length": info.size,
        "Cache-Control": asset
          ? "public, max-age=31536000, immutable"
          : "no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      if (request.method === "HEAD") return response.end();
      const stream = createReadStream(file);
      stream.on("error", () => response.destroy());
      stream.pipe(response);
    }
    api(request, response, serve).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  const host = process.env.HOST || "0.0.0.0";
  const port = Number(process.env.PORT || 5173);
  http.listen(port, host, () =>
    console.log("lockin listening on " + host + ":" + port + basePath),
  );
} else {
  const server = await createViteServer({
    root,
    plugins: [
      {
        name: "lockin-api",
        configureServer(vite) {
          const api = apiForMode(vite.config.mode);
          vite.middlewares.use((request, response, next) => {
            void api(request, response, next).catch(next);
          });
        },
      },
    ],
  });
  await server.listen();
  server.printUrls();
}
