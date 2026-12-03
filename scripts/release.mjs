#!/usr/bin/env node
// Release tooling used by the release workflows in .github/workflows. Run
// `node scripts/release.mjs help` for usage.
//
// This script has no npm dependencies, so workflows can run it right after
// checkout. It only needs `git`, plus `git-cliff`, `gh`, `npm` and `cargo` for
// the commands that use them.

import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { env, argv, exit } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as lib from "./release/lib.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FILES = {
  cargoToml: join(ROOT, "Cargo.toml"),
  cargoLock: join(ROOT, "Cargo.lock"),
  npmPackage: join(ROOT, "npm/weval/package.json"),
  npmLock: join(ROOT, "npm/weval/package-lock.json"),
  npmIndex: join(ROOT, "npm/weval/index.js"),
  changelog: join(ROOT, "CHANGELOG.md"),
  cliff: join(ROOT, "cliff.toml"),
};

const read = (path) => readFileSync(path, "utf8");
const edit = (path, fn) => writeFileSync(path, fn(read(path)));

function run(cmd, args, opts = {}) {
  console.error(`$ ${cmd} ${args.join(" ")}`);
  const res = spawnSync(cmd, args, { stdio: "inherit", cwd: ROOT, ...opts });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`${cmd} exited with status ${res.status}`);
}

function capture(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", ...opts }).trim();
}

// Like `capture`, but returns null instead of throwing when the command fails.
function tryCapture(cmd, args, opts = {}) {
  try {
    return capture(cmd, args, { stdio: ["ignore", "pipe", "ignore"], ...opts });
  } catch {
    return null;
  }
}

function requireEnv(name) {
  const value = env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

// Write step outputs (to $GITHUB_OUTPUT when running in Actions).
function setOutputs(outputs) {
  for (const [key, value] of Object.entries(outputs)) {
    const line = `${key}=${value ?? ""}`;
    if (line.includes("\n")) throw new Error(`Output ${key} contains a newline`);
    console.log(line);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${line}\n`);
  }
}

function summary(markdown) {
  console.log(markdown);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

function manifestVersions() {
  return {
    "Cargo.toml": lib.cargoTomlVersion(read(FILES.cargoToml)),
    "Cargo.lock": lib.cargoLockVersion(read(FILES.cargoLock)),
    "npm/weval/package.json": JSON.parse(read(FILES.npmPackage)).version,
    "npm/weval/package-lock.json": JSON.parse(read(FILES.npmLock)).version,
    "npm/weval/index.js": lib.versionFromTag(lib.npmIndexTag(read(FILES.npmIndex))),
  };
}

// Check that every manifest agrees on the version and return it.
function verifyManifests(expected) {
  const versions = manifestVersions();
  const want = expected ?? versions["Cargo.toml"];
  const wrong = Object.entries(versions).filter(([, v]) => v !== want);
  if (wrong.length) {
    const list = wrong.map(([file, v]) => `${file} has ${v}`).join(", ");
    throw new Error(`Expected version ${want} everywhere, but ${list}`);
  }
  return want;
}

function ghRepo() {
  return requireEnv("GITHUB_REPOSITORY");
}

// ---- create-release-pr.yml ----

// Bump every manifest to <version>.
function bump([version]) {
  lib.parseVersion(version);
  const current = verifyManifests();
  if (lib.compareVersions(current, version) >= 0) {
    throw new Error(`Next version [${version}] must be after the current version [${current}]`);
  }
  const tag = `v${version}`;
  if (tryCapture("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`])) {
    throw new Error(`Tag [${tag}] already exists`);
  }

  edit(FILES.cargoToml, (t) => lib.setCargoTomlVersion(t, version));
  edit(FILES.cargoLock, (t) => lib.setCargoLockVersion(t, version));
  edit(FILES.npmPackage, (t) => lib.setPackageJsonVersion(t, version));
  edit(FILES.npmLock, (t) => lib.setPackageJsonVersion(t, version));
  edit(FILES.npmIndex, (t) => lib.setNpmIndexTag(t, tag));
  verifyManifests(version);

  setOutputs({
    "current-version": current,
    version,
    tag,
    branch: `${lib.RELEASE_BRANCH_PREFIX}${version}`,
    title: `${lib.RELEASE_TITLE_PREFIX}${version}`,
    "is-prerelease": String(lib.isPrerelease(version)),
  });
}

