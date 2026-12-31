# Contributing to WorkSphere

## Start with an issue

Search open issues for related work. Use the feature, bug, or engineering task template to describe the outcome, scope, and acceptance criteria. Keep examples synthetic. Share sensitive security details privately with the repository owner.

## Branch and commit

WorkSphere uses GitHub Flow. Start a short-lived branch from an up-to-date `main`, keep it focused on one issue or closely related change, and submit it through a pull request. Follow the repository's branch rules and remove the branch after merging.

Use lowercase, hyphenated branch names with a purpose prefix, such as `feat/task-filters`, `fix/refresh-rotation`, `docs/api-pagination`, or `chore/repository-setup`.

Use Conventional Commits in the form `type(scope): summary`, with an optional scope. Examples include `feat(tasks): add status filtering`, `fix(auth): reject reused refresh tokens`, and `docs: explain local setup`. Use `!` or a `BREAKING CHANGE` footer for incompatible changes.

## Open and review a pull request

1. Open the PR against `main`. Use a draft when feedback would help before the change is ready to merge.
2. Fill in the template. Link the issue with `Closes #123` when merging will complete it. Use a plain issue reference for related or partial work.
3. Run relevant checks and record actual results. For behavior changes, cover the successful path, invalid inputs, authorization or boundary cases, and failure paths as applicable. For documentation, check links and examples. State any skipped checks and why.
4. Review your own diff for scope, readability, regressions, and secrets. Request review through the repository workflow. The initial code owner is `@CodesbyHim`.
5. Reviewers should check the issue criteria, correctness, tenant boundaries, data integrity, test coverage, and documentation. Resolve substantive comments and rerun affected checks before merging. Follow configured review and status requirements.

Prefer small changes with clear names and stable service boundaries. Put unrelated cleanup into a separate issue. Update setup instructions, API contracts, or operational notes alongside changes that affect them.

## Run the CI checks locally

The [CI workflow](../.github/workflows/ci.yml) runs on PRs targeting `main` and pushes to `main`. The jobs are **Frontend**, **Express**, **Python**, and **Chromium core workflow**. Express integration uses isolated PostgreSQL and password-protected Redis. The browser runner provides its own disposable stores and starts FastAPI with the pinned Python dependencies. In PowerShell, use Node.js 24.15.0 and npm 11.12.1. From the repository root, run `npm.cmd ci`, then the relevant scripts below.

| Job | Local commands |
| --- | --- |
| Frontend | `npm.cmd run lint:web`, `npm.cmd run typecheck:web`, `npm.cmd run test:web`, `npm.cmd run build:web` |
| Express | `npm.cmd run lint:api`, `npm.cmd run typecheck:api`, `npm.cmd run test:api`, `node tests/e2e/run.mjs --integration`, `npm.cmd run build:api` |

For **Python**, first [set up the Python 3.11 environment](local-development.md#run-analytics-locally) through the dependency installation step. Then run the following from `services/analytics`.

```powershell
& .\.venv\Scripts\python.exe -m pip check
& .\.venv\Scripts\python.exe -m ruff check .
& .\.venv\Scripts\python.exe -m ruff format --check .
& .\.venv\Scripts\python.exe -m pytest -W error
```

For **Chromium core workflow**, follow the [browser prerequisites and commands](testing-browser.md#run-the-browser-suite). Verify the trace sanitizer separately with `python tests/e2e/sanitize_traces_test.py` from the root.

## Resolve merge conflicts

Update your branch against the latest `main` when a conflict occurs. Read both versions and preserve their intended behavior. Ask the contributor or owner when the correct resolution is unclear. Remove conflict markers, inspect the resolved diff, rerun affected checks, and explain material choices in the PR. Follow the repository's merge or rebase convention when updating a shared branch.

## Handle secrets

Keep real secrets in local environment files or the deployment secret store. Track only placeholder environment templates. Review files, logs, screenshots, and test artifacts before sharing them. If a credential appears in a commit or attachment, notify the owner privately and rotate or revoke it promptly.

See the [engineering instructions](../AGENTS.md) and [product requirements](requirements.md).
