# Launch the Ratatui workspace from the caller's current project directory.
$ErrorActionPreference = 'Stop'
$piArgs = $args
$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) {
    throw 'Pi Workspace requires Node.js 24 or newer on PATH.'
}

$frontend = Join-Path $PSScriptRoot 'frontend'
$binaryName = if ($env:OS -eq 'Windows_NT') { 'pi-ui.exe' } else { 'pi-ui' }
$defaultBinary = Join-Path (Join-Path $frontend 'target/debug') $binaryName
if (-not $env:PI_UI_BINARY -and -not (Test-Path -LiteralPath $defaultBinary -PathType Leaf)) {
    $cargo = Get-Command cargo -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $cargo) {
        throw 'Cargo is required to build Pi Workspace on first run. Install Rust or set PI_UI_BINARY to an existing build.'
    }
    & $cargo.Source build --manifest-path (Join-Path $frontend 'Cargo.toml') --locked
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

& $node.Source --disable-warning=MODULE_TYPELESS_PACKAGE_JSON (Join-Path $PSScriptRoot 'workspace.ts') @piArgs
exit $LASTEXITCODE