// Add a section for <version> to CHANGELOG.md, from the commits since the
// previous release.
function changelog([version]) {
  lib.parseVersion(version);
  const args = [
    "--config", FILES.cliff,
    "--unreleased",
    "--tag", `v${version}`,
    "--tag-pattern", lib.changelogTagPattern(version),
  ];

  // PRs are merged with merge commits, which cliff.toml turns into one entry
  // per PR, so leave out the individual commits merged in from PR branches.
  const tags = capture("git", ["tag", "--merged", "HEAD"]).split("\n");
  const previous = lib.previousReleaseTag(tags, version);
  if (previous) {
    const range = `${previous}..HEAD`;
    const firstParent = new Set(capture("git", ["rev-list", "--first-parent", range]).split("\n"));
    for (const sha of capture("git", ["rev-list", range]).split("\n")) {
      if (sha && !firstParent.has(sha)) args.push("--skip-commit", sha);
    }
  }
  args.push(...(existsSync(FILES.changelog) ? ["--prepend", FILES.changelog] : ["--output", FILES.changelog]));
  run("git-cliff", args);
  if (!lib.changelogSection(read(FILES.changelog), version)) {
    throw new Error(`git-cliff did not add a section for ${version} to CHANGELOG.md`);
  }
}

// ---- tag-release.yml ----

// Tag the checked out commit for the release a merged release PR (or a manual
// dispatch) asks for, then start release.yml on that tag.
//
// The tag is created with the workflow's GITHUB_TOKEN, and pushes made with
// that token never trigger workflows, so release.yml is dispatched explicitly.
// This avoids needing a personal access token just to chain the workflows.
function tag() {
  const repository = ghRepo();
  const meta = lib.tagRunMetadata({
    eventName: requireEnv("GITHUB_EVENT_NAME"),
    payload: JSON.parse(read(requireEnv("GITHUB_EVENT_PATH"))),
    repository,
  });
  if (!meta) {
    console.log("Not a merged release PR, nothing to do");
    return;
  }

  const { version } = meta;
  const tag = `v${version}`;
  verifyManifests(version);
  const sha = capture("git", ["rev-parse", "HEAD"]);
  if (meta.sha && meta.sha !== sha) {
    throw new Error(`Checked out ${sha}, but the release PR was merged as ${meta.sha}`);
  }

  const existing = tryCapture("gh", ["api", `repos/${repository}/git/ref/tags/${tag}`, "--jq", ".object.sha"]);
  if (existing === null) {
    run("gh", ["api", "--method", "POST", `repos/${repository}/git/refs`, "-f", `ref=refs/tags/${tag}`, "-f", `sha=${sha}`]);
  } else if (existing !== sha) {
    throw new Error(`Tag ${tag} already exists, but points at ${existing} rather than ${sha}`);
  } else {
    console.log(`Tag ${tag} already points at ${sha}`);
  }

  const workflow = env.RELEASE_WORKFLOW ?? "release.yml";
  run("gh", ["workflow", "run", workflow, "--repo", repository, "--ref", tag]);
  summary(`Tagged \`${sha}\` as \`${tag}\` and started \`${workflow}\` on it.`);
  setOutputs({ version, tag, sha });
}

// ---- release.yml ----

// Work out what this run of release.yml should do.
function meta() {
  const metadata = lib.releaseRunMetadata({
    eventName: requireEnv("GITHUB_EVENT_NAME"),
    refType: requireEnv("GITHUB_REF_TYPE"),
    refName: requireEnv("GITHUB_REF_NAME"),
    headRef: env.GITHUB_HEAD_REF,
    repository: ghRepo(),
    manifestVersion: verifyManifests(),
  });
  setOutputs(metadata);
}

