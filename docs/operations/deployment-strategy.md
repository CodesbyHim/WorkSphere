# Deployment strategy

Use local Docker for everyday development. The existing Azure VM is the target for the upgraded production environment. Use GitHub Codespaces for temporary interview demos once the procedure below is verified. Permanent hosting will be evaluated later.

## Azure release after merge

The upgraded application has yet to be deployed to Azure. Use the standalone production Compose configuration and the existing HTTPS ingress. Run the release checks in this order.

1. Require CI for the exact revision. Build digest-pinned release images, scan those digests, and review residual findings and mitigations before approval. [Release pipeline](release-pipeline.md)
2. Verify a backup and an isolated restore. Rehearse forward migrations and runtime grants on a copy, then follow the staged rollout and application rollback procedure. Keep public identity gates disabled pending approval and the account rollout checks. [Backup and restore](backup-restore.md) · [Production runbook](production-deployment.md#account-lifecycle-rollout)
3. Verify HTTPS ingress, private service exposure, browser sign-in and session rotation, origin and CSRF checks, and representative role and project boundaries. Verify hosted email delivery and signed callbacks and the private attachment upload, authorized download, and cleanup lifecycle. Record sanitized results and get release approval. [Verification and operations gates](production-deployment.md#verification-and-operations-gates)

Stopping the containers leaves Azure VM compute billing active. When the VM is no longer needed, deallocate it and verify it is **Stopped (Deallocated)**. Managed disks and other retained resources can continue to incur charges. [Azure VM billing states](https://learn.microsoft.com/en-us/azure/virtual-machines/states-billing)

## Proposed GitHub Codespaces demo

The repository has Dockerfiles and local Compose configuration, with no repository devcontainer configuration. This procedure is proposed and has yet to be verified in a Codespace.

1. Start with a 4-core machine if available and check available RAM and disk. Image builds and optional workers add load. Check `docker version`, `docker compose version`, and `node --version` before setup. The Docker daemon must be reachable from the Codespace, and the web service’s loopback port must be reachable from its forwarding environment.
2. Follow the [local Docker guide](../local-development.md#run-the-complete-stack-in-docker) with a fresh ignored `.env`, synthetic data, and new secrets. Use `npm` in the Linux shell. Keep the optional email, registration, recovery, and storage features disabled for the first smoke check. Use `npm run db:demo --workspace=@worksphere/api` after migration with the documented local loopback target and a private password prompt. In Bash, `read -rs DEMO_PASSWORD` reads without echo, and `NODE_ENV=development DEMO_PASSWORD="$DEMO_PASSWORD" npm run db:demo --workspace=@worksphere/api` scopes the value to that command. Run `unset DEMO_PASSWORD` after provisioning.
3. In the **Ports** panel, forward only the frontend port (3000 by default) with **Private** visibility. Remove any other automatically forwarded ports. Copy the exact HTTPS origin shown in the panel into `AUTH_TRUSTED_ORIGIN` and `FRONTEND_ORIGIN` with no trailing slash, then recreate the affected containers. Leave `CORE_API_BASE_URL` on the internal Compose address. Verify sign-in, workspace navigation, a CSRF-protected mutation, sign-out, and SSE through that HTTPS origin. [GitHub port forwarding](https://docs.github.com/en/codespaces/developing-in-a-codespace/forwarding-ports-in-your-codespace)
4. Share your screen with interviewers while the port is private. A public port allows inbound access without GitHub authentication. If explicitly needed and allowed by repository policy, use only an isolated synthetic frontend, limit exposure to the session, and restore private visibility or close the port afterward.
5. Stop the stack and the Codespace when the demo ends. Check the account’s compute and storage allowance in advance. The default inactivity timeout is 30 minutes and may be affected by account or organization settings. Stopped Codespace storage can still count toward usage. [Included usage](https://docs.github.com/en/codespaces/troubleshooting/troubleshooting-included-usage) · [Inactivity settings](https://docs.github.com/en/codespaces/setting-your-user-preferences/setting-your-timeout-period-for-github-codespaces)

Follow-up before a live interview: validate Docker and loopback forwarding in the chosen image, then verify the browser smoke steps. If the default image or its Docker networking prevents the setup, treat a minimal devcontainer update as separate work.
