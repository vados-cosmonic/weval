# Changelog

## [0.6.0-rc.1] - 2026-12-03

### 🧪 Testing

* *(fork only)* skip macOS builds, no hosted macOS arm64 capacity
* match fork main to PR head e500d0e
* switch fork main to the reworked release automation

### ⚙️ Miscellaneous Tasks

* drop the rolling dev release
* rely on approving checks for bot-opened release PRs instead of dispatching them
* create the npm pack destination directory
* let the pinned zizmor-action choose the zizmor version
* automate releases with one-click release PRs

### Other Changes

* Revert "ci: drop the rolling dev release"
* Use @napi-rs/tar for XZ decompression and tar parsing by @vados-cosmonic
* Remove vulnerable node-tar dependency from the npm downloader by @vados-cosmonic
