// Point the downloader at a weval release: run by `npm version <version>`.
//
// Writes release.json with the release tag and the SHA-256 of each platform's
// asset, as published by GitHub, so downloads can be verified.
import { writeFile } from "node:fs/promises";

const PLATFORMS = {
  "x86_64-windows": "zip",
  "aarch64-macos": "tar.xz",
  "x86_64-macos": "tar.xz",
  "x86_64-linux": "tar.xz",
  "aarch64-linux": "tar.xz",
};

const version = process.argv[2];
if (!version) {
  console.error("usage: node update.js <version>");
  process.exit(1);
}
const tag = `v${version}`;

const headers = { Accept: "application/vnd.github+json" };
if (process.env.GITHUB_TOKEN) {
  headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
}
const res = await fetch(
  `https://api.github.com/repos/bytecodealliance/weval/releases/tags/${tag}`,
  { headers }
);
if (!res.ok) {
  console.error(`Could not fetch release ${tag}: ${res.status} ${res.statusText}`);
  process.exit(1);
}
const { assets } = await res.json();

const sha256 = {};
for (const [platformName, suffix] of Object.entries(PLATFORMS)) {
  const name = `weval-${tag}-${platformName}.${suffix}`;
  const digest = assets.find((asset) => asset.name === name)?.digest;
  if (!digest?.startsWith("sha256:")) {
    console.error(`Release ${tag} has no SHA-256 digest for ${name}`);
    process.exit(1);
  }
  sha256[platformName] = digest.slice("sha256:".length);
}

await writeFile(
  new URL("./release.json", import.meta.url),
  JSON.stringify({ tag, sha256 }, null, 2) + "\n"
);
