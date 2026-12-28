# Dependency security gate

`npm run check:dependencies` runs `npm audit --audit-level=high`. The gate permits moderate and low advisories under that threshold and fails on unexpected high or critical advisories.

## 2026-12-28 remediation candidate

The root audit fell from four critical and 30 high-severity package findings
to seven high-severity findings on the proposed lockfile. The remaining seven
trace to the AWS Amplify hosting dependency chain, which still resolves Zod
3.x. The patched Zod release is 4.6.6 or later. Amplify's current registry
releases include exact or major-version Zod 3 constraints. The candidate
retains those constraints, and the audit remains red.

The proposed AWS CDK pin bundles `brace-expansion@5.1.4`, outside the ranges
tracked by the existing exception. The historical exception applies only to
the exact earlier AWS CDK and bundled dependency pair.

The OpenNext adapter is pinned to 4.3.1. The Amplify build passed with this
adapter after the earlier 4.1.6 build failed to bundle Next.js image
optimization. The new dependency graph requires its own CI run.

PostgreSQL Workflow stays at 5.0.0-beta.45. This exact World declares spec
version 7, which Eve 0.54.5 accepts. The earlier 5.9.0 candidate declared spec
version 11 and added migrations `0023` through `0038`, so it failed startup and
the account inspection and export fixtures. Three root overrides now use the
patched root Zod 4 for the existing Workflow packages. These overrides cross
the packages' `~4.5.4` ranges within Zod 4 and require the account and Workflow
container checks. This candidate keeps the existing account guards and has no
new Workflow migrations. The lockfile audit still reports seven high findings,
all in the Amplify dependency chain, along with ten moderate and three low
findings.

## Historical bundled exception

One exact exception is tracked for `brace-expansion@5.0.9` bundled inside the dev-only `aws-cdk-lib@2.271.0` dependency. The current audit identifies three advisories for that bundled copy: [GHSA-q2hr-2g5m-vwhr](https://github.com/advisories/GHSA-q2hr-2g5m-vwhr), [GHSA-qhr7-859c-m2p7](https://github.com/advisories/GHSA-qhr7-859c-m2p7) and [GHSA-6j4f-fj2g-mc7p](https://github.com/advisories/GHSA-6j4f-fj2g-mc7p). The gate accepts them only at the exact lockfile path, package versions and advisory set. AWS CDK documents that consumer overrides cannot replace dependencies bundled inside `aws-cdk-lib`; the fix must arrive in an upstream package bundle ([AWS CDK issue](https://github.com/aws/aws-cdk/issues/38496)). On 2026-10-02, `npm audit` still reported this single high-severity finding and `npm audit --omit=dev` found zero production vulnerabilities. The npm registry still lists [aws-cdk-lib 2.272.0](https://registry.npmjs.org/aws-cdk-lib/-/aws-cdk-lib-2.272.0.tgz) as its latest release; direct inspection of that package confirmed it still bundles `brace-expansion@5.0.9`, so no upstream fix is available yet.

The 2026-10-02 npm audit found no additional advisories. The lockfile resolves `dompurify@3.4.16`, the patched version, under the existing Mermaid dependency range.

Remove the exception when the selected AWS CDK release bundles a `brace-expansion` version outside the affected advisory ranges. The gate will fail automatically if the CDK version, bundled path, brace-expansion version, audit range or advisory set changes.

## Automated updates and code scanning

[Dependabot](https://docs.github.com/en/code-security/dependabot) checks the root and `my-agent` npm lockfiles, the root and `deploy` container definitions, and GitHub Actions weekly. Minor and patch npm updates are grouped by production and development dependencies; major upgrades remain individual updates. Version-update configuration is read from the default branch, so these checks become active after this file reaches `main`. Repository Dependabot settings can also disable version updates independently.

[CodeQL](https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning-with-codeql) runs the high-precision default suite for JavaScript/TypeScript and GitHub Actions on pull requests, pushes to `main`, and a weekly schedule. A separate [`CodeQL Extended` workflow](../.github/workflows/codeql-extended.yml) runs GitHub's `security-extended` suite manually or weekly, with its own analysis category; the suite includes the default queries plus additional queries with lower precision and severity, so it may produce more false positives. Treat those findings as a review queue, check each against current source, and do not dismiss a baseline wholesale. Both workflows upload code-scanning results; repository settings must allow Actions workflows to upload them. Findings appear as code-scanning alerts and in the pull-request summary for triage. Repository rules determine which checks are required before merging. The extended workflow is active on `main`; the current manual run and its source review are recorded below.

Historical scans reported 31 findings (25 high, 6 medium), then 29 (23 high, 6 medium). The latest manual [`CodeQL Extended` run](https://github.com/alvarovillalbaa/ai-app-jumpstart/actions/runs/36845628713) completed on 2026-10-01 against default-branch commit `914b77cc2654aed41c1dd9594ce0784813a7837f`; GitHub records 21 JavaScript/TypeScript results and zero GitHub Actions results for the `security-extended` categories. I reviewed all 21 current alerts against their source locations. The 15 high `js/file-system-race` alerts are confined to six backend tests that create private `mkdtemp` fixtures and inspect those test-owned files. The six medium file/network-flow alerts are five test-helper flows plus the user-invoked CLI upload, which sends the chosen file to the configured app origin and requires HTTPS for remote hosts. The test flows exercise local or loopback fixtures, pass a local test CA to TLS, or download the pinned PostgREST test binary and verify its SHA-256 before unpacking. I found no unintended production file write or data egress in this exact scan. The alerts remain visible for individual review; rerun the workflow against the exact release branch and reassess any changed code. Keep the high-precision default workflow as the required PR check while the extended workflow provides a broader review queue rather than an automatic merge blocker.
