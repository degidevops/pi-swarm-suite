# Feature: Prompt Injection & Project Roles

## Sub-features
- System prompt section `<swarm_orchestration>` injection in `before_agent_start`.
- Live competitor detection (e.g. detecting competing delegate extensions like `acp_delegate`).
- `swarm_agent`: defining (`define`), listing (`list`), viewing examples (`examples`), or deleting (`remove`) project roles in `.pi/agents/*.md`.
- Symlink containment and workspace path validation (`ctx.isProjectTrusted()`).
- `customRolesOnly` enforcement: refusing generic global or built-in example roles by default.
- CLI helper command: `/swarm agents` to inspect discovered project and built-in roles.

## Driving It

### 1. Headless Prompt Diagnosis
Preconditions: None (does not require model API keys).
Command:
```bash
node scripts/diagnose-prompt.mjs
```
Expected output:
```text
pi-swarm-suite prompt diagnosis — what the model sees
=====================================================
sections: preamble, tools, rules, docs, project_context, model, cwd, swarm_orchestration

[ok] all three swarm tools listed in <tools> (~329 tokens)
[ok] tool snippets are concrete call examples
[ok] <swarm_orchestration> section injected (~958 tokens)

[ok] no competing delegation tools in this session

all checks passed
```

### 2. Unit & Behavior Tests
Command:
```bash
npx vitest --run test/prompt.test.ts test/custom-roles-only.test.ts test/custom-agents.test.ts
```
Expected result: All tests pass, proving built-ins are rejected when `customRolesOnly: true` and project files are correctly discovered.

## Failure Journeys / Gotchas
- **Untrusted project**: If `ctx.isProjectTrusted()` returns false, `.pi/agents/` definitions will not be loaded or written.
- **Directory Traversal & Symlinks**: Attempting to name an agent `../../evil` is rejected by `assertSafeName`. Realpath containment guards prevent symlinks pointing outside the project root.
