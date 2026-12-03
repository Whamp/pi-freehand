# Vendored anti-slop provenance

This directory vendors
[`dmmulroy/anti-slop`](https://github.com/dmmulroy/anti-slop) at commit
[`c44ef22ca116d0ba62a3ff663a0bd13a3f3fa40b`](https://github.com/dmmulroy/anti-slop/commit/c44ef22ca116d0ba62a3ff663a0bd13a3f3fa40b)
under the included MIT license.

The 2026-09-10 update used a pristine snapshot of the previous base,
[`446268e5d15baa968eaec669ff65358d36ae6259`](https://github.com/dmmulroy/anti-slop/commit/446268e5d15baa968eaec669ff65358d36ae6259),
and a pristine snapshot of the incoming commit. The production files come from
upstream `src/`. Generic and Effect tests also come from `src/`; this repository
runs both groups. `vendor/eslint-stylistic/` retains its own MIT license and
upstream provenance.

## Reconciled incoming changes

- Adopted upstream correctness fixes and expanded tests for the existing generic
  rules, including lexical and generic aliases, known type-guard arguments,
  global-object shadowing, `typeof` existence probes, borrowed member names, and
  configurable assertion-comment markers.
- Added all three new generic rules and tests. The universal standard enables
  `no-reduce-accumulator-copy` with native `oxc/no-accumulating-spread`.
  `no-array-filter-map` and `require-readable-spacing` remain off as intentional
  local policy decisions.
- Added the separate Effect plugin and tests. It remains a direct-dependency
  opt-in and is not part of the universal rule config.
- Added the self-contained readable-spacing implementation and preserved the
  nested ESLint Stylistic license and provenance even though the rule remains
  disabled. Added the upstream-pinned `@types/node@26.2.0` development metadata
  used by the incoming native CLI test.

Every incoming source and test file is present or reconciled. No incoming change
remains pending, so this record advances the full baseline to `c44ef22c`.

## Local deviations

- `shared/lexical-type-parameters.ts` and
  `shared/type-alias-resolution.ts` replace upstream chained assertions with an
  `ESTree.Node` intersection and a `SAFETY:` comment. The local form preserves
  the known node type and passes anti-slop's own assertion policy.
- `shared/dictionary-types.ts` intentionally remains cohesive despite Aislop's
  generic file-size warning. Do not split it without a concrete maintenance or
  design seam.
- The characterization tests for `no-chained-type-assertions`,
  `no-shape-in-symbol-names`, and `no-unknown-parameters` merge their original
  local cases with incoming upstream coverage. Incoming tests did not supersede
  every local case.
- `no-array-filter-map` is vendored but disabled universally. The standard does
  not ban all adjacent eager array passes without measured project evidence.
- `require-readable-spacing` is vendored but disabled universally. oxfmt remains
  the sole whitespace policy.
- Effect rules stay in the separate `effect/index.ts` plugin and require a direct
  Effect dependency.

## Update procedure

1. Read this file and
   [`docs/research/anti-slop-adoption.md`](../../../docs/research/anti-slop-adoption.md).
   Capture the current vendor, configuration, tests, package metadata, and any
   uncommitted work before editing.
2. Retrieve two separate pristine snapshots: the baseline commit named above
   and the requested incoming commit. Do not use this locally modified directory
   as the base, and do not check out or pull upstream into the live vendor.
3. Compare both `base -> local` and `base -> incoming` for every production
   file, test, helper, entry point, license, and dependency. Map local paths to
   upstream `src/`.
4. Apply only-incoming changes after semantic review. Preserve only-local
   changes. Merge differing changes by intent, not merely by conflict markers.
   Reconcile same-path additions such as the three local characterization tests
   without replacing either side wholesale.
5. Review new rules as policy. Adding an implementation does not authorize
   enabling it. Preserve generic severities, the two intentional opt-outs, and
   the separate Effect opt-in unless the standards owner decides otherwise.
6. Keep `oxlint` and `@oxlint/plugins` on the same exact version. Update package
   metadata, lockfile, standards prose, config examples, fixture expectations,
   rule counts, and this provenance record together.
7. Advance the baseline only after every incoming change is applied or recorded
   here as an intentional difference. For a partial update, retain the prior
   baseline and list pending changes instead.
8. Run focused changed-rule tests, then `pnpm check` and
   `pnpm test:typescript-config`. Inspect failures instead of weakening rules.

## Verification for the `c44ef22c` merge

The focused characterization and new generic-rule tests passed. `pnpm check`
and `pnpm test:typescript-config` passed, including the disabled-policy fixtures,
the TS-59 companion pair, and the separate Effect plugin fixture.

Aislop completed with no format, lint, AI-slop, or security findings. Its only
warning was the documented size heuristic for cohesive
`shared/dictionary-types.ts`. Slop-scan's delta reported two inspected structural
heuristics rather than code defects: expected rule-directory growth and an
unchanged third-party provenance comment in the licensed ESLint Stylistic
vendor. No suppressions or source changes were made for those findings.

The local source backup used during the `c44ef22c` merge was kept outside the
merge destination until the final diff and tests were reviewed, then removed as
disposable staging material.
