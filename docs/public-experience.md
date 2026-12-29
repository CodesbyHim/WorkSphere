# WorkSphere public experience

The work starts from `65e420f` on `feat/workspace-experience`. The public site uses obsidian and deep forest with emerald illumination and ivory text. The authenticated workspace keeps its light surfaces and gains the shared wordmark and type system.

## Brand and typography

The SVGs are hand-traced from the owner’s reference, which is retained in the conversation. They retain the interlocking ribbon W, broken ring, sweeping orbit and node, and the split-color wordmark. The vector curves, lettering details, and lighting approximate the supplied raster. The navigation lockups use simpler fills for small-size legibility.

| Asset | Use |
| --- | --- |
| [Symbol](../apps/web/src/app/brand-assets/symbol.svg) | Standalone editable mark and static account illustration |
| [Dark lockup](../apps/web/src/app/brand-assets/lockup-dark.svg) and [light lockup](../apps/web/src/app/brand-assets/lockup-light.svg) | Horizontal wordmark for dark and light surfaces |
| [Favicon](../apps/web/src/app/icon.svg) | Simplified mark for browser tabs |
| [Application icon](../apps/web/src/app/brand-assets/application.svg) | Square export for application surfaces |
| [Illuminated hero mark](../apps/web/src/app/brand-assets/hero.svg) | Layered ribbon geometry and short assembly animation |

