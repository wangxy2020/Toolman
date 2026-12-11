# Toolman TODO

Generated from audit scan of `apps/desktop/src` and `packages/*/src` (2026-12-11).

## Source `// TODO` / `FIXME`

No unfinished `TODO` / `FIXME` markers remain under `apps/desktop/src` or `packages/*/src`.
(Runtime detectors that match the literal word `TODO` in user text are not product tasks.)

## Deferred follow-ups (audit)

These are intentional holdbacks — features are green; avoid large risky moves.

### SRP splits still over 300 lines

| Lines (approx) | Path | Suggested extract (when safe) |
| --- | --- | --- |
| ~1516 | `apps/desktop/src/main/services/task-runtime/planner/plan-repair-sketchup.ts` | phased plan builders / `patchSketchUpPlanToolArgs` / design-model helpers |
| ~1404 | `apps/desktop/src/renderer/features/translation/translation-page-source-quality.ts` | quality scoring pure functions |
| ~1029 | `packages/shared/src/project-management/pm-cost-database.ts` | cost row transforms |
| ~812 | `apps/desktop/src/renderer/features/translation/translation-paragraphs.ts` | paragraph pipeline helpers |
| ~747 | `apps/desktop/src/main/services/document-parser-ingest.ts` | ingest stages |
| ~721 | `apps/desktop/src/main/services/task-runtime/sketchup-primitive-macros.ts` | per-intent macro builders |
| ~692 | `apps/desktop/src/main/services/task-runtime/planner/planner-tool-utils.ts` | catalog vs allow-list helpers |
| ~666 | `apps/desktop/src/main/services/task-runtime/domains/sketchup-adapter.ts` | adapter I/O vs plan repair wiring |

Already extracted this audit:

- `plan-repair-sketchup-openings.ts` — invent opening strip
- `plan-repair-sketchup-floorplan-paths.ts` — drawing discovery walk
- `looksLikeExplicitModelConfirm` → `plan-repair-goals.ts`

### Dead-code policy

ESLint `@typescript-eslint/no-unused-vars` is clean on desktop `src`. Do not mass-delete “export-only” symbols without import-graph proof — many are public planner/test APIs.

### Provenance

Fingerprint / copyright / beacons already live under `packages/shared/src/provenance` + `copyright-provenance.service.ts`. Extend `TOOLMAN_PROVENANCE_REGISTRY` instead of adding a second pipeline.