function verify([version]) {
  console.log(`All manifests are at version ${verifyManifests(version)}`);
}

// Install the packed npm package into a scratch project and check that it
// downloads, verifies and runs the weval binary. Downloads are served from
// <dist-dir> (the binaries this workflow built) instead of GitHub releases,
// so this works before the release exists, and on forks.
async function testNpm([tarball, distDir]) {
  const version = verifyManifests();
  const tag = `v${version}`;
  const platform = {
    "linux x64": "x86_64-linux",
    "linux arm64": "aarch64-linux",
    "darwin x64": "x86_64-macos",
    "darwin arm64": "aarch64-macos",
    "win32 x64": "x86_64-windows",
  }[`${process.platform} ${process.arch}`];
  if (!platform) throw new Error(`No weval release for ${process.platform} ${process.arch}`);
  const project = mkdtempSync(join(tmpdir(), "weval-npm-test-"));
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "weval-npm-test", private: true, type: "module" }));
  run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", resolve(tarball)], { cwd: project });

  // The binaries are named after the tag they were built for: `dev` unless
  // this is a tagged build.
  const expectedUrl = `https://github.com/${lib.UPSTREAM_REPOSITORY}/releases/download/${tag}/${lib.releaseAssetName(tag, platform)}`;
  const requested = [];
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    if (String(url) !== expectedUrl) return new Response("not found", { status: 404 });
    const asset = [tag, "dev"].map((t) => join(distDir, lib.releaseAssetName(t, platform))).find(existsSync);
    if (!asset) throw new Error(`No ${platform} binary in ${distDir}`);
    return new Response(readFileSync(asset));
  };

  const entry = join(project, "node_modules", ...lib.NPM_PACKAGE.split("/"), "index.js");
  const { default: getWeval } = await import(pathToFileURL(entry));
  const exe = await getWeval();
  if (requested.join() !== expectedUrl) {
    throw new Error(`Expected the package to download ${expectedUrl}, but it requested ${requested.join(", ")}`);
  }
  const output = capture(exe, ["--version"]);
  if (!output.includes(version)) {
    throw new Error(`Expected \`weval --version\` to report ${version}, got [${output}]`);
  }
  console.log(`npm package ${lib.NPM_PACKAGE}@${version} installed and ran: ${output}`);
}

function releaseAssets(distDir, tag) {
  const files = lib.RELEASE_PLATFORMS.map((p) => join(distDir, lib.releaseAssetName(tag, p)));
  const missing = files.filter((f) => !existsSync(f));
  if (missing.length) throw new Error(`Missing release assets: ${missing.join(", ")}`);
  return files;
}

// Create (or, on a re-run, update) the GitHub release for this run.
function githubRelease([distDir]) {
  const repository = ghRepo();
  const kind = requireEnv("KIND");
  const tag = requireEnv("TAG");
  const gh = (...args) => run("gh", [...args, "--repo", repository]);

  if (kind === "dev") {
    const sha = requireEnv("GITHUB_SHA");
    const files = releaseAssets(distDir, "dev");
    if (tryCapture("gh", ["release", "view", "dev", "--repo", repository, "--json", "id"]) !== null) {
      gh("release", "delete", "dev", "--yes", "--cleanup-tag");
    }
    gh("release", "create", "dev", ...files, "--target", sha, "--prerelease", "--latest=false",
      "--title", "dev", "--notes", `Rolling build of \`main\` at ${sha}.`);
    return;
  }
  if (kind !== "release") throw new Error(`Unexpected run kind [${kind}]`);

  const version = lib.versionFromTag(tag);
  const files = releaseAssets(distDir, tag);
  if (tryCapture("gh", ["release", "view", tag, "--repo", repository, "--json", "id"]) !== null) {
    console.log(`Release ${tag} already exists, re-uploading assets`);
    gh("release", "upload", tag, ...files, "--clobber");
    return;
  }

  const notes = existsSync(FILES.changelog) ? lib.changelogSection(read(FILES.changelog), version) : null;
  const notesFile = join(mkdtempSync(join(tmpdir(), "weval-notes-")), "notes.md");
  writeFileSync(notesFile, notes ?? `Release ${tag}.\n`);

  // Only mark stable releases newer than the current latest as latest, so a
  // patch release for an older series doesn't take over.
  let latest = false;
  if (!lib.isPrerelease(version)) {
    const current = tryCapture("gh", ["release", "view", "--repo", repository, "--json", "tagName", "--jq", ".tagName"]);
    latest = !current || !/^v\d/.test(current) || lib.compareVersions(version, current.slice(1)) > 0;
  }
  gh("release", "create", tag, ...files, "--verify-tag", "--title", tag, "--notes-file", notesFile,
    `--prerelease=${lib.isPrerelease(version)}`, `--latest=${latest}`);
}

