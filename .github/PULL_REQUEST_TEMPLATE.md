## Summary

Describe the changes in this PR and link any related issue (e.g., `Fixes #123`).

## Type of Change

- [ ] Bug fix
- [ ] New feature
- [ ] Documentation / i18n update
- [ ] Build / CI / Packaging change

## Checklist

- [ ] Changes respect `src/shared/app-meta.ts` as the single source of truth for metadata.
- [ ] No binaries (`resources/bin/*`), `.env`, API keys, cookies, or machine-specific paths are committed.
- [ ] Updated both `en.json` and `zh.json` if any UI/main-process text was added or changed.
- [ ] Ran and verified all local checks:
  - [ ] `node --test tests/runtime-phase-b.test.mjs tests/i18n-phase-c.test.mjs tests/updater-phase-d.test.mjs tests/opensource-readiness.test.mjs`
  - [ ] `npx tsc --noEmit -p tsconfig.node.json --composite false`
  - [ ] `npx tsc --noEmit -p tsconfig.web.json --composite false`
  - [ ] `pnpm lint`
  - [ ] `pnpm build`
