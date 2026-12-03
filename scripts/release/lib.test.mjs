// Run with `node --test scripts/release/`.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as lib from "./lib.mjs";

test("parseVersion accepts semver and rejects anything else", () => {
  assert.deepEqual(lib.parseVersion("1.2.3-rc.1"), { major: 1, minor: 2, patch: 3, prerelease: ["rc", "1"] });
  for (const bad of ["v1.2.3", "1.2", "01.2.3", "1.2.3;id", "1.2.3$(id)", "1.2.3\nx", "", undefined]) {
    assert.throws(() => lib.parseVersion(bad), /Invalid version/, String(bad));
  }
});

test("compareVersions follows semver precedence", () => {
  const ordered = [
    "0.5.1", "0.5.2-alpha", "0.5.2-alpha.1", "0.5.2-alpha.beta", "0.5.2-beta",
    "0.5.2-beta.2", "0.5.2-beta.11", "0.5.2-rc.1", "0.5.2", "0.6.0", "1.0.0",
  ];
  for (let i = 0; i < ordered.length - 1; i++) {
    assert.equal(lib.compareVersions(ordered[i], ordered[i + 1]), -1, `${ordered[i]} < ${ordered[i + 1]}`);
    assert.equal(lib.compareVersions(ordered[i + 1], ordered[i]), 1);
  }
  assert.equal(lib.compareVersions("1.0.0+build.1", "1.0.0"), 0);
});

test("npmDistTag keeps prereleases off latest", () => {
  assert.equal(lib.npmDistTag("0.6.0"), "latest");
  assert.equal(lib.npmDistTag("0.6.0-rc.0"), "rc");
  assert.equal(lib.npmDistTag("0.6.0-0"), "next");
});

test("versionFromTag", () => {
  assert.equal(lib.versionFromTag("v0.6.0-rc.0"), "0.6.0-rc.0");
  assert.throws(() => lib.versionFromTag("0.6.0"), /Invalid release tag/);
  assert.throws(() => lib.versionFromTag("dev"), /Invalid release tag/);
});

test("changelogTagPattern skips prereleases for stable releases", () => {
  const stable = new RegExp(lib.changelogTagPattern("0.6.0"));
  const pre = new RegExp(lib.changelogTagPattern("0.6.0-rc.1"));
  assert.ok(stable.test("v0.5.1") && !stable.test("v0.6.0-rc.0") && !stable.test("dev"));
  assert.ok(pre.test("v0.5.1") && pre.test("v0.6.0-rc.0") && !pre.test("dev"));
});

test("previousReleaseTag", () => {
  const tags = ["dev", "v0.4.1", "v0.5.0", "v0.5.1", "v0.6.0-rc.0", "v0.6.0-rc.1", "v0.10.0", "junk"];
  assert.equal(lib.previousReleaseTag(tags, "0.6.0"), "v0.5.1");
  assert.equal(lib.previousReleaseTag(tags, "0.6.0-rc.2"), "v0.6.0-rc.1");
  assert.equal(lib.previousReleaseTag(tags, "0.6.0-rc.0"), "v0.5.1");
  assert.equal(lib.previousReleaseTag(tags, "0.11.0"), "v0.10.0");
  assert.equal(lib.previousReleaseTag(["dev"], "0.1.0"), null);
});

const CARGO_TOML = `[package]
name = "weval"
description = "x"
version = "0.5.1"

[dependencies]
waffle = { version = "0.2.0" }
`;

const CARGO_LOCK = `[[package]]
name = "wast"
version = "0.5.1"

[[package]]
name = "weval"
version = "0.5.1"
dependencies = [
 "anyhow",
]

[[package]]
name = "weval-extra"
version = "0.5.1"
`;

test("Cargo.toml and Cargo.lock edits only touch weval's version", () => {
  assert.equal(lib.cargoTomlVersion(CARGO_TOML), "0.5.1");
  const toml = lib.setCargoTomlVersion(CARGO_TOML, "0.6.0");
  assert.equal(toml, CARGO_TOML.replace('version = "0.5.1"', 'version = "0.6.0"'));

  const lock = lib.setCargoLockVersion(CARGO_LOCK, "0.6.0");
  assert.equal(lib.cargoLockVersion(lock), "0.6.0");
  assert.equal(lock.match(/version = "0.5.1"/g).length, 2);
});

test("npm edits", () => {
  const index = 'import x from "y";\n\nconst TAG = "v0.5.1";\n';
  assert.equal(lib.npmIndexTag(index), "v0.5.1");
  assert.equal(lib.setNpmIndexTag(index, "v0.6.0"), index.replace("v0.5.1", "v0.6.0"));
  assert.throws(() => lib.setNpmIndexTag("const TAG = 'v1';\n", "v2"), /Expected exactly one/);

  const lock = JSON.stringify(
    { name: "p", version: "0.5.1", packages: { "": { version: "0.5.1" }, "node_modules/x": { version: "0.5.1" } } },
    null,
    2,
  ) + "\n";
  const bumped = JSON.parse(lib.setPackageJsonVersion(lock, "0.6.0"));
  assert.equal(bumped.version, "0.6.0");
  assert.equal(bumped.packages[""].version, "0.6.0");
  assert.equal(bumped.packages["node_modules/x"].version, "0.5.1");
  assert.ok(lib.setPackageJsonVersion(lock, "0.6.0").endsWith("}\n"));
});

