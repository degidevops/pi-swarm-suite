# Feature Map: pi-swarm-suite

Index of user-facing features and their verification journeys.

| Feature | Journey | Verification Method |
|---|---|---|
| [01. Prompt & Roles](01-prompt-and-roles.md) | Injects `<swarm_orchestration>` and registers `swarm_agent` for project-local roles | `node scripts/diagnose-prompt.mjs`, `npx vitest --run test/prompt.test.ts test/custom-roles-only.test.ts` |
| [02. Delegate & Worktrees](02-delegate-parallel.md) | One-shot or chained delegation with worktree isolation | `node scripts/dogfood.mjs --only DF-01`, `npx vitest --run test/e2e.test.ts -t "e2e: delegate"` |
| [03. Team Lifecycle & Review](03-team-lifecycle.md) | Teammate coordination, quality gates, and independent code review | `npx vitest --run test/e2e.test.ts -t "e2e: team"` |
| [04. Security & Guardrails](04-security-and-scope.md) | Path traversal protection, scope boundaries, and redteam invariants | `node scripts/redteam.mjs --only RT-01`, `npx vitest --run test/args.test.ts` |