Manrope provides display and heading type. Geist provides body and interface type. The official variable Latin WOFF2 files are bundled by `next/font/local` and use system fallbacks for other characters. Each font asset ships with its own SIL Open Font License 1.1 text. The two font files total 53,932 bytes. The standalone SVGs are served as same-origin build assets. [Manrope source](https://github.com/google/fonts/tree/main/ofl/manrope), [Geist source](https://github.com/google/fonts/tree/main/ofl/geist), [Manrope license](../apps/web/src/app/fonts/Manrope-OFL.txt), [Geist license](../apps/web/src/app/fonts/Geist-OFL.txt).

## Public and account flows

- The homepage includes mobile navigation, the Orbit, product capabilities, an interactive sample workspace, setup steps, and links to account entry. The server reads `REGISTRATION_ENABLED` at runtime and links to registration when enabled or sign-in otherwise.
- The Orbit combines the animated mark, a layered sphere, pointer tilt, and a five-step sample workflow. Visitors can pick a step, play the sequence once, or pause it. The sample Tasks, Milestones, and Activity views reflect the selected workflow step. With reduced motion, the logo and sphere are static and each step can still be selected manually.
- Sign-in, registration, both email proof flows, password recovery, and invitation continuation share a desktop split frame and a form-first mobile layout. First-organization setup previews the next actions. Owner progress reads the existing onboarding response and highlights the next incomplete step.

## Verification and performance

| Command | Result |
| --- | --- |
| `npm.cmd run test:web` | 214 passed across 27 files |
| `npm.cmd run lint:web`, `npm.cmd run typecheck:web`, `npm.cmd run build:web` | Passed on the final frontend |
| `node node_modules/typescript/bin/tsc --project tests/e2e/tsconfig.json`, `node --check tests/e2e/run.mjs`, `git diff --check` | Passed |
| `node tests/e2e/run.mjs --e2e-files=public-experience.spec.ts,frontend-readiness.spec.ts,invitations.spec.ts,organization-admin.spec.ts,role-workspaces.spec.ts,session-reliability.spec.ts --e2e-output=public-experience-core-20261229` | 12 passed in installed Edge. Public registration was disabled. |
| `node tests/e2e/run.mjs --registration --password-recovery --account-email-verification --e2e-output=public-experience-identity-20261229` | 3 passed with disposable Mailpit. Registration CTA, explicit email proof submission, recovery, first-organization creation and owner progress were exercised. |
| `node tests/e2e/run.mjs --e2e-file=public-experience.spec.ts --e2e-output=public-experience-final-20261229` | 3 passed after the final headline adjustment, including the skip link, keyboard controls, reduced motion and updated screenshots. |

An intermediate production build flagged a type-inference error in the shared demo state. The task status mapping now has an explicit output type, and the final build and type checks passed.

Browser checks covered widths of 320, 390, 768, 1280 and 1440 CSS pixels, viewport fit, mobile menu Escape and focus, the Orbit play and pause controls, and the shared preview’s response to a workflow change. The homepage’s recorded requests stayed on the application origin. The production build reports `/` as a dynamically rendered route for runtime registration settings. The landing interaction chunk was 11,122 bytes minified and 3,368 bytes gzip, alongside shared Next.js JavaScript. These figures are bundle sizes. Browser verification used Chromium-based Edge and manual screenshot review. Cross-engine and screen-reader coverage remain open.

The runner used separate output directories and loopback-bound disposable databases and services. A SHA-256 comparison matched all 400 pre-existing files recorded from the planning, editor settings, test results and local artifact directories, excluding tool caches and dependencies. The post-run Docker inventory showed zero WorkSphere E2E containers. All implementation changes are in the working tree.

## Screenshots

| Path under `test-results/` | Screens |
| --- | --- |
| `public-experience-final-20261229/public-experience-public-h-aa656-ion-and-the-product-preview/` | `landing-desktop.png`, `landing-hero.png`, `landing-mobile.png`, `interactive-preview.png` |
| `public-experience-final-20261229/public-experience-public-s-9d471-branded-protected-workspace/` | `sign-in.png`, `sign-in-mobile.png`, `workspace-shell.png` |
| `public-experience-identity-20261229/registration-registers-through-Mailpit-and-signs-in-normally/` | `registration.png`, `first-organization.png` |

## Implementation files

| Area | Files |
| --- | --- |
| Public page | `apps/web/src/app/page.tsx`, `apps/web/src/app/public/product-navigation.tsx`, `product-preview.tsx`, `public.css`, `workflow-orbit.tsx`, `workspace-demo.tsx` |
| Brand and type | `apps/web/src/lib/brand.ts`, `apps/web/src/app/brand.tsx`, `globals.css`, `layout.tsx`, `icon.svg`, `brand-assets/application.svg`, `brand-assets/hero.svg`, `brand-assets/lockup-dark.svg`, `brand-assets/lockup-light.svg`, `brand-assets/symbol.svg`, `fonts/Geist-OFL.txt`, `fonts/Manrope-OFL.txt`, `fonts/geist.woff2`, `fonts/manrope.woff2` |
| Account entry | `apps/web/src/app/auth-frame.tsx`, `auth.css`, `login/page.tsx`, `login/login-form.tsx`, `identity-email-forms.tsx`, `invitations/accept/invitation-continuation.tsx`, `account/verify-email/email-verification.tsx` |
| Workspace | `apps/web/src/app/api/workspace/create-organization-form.tsx`, `new-organization/page.tsx`, `owner-getting-started.tsx`, `workspace-shell.tsx`, `workspace.css` |
| Verification | `playwright.config.ts`, `tests/e2e/run.mjs`, `tests/e2e/public-experience.spec.ts`, `tests/e2e/registration.spec.ts`, `tests/e2e/account-email-verification.spec.ts`, `docs/testing-browser.md`, `docs/public-experience.md` |

## Selective staging

These PowerShell commands stage the implementation and evidence documentation for review.

```powershell
git add -- apps/web/src/app/page.tsx apps/web/src/app/layout.tsx apps/web/src/app/globals.css apps/web/src/app/brand.tsx apps/web/src/app/icon.svg apps/web/src/app/brand-assets apps/web/src/app/fonts apps/web/src/app/public apps/web/src/lib/brand.ts
git add -- apps/web/src/app/auth-frame.tsx apps/web/src/app/auth.css apps/web/src/app/login/page.tsx apps/web/src/app/login/login-form.tsx apps/web/src/app/identity-email-forms.tsx apps/web/src/app/invitations/accept/invitation-continuation.tsx apps/web/src/app/account/verify-email/email-verification.tsx
git add -- apps/web/src/app/api/workspace/create-organization-form.tsx apps/web/src/app/api/workspace/new-organization/page.tsx apps/web/src/app/api/workspace/owner-getting-started.tsx apps/web/src/app/api/workspace/workspace-shell.tsx apps/web/src/app/api/workspace/workspace.css
git add -- playwright.config.ts tests/e2e/run.mjs tests/e2e/public-experience.spec.ts tests/e2e/registration.spec.ts tests/e2e/account-email-verification.spec.ts docs/testing-browser.md docs/public-experience.md
git diff --cached --check
```
