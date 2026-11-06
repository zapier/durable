import { defineConfig } from "tsup";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/runner/index.ts",
    "src/node/index.ts",
    "src/testing/index.ts",
    "src/cli/index.ts",
  ],
  format: ["cjs", "esm"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "node20",
  platform: "node",
  bundle: true,
  splitting: false,
  // Mark node builtins and peer deps as external.
  // - openapi-fetch must be external to avoid CJS/ESM interop issues
  // - fzstd must be external so the `await import("fzstd")` fallback in
  //   src/externalization/decompress.ts is genuinely lazy on the wire:
  //   bundling would inline the ~30 KB shim into every consumer regardless
  //   of native-zstd availability, defeating the bundle-size win.
  external: ["openapi-fetch", "fzstd", "@zapier/zapier-sdk"],
  tsconfig: "tsconfig.build.json",
});
