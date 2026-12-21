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

## Log in to the container registry from GitHub Actions

A Monoid Garden workspace owner creates a GitHub Actions registry rule. Select a
dedicated workspace agent and enter the workflow's repository name, numeric
owner and repository IDs, workflow filename, exact Git ref, and event. Select
the exact image repositories it can pull or push. A push rule also requires the
job's GitHub environment. Use environment protection rules for publishing jobs.

For example, this job publishes from
`.github/workflows/publish.yml` when a push reaches `refs/heads/main`. The
Garden rule is named `publish-images` and selects the `release` environment and
the workspace-relative image repository `team/api`. Add every image repository
the job needs on the same registry host to that rule.

```yaml
on:
  push:
    branches: [main]

jobs:
  publish:
    runs-on: ubuntu-latest
    environment: release
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: AFK-surf/monoid-garden-releases/actions/registry-login@<full-commit-sha>
        with:
          workspace: example-workspace
          rule: publish-images
      - run: |
          image=monoid.garden/example-workspace/team/api:v1
          docker build -t "$image" .
          docker push "$image"
```

Replace `<full-commit-sha>` with the full commit SHA of a reviewed version from
this repository. The example builds from the checked-out repository's Dockerfile.
For a pull-only job,
grant the rule pull access to the selected repositories and run `docker pull`.
Match the job's environment in the rule, or omit it from both. Use the optional
`origin` input for a self-hosted Garden HTTPS origin and use its host and port in
image references.

The action uses the runner's GitHub OIDC identity and requires no repository
secret. If Garden returns HTTP 403, the Action logs the job's numeric owner ID,
repository ID, and workflow ref to help you configure the rule. Check the rule's
event and environment as well.

The action sets a job-local `DOCKER_CONFIG` for subsequent steps and removes it
in its job cleanup hook. Set up Buildx after login so it uses that configuration.
Run the action again before Docker work that needs fresh credentials. A second
login replaces the job's registry credentials, keeps its Buildx files, and
clears the previous credentials even if the exchange fails. Deleting a rule in
Garden revokes credentials it issued.
