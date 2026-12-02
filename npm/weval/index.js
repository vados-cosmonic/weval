import { endianness } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, parse } from "node:path";
import { platform, arch } from "node:process";
import { mkdir, chmod } from "node:fs/promises";
import { createHash } from "node:crypto";
import { existsSync, createWriteStream, readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import * as tar from "tar";
import { unzipSync } from "fflate";
import xz from "@napi-rs/lzma/xz";

const __dirname = dirname(fileURLToPath(import.meta.url));

// The release to download and the SHA-256 of each platform's asset, written by
// update.js when the package version is bumped.
const { tag: TAG, sha256: SHA256 } = JSON.parse(
  readFileSync(join(__dirname, "release.json"), "utf8")
);

async function decompressArchive(buf, assetSuffix, exeDir, exeName) {
  if (assetSuffix === "tar.xz") {
    const tarBuf = await xz.decompress(buf);
    await pipeline(
      Readable.from(Buffer.from(tarBuf)),
      tar.extract({
        cwd: exeDir,
        strip: 1,
        filter: (filePath) => parse(filePath).base === exeName,
      })
    );
  } else {
    const entries = unzipSync(buf);
    const match = Object.entries(entries).find(
      ([name]) => parse(name).base === exeName
    );
    if (!match) {
      console.error(`Could not find ${exeName} inside the downloaded archive`);
      process.exit(1);
    }
    const [, content] = match;
    const exe = join(exeDir, exeName);
    await pipeline(Readable.from(Buffer.from(content)), createWriteStream(exe));
    await chmod(exe, 0o755);
  }
}

async function getWeval() {
  const knownPlatforms = {
    "win32 x64 LE": "x86_64-windows",
    "darwin arm64 LE": "aarch64-macos",
    "darwin x64 LE": "x86_64-macos",
    "linux x64 LE": "x86_64-linux",
    "linux arm64 LE": "aarch64-linux",
  };

  function getPlatformName() {
    let platformKey = `${platform} ${arch} ${endianness()}`;

    if (platformKey in knownPlatforms) {
      return knownPlatforms[platformKey];
    }
    throw new Error(
      `Unsupported platform: "${platformKey}". "weval does not have a precompiled binary for the platform/architecture you are using. You can open an issue on https://github.com/bytecodealliance/weval/issues to request for your platform/architecture to be included."`
    );
  }

  const platformName = getPlatformName();
  const assetSuffix = platform == "win32" ? "zip" : "tar.xz";
  const exeSuffix = platform == "win32" ? ".exe" : "";
  const exeName = `weval${exeSuffix}`;

  const exeDir = join(__dirname, platformName);
  const exe = join(exeDir, exeName);

  // If we already have the executable installed, then return it
  if (existsSync(exe)) {
    return exe;
  }

  await mkdir(exeDir, { recursive: true });
  const downloadUrl = `https://github.com/bytecodealliance/weval/releases/download/${TAG}/weval-${TAG}-${platformName}.${assetSuffix}`;
  let data = await fetch(downloadUrl);
  if (!data.ok) {
    console.error(`Error downloading ${downloadUrl}`);
    process.exit(1);
  }
  const buf = new Uint8Array(await data.arrayBuffer());

  const digest = createHash("sha256").update(buf).digest("hex");
  if (digest !== SHA256[platformName]) {
    throw new Error(
      `Checksum mismatch for ${downloadUrl}: expected ${SHA256[platformName]}, got ${digest}`
    );
  }

  await decompressArchive(buf, assetSuffix, exeDir, exeName);

  return exe;
}

export default getWeval;
