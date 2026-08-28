# Contributing

## Development

Use Node 18 or newer and install the locked dependencies:

```bash
npm ci
npm run validate
npm run build
npm run pack:check
```

`npm run validate` runs strict typechecking, ESLint, Prettier verification, all tests and coverage thresholds. Add a focused regression test for every bug. Persistence changes should be exercised across single-file, folder, sharded, compression, AOF and cache combinations where relevant.

Run `npm run bench` before and after performance changes. Report the machine, Node version and multiple samples; benchmark results are directional unless the environment is controlled.

## Pull requests

- Keep changes within the embedded local-database scope.
- Update the API reference, operational guarantees and changelog when behavior changes.
- Preserve backward reading of existing store formats or document the migration explicitly.
- Never weaken a durability or security test to make a change pass.
- Do not commit generated `dist`, coverage, benchmark stores or test databases.

Security reports belong in the private process described in [SECURITY.md](./SECURITY.md), not a pull request or public issue.