const run = (overrides) =>
  lib.releaseRunMetadata({
    eventName: "push",
    refType: "branch",
    refName: "main",
    headRef: "",
    repository: lib.UPSTREAM_REPOSITORY,
    manifestVersion: "0.6.0",
    ...overrides,
  });

test("releaseRunMetadata: tags are releases, published only upstream", () => {
  const upstream = run({ refType: "tag", refName: "v0.6.0" });
  assert.equal(upstream.kind, "release");
  assert.equal(upstream.tag, "v0.6.0");
  assert.equal(upstream["run-publish"], "true");
  assert.equal(upstream["dry-run"], "false");

  const viaDispatch = run({ eventName: "workflow_dispatch", refType: "tag", refName: "v0.6.0" });
  assert.equal(viaDispatch.kind, "release");

  const fork = run({ refType: "tag", refName: "v0.6.0", repository: "someone/weval" });
  assert.equal(fork["dry-run"], "true");

  assert.throws(() => run({ refType: "tag", refName: "v0.6.1" }), /does not match/);
  assert.throws(() => run({ refType: "tag", refName: "dev" }), /Invalid release tag/);
});

test("releaseRunMetadata: main is dev, PRs are checks", () => {
  const dev = run({});
  assert.equal(dev.kind, "dev");
  assert.equal(dev.tag, "dev");
  assert.equal(dev["run-publish"], "false");

  const pr = run({ eventName: "pull_request", refName: "12/merge", headRef: "feature" });
  assert.equal(pr.kind, "check");
  assert.equal(pr["run-publish"], "false");

  const prep = run({ eventName: "pull_request", refName: "12/merge", headRef: "prep-release-v0.6.0" });
  assert.equal(prep.kind, "check");
  assert.equal(prep["run-publish"], "true");
  assert.equal(prep["dry-run"], "true");

  const stalePrep = run({ eventName: "pull_request", refName: "12/merge", headRef: "prep-release-v0.5.0" });
  assert.equal(stalePrep["run-publish"], "false");

  const dispatchedPrep = run({ eventName: "workflow_dispatch", refName: "prep-release-v0.6.0" });
  assert.equal(dispatchedPrep["run-publish"], "true");
});

const REPO = "bytecodealliance/weval";
const prEvent = (pr) => ({
  eventName: "pull_request",
  repository: REPO,
  payload: {
    repository: { default_branch: "main" },
    pull_request: {
      merged: true,
      title: "release: weval v0.6.0",
      merge_commit_sha: "abc123",
      head: { ref: "prep-release-v0.6.0", repo: { full_name: REPO } },
      base: { ref: "main" },
      ...pr,
    },
  },
});

test("tagRunMetadata accepts merged release PRs", () => {
  assert.deepEqual(lib.tagRunMetadata(prEvent({})), { version: "0.6.0", sha: "abc123" });
});

test("tagRunMetadata ignores other PRs", () => {
  assert.equal(lib.tagRunMetadata(prEvent({ merged: false })), null);
  assert.equal(lib.tagRunMetadata(prEvent({ title: "fix: a bug" })), null);
});

test("tagRunMetadata rejects suspicious release PRs", () => {
  for (const [pr, error] of [
    [{ title: "release: weval v0.6.0;id" }, /Invalid version/],
    [{ title: "release: weval v0.6.0$(id)" }, /Invalid version/],
    [{ head: { ref: "prep-release-v0.6.1", repo: { full_name: REPO } } }, /does not match/],
    [{ head: { ref: "prep-release-v0.6.0", repo: { full_name: "fork/weval" } } }, /must come from/],
    [{ base: { ref: "old" } }, /must target main/],
  ]) {
    assert.throws(() => lib.tagRunMetadata(prEvent(pr)), error);
  }
});

test("tagRunMetadata handles manual dispatch", () => {
  const dispatch = (version) => ({ eventName: "workflow_dispatch", repository: REPO, payload: { inputs: { version } } });
  assert.deepEqual(lib.tagRunMetadata(dispatch("0.6.0")), { version: "0.6.0", sha: null });
  assert.throws(() => lib.tagRunMetadata(dispatch("v0.6.0")), /Invalid version/);
});

test("changelogSection extracts one release", () => {
  const changelog = `# Changelog

## [0.6.0] - 2026-12-03

### Features

* thing

## [0.6.0-rc.0] - 2026-12-01

* older
`;
  assert.equal(lib.changelogSection(changelog, "0.6.0"), "### Features\n\n* thing\n");
  assert.equal(lib.changelogSection(changelog, "0.6.0-rc.0"), "* older\n");
  assert.equal(lib.changelogSection(changelog, "0.7.0"), null);
});

test("releaseAssetName", () => {
  assert.equal(lib.releaseAssetName("v0.6.0", "x86_64-linux"), "weval-v0.6.0-x86_64-linux.tar.xz");
  assert.equal(lib.releaseAssetName("dev", "x86_64-mingw"), "weval-dev-x86_64-mingw.zip");
});
