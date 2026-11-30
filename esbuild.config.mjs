import esbuild from "esbuild";
import fs from "fs";
import process from "process";

const prod = process.argv[2] === "production";

const buildOptions = {
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr"
  ],
  format: "cjs",
  target: "es2020",
  platform: "browser",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  outfile: "main.js",
  minify: prod
};

if (prod) {
  const result = await esbuild.build({
    ...buildOptions,
    write: false
  });
  for (const out of result.outputFiles) {
    fs.writeFileSync(out.path, out.contents);
  }
  process.exit(0);
} else {
  const context = await esbuild.context(buildOptions);
  await context.watch();
}
