import { readFileSync } from "node:fs";

const tag = process.env.RELEASE_TAG ?? "";
const channel = process.env.RELEASE_CHANNEL ?? "";
const stablePattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const betaPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-beta\.(0|[1-9]\d*)$/;
const alphaPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-alpha\.[1-9]\d*$/;
const releasePatterns = new Map([["stable", stablePattern], ["beta", betaPattern], ["alpha", alphaPattern]]);
const expectedPattern = releasePatterns.get(channel);

if (!expectedPattern || !expectedPattern.test(tag)) {
  throw new Error("The release tag does not match the requested channel's SemVer format.");
}

const expectedVersion = channel === "alpha" ? tag.slice(1).split("-alpha.")[0] : tag.slice(1);
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const cargoToml = readFileSync("src-tauri/Cargo.toml", "utf8");
const cargoLock = readFileSync("src-tauri/Cargo.lock", "utf8");
const cargoManifestVersion = cargoToml.match(/^\[package\][\s\S]*?^version\s*=\s*"([^"]+)"/m)?.[1];
const cargoLockVersion = cargoLock.match(/^\[\[package\]\]\r?\nname = "amv-studio-ai"\r?\nversion = "([^"]+)"/m)?.[1];

const versions = {
  "package.json": readJson("package.json").version,
  "package-lock.json": readJson("package-lock.json").packages?.[""]?.version,
  "src-tauri/tauri.conf.json": readJson("src-tauri/tauri.conf.json").version,
  "src-tauri/Cargo.toml": cargoManifestVersion,
  "src-tauri/Cargo.lock": cargoLockVersion,
};

const mismatches = Object.entries(versions)
  .filter(([, version]) => version !== expectedVersion)
  .map(([file, version]) => file + " has " + String(version));

if (mismatches.length > 0) {
  throw new Error(
    "Tag " + tag + " requires every app version to equal " + expectedVersion + ". " + mismatches.join("; "),
  );
}

console.log("Validated " + channel + " release " + tag + " against all five version files.");
