import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import test from "node:test";

import xz from "@napi-rs/lzma/xz";
import { zipSync } from "fflate";
import tar from "tar-stream";

import { extractBinary } from "../archive.js";

const content = Buffer.from("release binary");

async function tarball() {
  const pack = tar.pack();
  pack.entry({ name: "release/README.md" }, "release notes");
  pack.entry({ name: "release/weval" }, content);
  pack.finalize();
  return xz.compress(await buffer(pack));
}

for (const [suffix, exeName, archive] of [
  ["tar.xz", "weval", tarball],
  ["zip", "weval.exe", () => zipSync({ "release/weval.exe": content })],
]) {
  test(`extracts the binary from a .${suffix} release`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "weval-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const dest = join(dir, exeName);
    const data = await archive();
    await extractBinary(data, suffix, exeName, dest);
    assert.deepEqual(await readFile(dest), content);
    if (process.platform !== "win32") assert.ok((await stat(dest)).mode & 0o100);
    await assert.rejects(
      extractBinary(data, suffix, "absent", join(dir, "absent")),
      /Could not find absent/,
    );
    assert.deepEqual(await readdir(dir), [exeName]);
  });
}
