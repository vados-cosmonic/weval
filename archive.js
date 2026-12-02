import { createWriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { pipeline } from "node:stream/promises";

import xz from "@napi-rs/lzma/xz";
import { unzipSync } from "fflate";
import tar from "tar-stream";

export async function extractBinary(buf, assetSuffix, exeName, destination) {
  if (assetSuffix === "tar.xz") {
    const archive = tar.extract();
    archive.end(await xz.decompress(buf));
    for await (const entry of archive) {
      const { type, name } = entry.header;
      if (type === "file" && basename(name) === exeName) {
        await pipeline(entry, createWriteStream(destination, { mode: 0o755 }));
        return;
      }
      entry.resume();
    }
  } else {
    const entries = unzipSync(buf, {
      filter: ({ name }) => basename(name) === exeName,
    });
    const [binary] = Object.values(entries);
    if (binary) {
      await writeFile(destination, binary, { mode: 0o755 });
      return;
    }
  }
  throw new Error(`Could not find ${exeName} inside the downloaded archive`);
}
