# install-script-offline-packager

Turns a link to an install script into a ZIP you can carry into an offline network.

Live: https://urlcallapp.github.io/install-script-offline-packager/

## What it does

1. Reads the install script (bash or PowerShell) and finds the URLs it downloads.
2. Resolves the variables in those URLs (version, target, registry, release tag) using the
   script's own defaults, the npm registry and the GitHub releases API.
3. Lets you pick OS/arch targets, several at once.
4. Downloads the packages and writes a ZIP with the original script, the packages, a manifest
   with checksums, and a generated installer per target.

## What runs where

A static page can only read a URL that sends a CORS header. Measured on the real endpoints:

| host | readable in the browser |
| --- | --- |
| raw.githubusercontent.com | yes |
| registry.npmjs.org (tarballs and metadata) | yes |
| api.github.com | yes |
| github.com/.../releases/download/... | no (no CORS header) |
| opencode.ai/install, opencode.ai/browse/install.ps1 | no (the redirect response has no CORS header) |

So the page downloads what it is allowed to and marks the rest.

Two ways to finish a bundle on a machine with internet:

- the ZIP the page produced already carries `fetch-bundle.sh` / `fetch-bundle.ps1`, which
  download the missing files and re-zip the whole bundle;
- or skip the ZIP download entirely and save `make-bundle.sh` / `make-bundle.ps1` from the
  page. One script, nothing else needed: it carries the bundle skeleton inside itself,
  downloads every package, verifies each SHA-256 and writes `<app>-<version>-offline.zip`.

## Bundle layout

```
<tool>-<version>/
  manifest.json          targets, files, urls, checksums, status
  README.txt             what is inside, how to install, what is not covered
  scripts/install.sh     the original script, unchanged
  packages/<target>/...  the package files
  install-<target>.sh    verifies the checksum, extracts, installs the binary
  install-<target>.ps1   same for Windows
  fetch-bundle.sh        downloads missing files, re-zips the bundle
  fetch-bundle.ps1       same for Windows
```

The page can also emit `make-bundle.sh` / `make-bundle.ps1`, which build the whole bundle from
scratch without a ZIP download.

## Tests

```
node test/unit.mjs      analyzer, variable resolution, zip, archive inspection, bundle text
node test/e2e.mjs       real opencode install.sh and browse install.ps1 end to end
node test/e2e-table.mjs terminal-browser install plus the generated make-bundle.sh
node test/browser.mjs   the real page in headless Chrome, including a downloaded ZIP
```

The e2e suite runs the real opencode installer with a `curl` shim and checks that the URL it
downloads is the URL the analyzer resolved, then installs from the bundle with the network
pointed at a dead proxy and runs the installed binary.
