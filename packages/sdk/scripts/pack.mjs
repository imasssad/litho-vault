// Builds the SDK to JavaScript and packs it as litho-vault-sdk-<version>.tgz, the form other
// repositories vendor it in (Thanos Wallet keeps partner SDKs as .tgz files under vendor/).
//
//   npm run pack -w @litho-vault/sdk [-- <output directory>]   (default: packages/sdk/release)
//
// ethers is a peer dependency, so the app's own ethers 6 is used and bundled once.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(process.argv[2] ?? join(root, "release"));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", shell: process.platform === "win32" });

rmSync(join(root, "dist"), { recursive: true, force: true });
run("npx", ["tsc", "-p", "tsconfig.build.json"]);

// The sources import without extensions and import the token lists as JSON, which bundlers accept
// but Node's ESM loader (and tools that run on it, such as Vitest) does not. Make the build plain
// ESM: explicit .js extensions, and each JSON file as a small JS module.
function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}
const dist = join(root, "dist");
for (const file of walk(dist)) {
  if (file.endsWith(".json")) {
    writeFileSync(`${file}.js`, `export default ${readFileSync(file, "utf8").trim()};\n`);
    rmSync(file);
  }
}
for (const file of walk(dist).filter((f) => f.endsWith(".js") || f.endsWith(".d.ts"))) {
  const source = readFileSync(file, "utf8");
  const fixed = source.replace(/(from\s+|import\s*\(\s*)(["'])(\.{1,2}\/[^"']+)\2/g, (match, lead, quote, spec) => {
    if (spec.endsWith(".js")) return match;
    const target = resolve(dirname(file), spec);
    if (spec.endsWith(".json")) return `${lead}${quote}${spec}.js${quote}`;
    if (existsSync(`${target}.js`)) return `${lead}${quote}${spec}.js${quote}`;
    if (existsSync(join(target, "index.js"))) return `${lead}${quote}${spec}/index.js${quote}`;
    throw new Error(`${relative(root, file)}: cannot resolve ${spec}`);
  });
  if (fixed !== source) writeFileSync(file, fixed);
}

const stage = join(root, "release", ".stage");
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(join(root, "dist"), join(stage, "dist"), { recursive: true });
writeFileSync(
  join(stage, "package.json"),
  `${JSON.stringify(
    {
      name: pkg.name,
      version: pkg.version,
      description: pkg.description,
      license: pkg.license,
      repository: "https://github.com/imasssad/litho-vault",
      type: "module",
      sideEffects: false,
      main: "./dist/index.js",
      types: "./dist/index.d.ts",
      exports: {
        ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
        "./browser": { types: "./dist/browser.d.ts", default: "./dist/browser.js" },
      },
      files: ["dist"],
      peerDependencies: { ethers: "^6.13.0" },
    },
    null,
    2,
  )}\n`,
);
writeFileSync(
  join(stage, "README.md"),
  `# ${pkg.name} ${pkg.version}\n\n${pkg.description}.\n\nBuilt from https://github.com/imasssad/litho-vault (packages/sdk). Documentation: docs/ENGINEERING.md in that repository.\n`,
);

mkdirSync(out, { recursive: true });
const file = run("npm", ["pack", "--pack-destination", out], stage).trim().split("\n").pop();
rmSync(stage, { recursive: true, force: true });
const tgz = join(out, file);
const sha = createHash("sha256").update(readFileSync(tgz)).digest("hex");
console.log(`${tgz}\nsha256 ${sha}`);
