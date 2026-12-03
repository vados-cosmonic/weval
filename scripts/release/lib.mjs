// Pure helpers for `scripts/release.mjs`. Nothing here does I/O, so it can be
// unit tested (see `lib.test.mjs`) separately from the workflows.

export const UPSTREAM_REPOSITORY = "bytecodealliance/weval";
export const NPM_PACKAGE = "@bytecodealliance/weval";
export const CRATE = "weval";
export const RELEASE_BRANCH_PREFIX = "prep-release-v";
export const RELEASE_TITLE_PREFIX = "release: weval v";

// Platforms whose binaries are attached to GitHub releases. Other builds (e.g.
// s390x) are only built to keep them compiling.
export const RELEASE_PLATFORMS = [
  "x86_64-linux",
  "aarch64-linux",
  "x86_64-macos",
  "aarch64-macos",
  "x86_64-windows",
  "x86_64-mingw",
];

export function releaseAssetName(tag, platform) {
  const ext = platform.endsWith("-windows") || platform.endsWith("-mingw") ? "zip" : "tar.xz";
  return `weval-${tag}-${platform}.${ext}`;
}

// ---- Semver ----

// https://semver.org/#is-there-a-suggested-regular-expression-regex-to-check-a-semver-string
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export function parseVersion(version) {
  const match = typeof version === "string" ? SEMVER.exec(version) : null;
  if (!match) {
    throw new Error(
      `Invalid version [${version}]: expected semver without a leading 'v' (ex. '0.1.0', '0.1.0-rc.0')`,
    );
  }
  const [, major, minor, patch, prerelease] = match;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: prerelease ? prerelease.split(".") : [],
  };
}

function compareIdentifiers(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Math.sign(Number(a) - Number(b));
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

// Semver precedence: returns <0, 0 or >0. Build metadata is ignored.
export function compareVersions(lhs, rhs) {
  const a = parseVersion(lhs);
  const b = parseVersion(rhs);
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return Math.sign(a[key] - b[key]);
  }
  if (!a.prerelease.length || !b.prerelease.length) {
    return Math.sign(b.prerelease.length - a.prerelease.length);
  }
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    if (a.prerelease[i] === undefined) return -1;
    if (b.prerelease[i] === undefined) return 1;
    const cmp = compareIdentifiers(a.prerelease[i], b.prerelease[i]);
    if (cmp) return cmp;
  }
  return 0;
}

export function isPrerelease(version) {
  return parseVersion(version).prerelease.length > 0;
}

// The npm dist-tag a version is published under. Prereleases go under their
// identifier (`1.0.0-rc.1` -> `rc`) so they never become `latest`.
export function npmDistTag(version) {
  const [id] = parseVersion(version).prerelease;
  if (id === undefined) return "latest";
  return /^[a-zA-Z][0-9a-zA-Z-]*$/.test(id) ? id : "next";
}

export function versionFromTag(tag) {
  if (typeof tag !== "string" || !tag.startsWith("v")) {
    throw new Error(`Invalid release tag [${tag}]: expected 'v<version>'`);
  }
  const version = tag.slice(1);
  parseVersion(version);
  return version;
}

// Tag pattern git-cliff uses to find the previous release. Stable releases
// skip prerelease tags, so their changelog covers the whole release cycle.
export function changelogTagPattern(version) {
  return isPrerelease(version)
    ? "^v[0-9]+\\.[0-9]+\\.[0-9]+(-.+)?$"
    : "^v[0-9]+\\.[0-9]+\\.[0-9]+$";
}

// The release a changelog for `version` starts from: the newest tag below it
// that matches `changelogTagPattern(version)`.
export function previousReleaseTag(tags, version) {
  const pattern = new RegExp(changelogTagPattern(version));
  return tags
    .filter((t) => pattern.test(t) && compareVersions(t.slice(1), version) < 0)
    .sort((a, b) => compareVersions(a.slice(1), b.slice(1)))
    .at(-1) ?? null;
}

// ---- Manifest edits ----

function replaceOnce(text, pattern, version, what) {
  let count = 0;
  const out = text.replace(pattern, (_, pre, _old, post) => {
    count++;
    return `${pre}${version}${post}`;
  });
  if (count !== 1) throw new Error(`Expected exactly one ${what}, found ${count}`);
  return out;
}

function capture(text, pattern, what) {
  const match = new RegExp(pattern.source, pattern.flags.replace("g", "")).exec(text);
  if (!match) throw new Error(`Could not find ${what}`);
  return match[2];
}

