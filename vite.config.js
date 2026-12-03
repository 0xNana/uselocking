import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export const basePath = "/uselockin/";

export default defineConfig({
  base: basePath,
  resolve: { dedupe: ["@solana/web3.js"] },
  build: {
    target: "es2022",
    rollupOptions: {
      input: {
        landing: fileURLToPath(new URL("./index.html", import.meta.url)),
        app: fileURLToPath(new URL("./app/index.html", import.meta.url)),
      },
    },
  },
});
