# Monoid Garden CLI Releases

Prebuilt `garden` CLI binaries for **Monoid Garden**, published automatically on every commit to `main`.

## Versioning

Releases use `v<YYYY>.<MM>.<count>`, where `<YYYY>.<MM>` is the UTC year and month of the commit and `<count>` is the total commit count on `main`.

## Platforms

Each release includes verified archives and `SHA256SUMS.txt`:

- `garden-linux-amd64.tar.gz` (`linux/amd64`)
- `garden-linux-arm64.tar.gz` (`linux/arm64`)
- `garden-macos-arm64.tar.gz` (`macos/arm64`)

## Quick Install

### macOS (Apple Silicon)

```sh
curl -fsSL https://github.com/AFK-surf/monoid-garden-releases/releases/latest/download/garden-macos-arm64.tar.gz | tar -xz -C /usr/local/bin
garden --version
```

### Linux (`amd64` / `arm64`)

```sh
ARCH=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')
curl -fsSL "https://github.com/AFK-surf/monoid-garden-releases/releases/latest/download/garden-linux-${ARCH}.tar.gz" | tar -xz -C "$HOME/.local/bin"
garden --version
```

## Authenticate from GitHub Actions

Use `actions/auth` to exchange a GitHub Actions OIDC identity for short-lived Monoid Garden credentials without storing long-lived repository secrets.

As a Monoid Garden workspace owner, create a `member` agent and grant it only the RBAC role bindings that the job needs (`role_set`, `role_binding_create`). Then open **Workspace Settings → Workload Identity** to register the GitHub Actions provider (or reuse the workspace default) and create an identity mapping rule binding that agent to the GitHub repository and its numeric owner and repository IDs, the workflow filename, full Git ref, event, and environment (required when the mapped agent holds any effective write permission). Where different jobs need different permissions, create separate member agents with separate RBAC bindings and distinguishable external identity conditions (for example separate GitHub environments). Copy the exact workspace OIDC `audience` from the rule page.

Pin `AFK-surf/monoid-garden-releases/actions/auth` to a full commit SHA.

### Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `workspace` | Yes | — | Monoid Garden workspace slug. |
| `rule` | Yes | — | Workload identity rule name. |
| `audience` | Yes | — | Exact OIDC audience copied from Monoid Garden workspace settings. |
| `origin` | No | `https://monoid.garden` | Monoid Garden HTTPS origin. |
| `target` | No | `garden` | Credential target: `garden`, `docker`, `git`, or `s3`. |

> **Migration note**: The legacy `grants` input has been removed and fails explicitly if passed. Configure RBAC role bindings on the mapped member agent and remove `grants` from workflows.

### Targets

Run `actions/auth` once per target. Targets use isolated job state and do not overwrite one another:

- `garden` (default): masks the token and exports `GARDEN_TOKEN` and `GARDEN_ORIGIN` for `garden` CLI, REST, and MCP requests.
- `docker`: writes a job-private `DOCKER_CONFIG` (with Basic username `garden`) and removes it in the job post hook. Set up Buildx after login so it uses that directory.
- `git`: writes a job-private Git credential store scoped strictly to the configured `origin` via `GIT_CONFIG_COUNT` and removes it in the job post hook. Credentials are never sent to external hosts.
- `s3`: requests `format: "s3"` (Drive S3 protocol only), masks the credentials, and exports `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, and `AWS_ENDPOINT_URL_S3` (`<origin>/s3`) for S3 clients.

### Example workflow

```yaml
on:
  push:
    tags: ['v*']

jobs:
  release:
    runs-on: ubuntu-latest
    environment: production
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: AFK-surf/monoid-garden-releases/actions/auth@f7fa7b60a1825486d472e7f492a0fda5903796ac
        with:
          workspace: example-workspace
          rule: release
          audience: https://monoid.garden/oidc/01900000-0000-7000-8000-000000000001
          target: git
      - run: git clone https://monoid.garden/example-workspace/shop.git

      - uses: AFK-surf/monoid-garden-releases/actions/auth@f7fa7b60a1825486d472e7f492a0fda5903796ac
        with:
          workspace: example-workspace
          rule: release
          audience: https://monoid.garden/oidc/01900000-0000-7000-8000-000000000001
          target: s3
      - run: |
          tar -czf build.tgz shop
          aws --region us-east-1 s3 cp build.tgz s3://builds/shop/build.tgz

      - uses: AFK-surf/monoid-garden-releases/actions/auth@f7fa7b60a1825486d472e7f492a0fda5903796ac
        with:
          workspace: example-workspace
          rule: release
          audience: https://monoid.garden/oidc/01900000-0000-7000-8000-000000000001
          target: docker
      - run: |
          image=monoid.garden/example-workspace/shop/api:v1
          docker build -t "$image" shop
          docker push "$image"
```

If Monoid Garden returns HTTP 403, the action logs the job's numeric owner ID, repository ID, and workflow ref to help diagnose rule conditions. Re-running `actions/auth` for a target clears that target's prior credentials before requesting new ones, so a failed refresh fails closed without affecting other targets. Deleting or updating a rule or provider in Monoid Garden immediately invalidates previously issued credentials.
