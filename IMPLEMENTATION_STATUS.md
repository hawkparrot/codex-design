# Codex Design Implementation Status

Updated: 2026-08-13

## Public beta 0.2.0

Codex Design 0.2.0 contains the local-first design runtime, canvas-first
Workbench, revisioned feedback and rollback, positive-composition preview gate,
browser verification, explicit Codex handoff, and installable plugin packaging.

Release validation from the publication checkout passed:

- TypeScript typecheck and production build.
- 39 test files and 662 tests using the stable serial runner.
- Plugin/package contract checks and SHA-256 archive verification.
- Repository design lint and `git diff --check`.

Release archives:

- `codex-design-plugin-0.2.0.zip` — SHA-256 `065c43bb396fb8322a7d1cbd675d0fb156ff2f8d1ecbab4534eb8a78a588d942`.
- `codex-design-marketplace-0.2.0.zip` — SHA-256 `01aba138c487d531ed9380b106109f0570346f40a53b722926fbd712df320ad4`.

Intentional boundaries: the Workbench remains loopback-only, does not write the
target project, and does not bundle a platform-specific Chromium binary.
