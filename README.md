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

As a Monoid Garden workspace owner, open **Registry**, click the settings gear,
and select **GitHub Actions** to create a rule. Choose a dedicated workspace
agent and set the GitHub repository name, numeric owner and repository IDs,
workflow filename, full Git ref, event, and allowed image paths. A push rule
requires the job's GitHub environment. Use environment protection rules for
publishing jobs.

Prefer exact refs and image paths. Full branch refs (`refs/heads/...`), full tag
refs (`refs/tags/...`), and workspace-relative image paths support `*` within a
single path segment. A trailing `/**` matches descendants at any depth and
excludes the path itself. Limit ref patterns to branches and tags whose workflow
content you trust. An image path of `**` covers every image repository in the
workspace, including ones created later. Test your matches before saving. When
generating the workflow snippet, keep the GitHub repository and workflow
bindings exact.

The example uses `.github/workflows/publish.yml` and a rule named
`publish-images` that grants push access to `team/api` for pushes to
`refs/heads/main` in the `release` environment. Include all image repositories
the job needs on the same registry host in the rule.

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
      - uses: AFK-surf/monoid-garden-releases/actions/registry-login@6b318e565a595b9555a29d0ac5992770d331a799
        with:
          workspace: example-workspace
          rule: publish-images
      - run: |
          image=monoid.garden/example-workspace/team/api:v1
          docker build -t "$image" .
          docker push "$image"
```

For a pull-only job, grant pull access and run `docker pull`. Match the job's
environment in the rule, or omit it from both. For self-hosted Garden, set the
optional `origin` input to its HTTPS origin and use its host and port in image
references.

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