const CARGO_TOML = /^(\[package\][^[]*?^version\s*=\s*")([^"]+)(")/gm;
const CARGO_LOCK = /(\[\[package\]\]\nname = "weval"\nversion = ")([^"]+)(")/g;
const NPM_TAG = /^(const TAG = ")([^"]*)(";)$/gm;

export const cargoTomlVersion = (text) => capture(text, CARGO_TOML, "[package] version in Cargo.toml");
export const cargoLockVersion = (text) => capture(text, CARGO_LOCK, "weval in Cargo.lock");
export const npmIndexTag = (text) => capture(text, NPM_TAG, "TAG constant in npm/weval/index.js");

export const setCargoTomlVersion = (text, version) =>
  replaceOnce(text, CARGO_TOML, version, "[package] version in Cargo.toml");
export const setCargoLockVersion = (text, version) =>
  replaceOnce(text, CARGO_LOCK, version, "weval entry in Cargo.lock");
export const setNpmIndexTag = (text, tag) =>
  replaceOnce(text, NPM_TAG, tag, "TAG constant in npm/weval/index.js");

// Set the version of a package.json or package-lock.json.
export function setPackageJsonVersion(text, version) {
  const json = JSON.parse(text);
  json.version = version;
  if (json.packages?.[""]) json.packages[""].version = version;
  const indent = /^(\s+)"/m.exec(text)?.[1] ?? "  ";
  return JSON.stringify(json, null, indent) + (text.endsWith("\n") ? "\n" : "");
}

// ---- Workflow metadata ----

// Decide what a run of release.yml does:
//
// - `release`: running on a `v*` tag. Build, create the GitHub release and
//   publish. Outside the upstream repository publishing is a dry run, so forks
//   can exercise the whole pipeline.
// - `dev`: a push to `main`, which refreshes the rolling `dev` GitHub release.
// - `check`: anything else (pull requests, branches). Build and test only;
//   release prep branches additionally dry-run publishing.
export function releaseRunMetadata({
  eventName,
  refType,
  refName,
  headRef,
  repository,
  manifestVersion,
  upstreamRepository = UPSTREAM_REPOSITORY,
}) {
  let kind = "check";
  let version = manifestVersion;
  if (refType === "tag") {
    version = versionFromTag(refName);
    if (version !== manifestVersion) {
      throw new Error(`Tag [${refName}] does not match the repository version [${manifestVersion}]`);
    }
    kind = "release";
  } else if (eventName === "push" && refName === "main") {
    kind = "dev";
  }

  const branch = eventName === "pull_request" ? headRef : refName;
  const releasePr = kind === "check" && branch === `${RELEASE_BRANCH_PREFIX}${manifestVersion}`;

  return {
    kind,
    version,
    tag: kind === "dev" ? "dev" : `v${version}`,
    "is-prerelease": String(isPrerelease(version)),
    "npm-dist-tag": npmDistTag(version),
    // Whether the publish jobs run, and whether they really publish.
    "run-publish": String(kind === "release" || releasePr),
    "dry-run": String(!(kind === "release" && repository === upstreamRepository)),
  };
}

// Work out which release (if any) tag-release.yml should tag.
export function tagRunMetadata({ eventName, payload, repository }) {
  switch (eventName) {
    case "pull_request": {
      const pr = payload?.pull_request;
      if (!pr) throw new Error("Invalid/missing pull request payload");
      if (!pr.merged || !pr.title?.startsWith(RELEASE_TITLE_PREFIX)) return null;

      const version = pr.title.slice(RELEASE_TITLE_PREFIX.length).trim();
      parseVersion(version);
      if (pr.head?.ref !== `${RELEASE_BRANCH_PREFIX}${version}`) {
        throw new Error(`Release PR branch [${pr.head?.ref}] does not match its title [${pr.title}]`);
      }
      if (pr.head?.repo?.full_name !== repository) {
        throw new Error(`Release PRs must come from a branch of ${repository}`);
      }
      const defaultBranch = payload.repository?.default_branch;
      if (pr.base?.ref !== defaultBranch) {
        throw new Error(`Release PRs must target ${defaultBranch}, not [${pr.base?.ref}]`);
      }
      return { version, sha: pr.merge_commit_sha };
    }
    case "workflow_dispatch": {
      const version = payload?.inputs?.version;
      parseVersion(version);
      return { version, sha: null };
    }
    default:
      return null;
  }
}

// ---- Changelog ----

// Extract the body of the section for `version` from CHANGELOG.md.
export function changelogSection(changelog, version) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  if (start === -1) return null;
  let end = lines.findIndex((line, i) => i > start && line.startsWith("## ["));
  if (end === -1) end = lines.length;
  return lines.slice(start + 1, end).join("\n").trim() + "\n";
}
