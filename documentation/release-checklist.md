# Release Checklist

1. Confirm the working tree contains only intended changes and `CHANGELOG.md` describes every breaking behavior.
2. Run `npm ci`, `npm run validate`, `npm run build`, `npm run audit:prod`, `npm run bench`, and `npm run pack:check`.
3. Inspect the dry-run package list: `dist`, `LICENSE`, README, changelog, architecture and every documentation page must be present.
4. Install the generated tarball into a fresh temporary ESM project and run JavaScript plus TypeScript smoke tests on the minimum and current Node versions.
5. Verify old store/AOF fixtures open and new stores reopen in every persistence mode.
6. Confirm CI is green, the version is unused on npm, and the git tag does not exist.
7. Publish without bypassing `prepublishOnly`, create the matching `vX.Y.Z` tag/release, and verify the npm README links resolve.
8. Run a post-publish install and record checksums. Do not reuse a version if verification fails; fix forward with a patch release.
