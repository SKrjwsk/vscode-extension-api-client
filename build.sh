#!/usr/bin/env bash
# Packs the extension into dist/<publisher>.<name>-<version>.vsix without vsce or npm,
# then copies it to the repository root, replacing older versions there.
# Usage: ./build.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
# Allowlist of files packed into the extension; tests, docs sources and build output stay out.
INCLUDED=(
    package.json README.md CHANGELOG.md LICENSE
    extension.js commands.js environments.js format-json.js git-index.js http-send.js redact.js
    request-model.js request-panels.js request-store.js request-tree.js run-folder.js
    safe-fs.js send-pipeline.js settings.js variables.js
    media/icon.svg media/icon.png media/webview.js media/webview.css
    media/logo-light.svg media/logo-dark.svg media/request-tab.svg media/how-it-works.svg
)

# values from package.json go into XML
manifest_field() {
    node -e 'const value = require(process.argv[1])[process.argv[2]]; const field = process.argv[3] ? value[process.argv[3]] : value; process.stdout.write(String(field).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"))' "$ROOT/package.json" "$1" "${2:-}"
}

NAME="$(manifest_field name)"
VERSION="$(manifest_field version)"
PUBLISHER="$(manifest_field publisher)"
DISPLAY_NAME="$(manifest_field displayName)"
DESCRIPTION="$(manifest_field description)"
ENGINE="$(manifest_field engines vscode)"

# explicit template: macOS mktemp without one ignores TMPDIR
STAGING="$(mktemp -d "${TMPDIR:-/tmp}/api-client-build.XXXXXX")"
trap 'rm -rf "$STAGING"' EXIT
mkdir "$STAGING/extension"
for file in "${INCLUDED[@]}"; do
    # zip stores the target of a symlink, so a link in the package would pack any file of the user
    if [ -L "$ROOT/$file" ] || [ ! -f "$ROOT/$file" ]; then
        echo "Missing file or symlink, refusing to pack: $ROOT/$file" >&2
        exit 1
    fi
    mkdir -p "$STAGING/extension/$(dirname "$file")"
    cp "$ROOT/$file" "$STAGING/extension/$file"
done

cat > "$STAGING/extension.vsixmanifest" <<XML
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="$NAME" Version="$VERSION" Publisher="$PUBLISHER" />
    <DisplayName>$DISPLAY_NAME</DisplayName>
    <Description xml:space="preserve">$DESCRIPTION</Description>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="$ENGINE" />
    </Properties>
    <Icon>extension/media/icon.png</Icon>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/media/icon.png" Addressable="true" />
  </Assets>
</PackageManifest>
XML

cat > "$STAGING/[Content_Types].xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".css" ContentType="text/css" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".png" ContentType="image/png" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
XML

mkdir -p "$ROOT/dist"
PACKAGE="$PUBLISHER.$NAME-$VERSION.vsix"
OUTPUT="$ROOT/dist/$PACKAGE"
rm -f "$OUTPUT"
(cd "$STAGING" && zip -qrX "$OUTPUT" "[Content_Types].xml" extension.vsixmanifest extension)

# exactly one package in the repository root: the current version
rm -f "$ROOT/$PUBLISHER.$NAME"-*.vsix
cp "$OUTPUT" "$ROOT/$PACKAGE"
echo "$ROOT/$PACKAGE"
