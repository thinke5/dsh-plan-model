import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: [
    {
      name: "host",
      entry: { index: "src/index.ts" },
      platform: "node",
      format: "esm",
      target: "es2024",
      outDir: "lib",
      fixedExtension: false,
      clean: true,
      dts: true,
      sourcemap: true,
    },
    {
      name: "client",
      entry: { client: "src/client.tsx" },
      platform: "neutral",
      format: "cjs",
      inputOptions: { platform: "browser" },
      target: "es2022",
      outDir: "lib",
      clean: false,
      dts: false,
      deps: { neverBundle: [/^react(\/.*)?$/] },
      outputOptions: {
        entryFileNames: "client.js",
        banner:
          'window.__ModuleLoader__.load({ id: "@thinke5/dsh-plan-model", factory: (require) => {',
        intro: "var module = { exports: {} }; var exports = module.exports;",
        footer: "return module.exports; } });",
      },
    },
  ],
});