function publishNpm([tarball]) {
  const version = lib.versionFromTag(requireEnv("TAG"));
  const dryRun = requireEnv("DRY_RUN") === "true";
  const spec = `${lib.NPM_PACKAGE}@${version}`;
  if (tryCapture("npm", ["view", spec, "version"]) === version) {
    console.log(`${spec} is already published, skipping`);
    return;
  }
  const args = ["publish", resolve(tarball), "--access", "public", "--tag", lib.npmDistTag(version)];
  // Trusted publishing (OIDC) authenticates the real publish and attaches
  // provenance; a dry run has neither.
  args.push(...(dryRun ? ["--dry-run"] : ["--provenance"]));
  run("npm", args);
}

async function publishCrate() {
  const version = lib.versionFromTag(requireEnv("TAG"));
  const dryRun = requireEnv("DRY_RUN") === "true";
  verifyManifests(version);
  const res = await fetch(`https://crates.io/api/v1/crates/${lib.CRATE}/${version}`, {
    headers: { "User-Agent": `${lib.CRATE}-release-workflow (https://github.com/${lib.UPSTREAM_REPOSITORY})` },
  });
  if (res.ok) {
    console.log(`${lib.CRATE}@${version} is already published, skipping`);
    return;
  }
  if (res.status !== 404) throw new Error(`Unexpected crates.io response: ${res.status}`);
  // The crate was already packaged and verified (built) in the package-crate
  // job, from this same commit.
  run("cargo", ["publish", "--locked", "--no-verify", ...(dryRun ? ["--dry-run"] : [])]);
}

const COMMANDS = {
  bump: [bump, "<version>", "Bump all manifests to <version>"],
  changelog: [changelog, "<version>", "Add the <version> section to CHANGELOG.md (needs git-cliff)"],
  tag: [tag, "", "Tag the release from a merged release PR and start release.yml (needs gh)"],
  meta: [meta, "", "Print release.yml metadata for this workflow run"],
  verify: [verify, "[version]", "Check that all manifests agree on the version"],
  "test-npm": [testNpm, "<tarball> <dist-dir>", "Smoke test the packed npm package against built binaries"],
  "github-release": [githubRelease, "<dist-dir>", "Create or update the GitHub release (needs gh)"],
  "publish-npm": [publishNpm, "<tarball>", "Publish the npm package unless already published"],
  "publish-crate": [publishCrate, "", "Publish the crate unless already published"],
};

const [command, ...args] = argv.slice(2);
if (!COMMANDS[command]) {
  console.log("Usage: node scripts/release.mjs <command>\n");
  for (const [name, [, usage, help]] of Object.entries(COMMANDS)) {
    console.log(`  ${`${name} ${usage}`.padEnd(36)} ${help}`);
  }
  exit(command && command !== "help" ? 1 : 0);
}
try {
  await COMMANDS[command][0](args);
} catch (e) {
  console.error(env.GITHUB_ACTIONS ? `::error::${e.message}` : `error: ${e.message}`);
  exit(1);
}
