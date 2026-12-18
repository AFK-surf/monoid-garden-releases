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
