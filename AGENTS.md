# AGENTS.md

`@zapier/zapier-durable` (defineDurable) is a TypeScript library for durable execution. `ctx.step` results are journaled, and a replay reads them from the journal instead of running the step again. `ctx.wait` and `ctx.createCallback` suspend an execution, and a later call with its execution ID resumes it. `README.md` is the user guide. This file is for AI coding agents that work on the package itself.

`CLAUDE.md` imports this file, so keep the rules here.

## Layout

| Path             | What it holds                                                                 |
| ---------------- | ----------------------------------------------------------------------------- |
| `src/define.ts`  | `defineDurable` and its call options                                          |
| `src/context.ts` | `ctx.step`, `ctx.wait`, and `ctx.createCallback`                              |
| `src/runner.ts`  | One tick: create or check out the execution, replay the journal, run, release |
| `src/types.ts`   | The `DurableClient` interface and the wire types                              |
| `src/clients/`   | `MemoryClient`, `FilesystemClient`, and `RestClient` (Zapier's hosted runner) |
| `examples/`      | Example durables, which `src/examples.test.ts` runs                           |

## Commands

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm run test
```

If this folder sits inside a larger pnpm workspace, run `pnpm install` from the workspace root instead. In this folder, run only `pnpm install --lockfile-only`, to update this folder's `pnpm-lock.yaml`.

## Rules

- Keep install, typecheck, build, and test working from this folder alone. These steps must not point outside the folder: no `../../` paths, no `workspace:` dependencies, and no config that extends a file outside the folder. The `durable-standalone` GitLab CI job runs them on a copy of the folder. `prepublishOnly` can point outside the folder, because only the monorepo's GitLab CI publishes the package.
- Keep `pnpm-lock.yaml` in step with `package.json`. After a dependency change, run `pnpm install --lockfile-only` and commit the lockfile. The `durable-standalone` job fails otherwise.
- Don't add `.github/workflows/` files. The public GitHub repo is a read-only mirror and cannot publish them.
- Every commit that changes this folder goes public on GitHub with its author name, work email, and subject line. Commit bodies stay internal. Don't name a customer or describe an unfixed security issue in a subject line. Commit with your `zapier.com` email: the mirror sync stops on any other author email.
- Keep the version at `0.x`. `prepublishOnly` runs the monorepo's `scripts/check-version.js`, which stops a publish otherwise.
- When public behavior changes, update `README.md` in the same change.
