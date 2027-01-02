/**
 * Packs the exchanges that backtests read from into dist/exchanges.mjs.
 *
 * ccxt is 88 MB on disk because it holds more than a hundred exchanges twice.
 * This CLI reads public candles, markets and funding from five of them, which is
 * 2 MB with everything they need. The list comes from the tape runner.
 */
import { readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const source = join(dirname(realpathSync(require.resolve("ccxt"))), "..", "js", "src");
const { TAPE_EXCHANGES } = await import(
  pathToFileURL(join(root, "vendor", "backtest-runner", "lib", "exchanges.mjs")).href
);

const { metafile } = await build({
  stdin: {
    contents: [
      ...TAPE_EXCHANGES.map(
        ({ ccxtId }) =>
          `export { default as ${ccxtId} } from ${JSON.stringify(join(source, `${ccxtId}.js`))};`
      ),
      `export { NetworkError } from ${JSON.stringify(join(source, "base", "errors.js"))};`,
    ].join("\n"),
    resolveDir: root,
  },
  outfile: join(root, "dist", "exchanges.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // Names stay readable, because ccxt and its errors use them.
  minifyWhitespace: true,
  minifySyntax: true,
  legalComments: "none",
  metafile: true,
  logLevel: "warning",
  // ws and its helpers are CommonJS and ask for Node modules with require().
  banner: {
    js: 'import { createRequire as createRequireForBundle } from "node:module"; const require = createRequireForBundle(import.meta.url);',
  },
  plugins: [
    {
      name: "without-order-signing",
      setup({ onResolve }) {
        // Loaded on demand for dYdX orders and the MEXC stream; neither is here.
        onResolve({ filter: /dydx-v4-client\/(registry|cosmos)|protobuf\/mexc/ }, () => ({
          path: "not-part-of-alphafox-cli",
          external: true,
        }));
        // Compiled helpers of ws, which works without them.
        onResolve({ filter: /^(bufferutil|utf-8-validate)$/ }, ({ path }) => ({
          path,
          external: true,
        }));
      },
    },
  ],
});

/** Folders of the packages that ended up in the file. */
const folders = new Set(
  Object.keys(metafile.inputs).flatMap(
    (path) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(path) ?? []
  )
);
const packages = [...folders]
  .map((folder) => {
    const directory = join(root, folder);
    const { name, version, license } = JSON.parse(
      readFileSync(join(directory, "package.json"), "utf8")
    );
    const text = readdirSync(directory).find((file) => /^licen[cs]e/i.test(file));
    if (!text) throw new Error(`${name} has no license file to ship`);
    return { name, version, license, text: readFileSync(join(directory, text), "utf8") };
  })
  .sort((left, right) => left.name.localeCompare(right.name));

// For the bill of materials, and because the licenses ask for their text.
writeFileSync(
  join(root, "dist", "exchanges.packages.json"),
  `${JSON.stringify(packages.map(({ name, version, license }) => ({ name, version, license })), null, 2)}\n`
);
writeFileSync(
  join(root, "dist", "exchanges.LICENSES.txt"),
  packages
    .map(({ name, version, license, text }) => `${name} ${version} (${license})\n\n${text.trim()}\n`)
    .join(`\n${"-".repeat(72)}\n\n`)
);
