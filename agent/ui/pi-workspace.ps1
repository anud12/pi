# Launch the Ratatui workspace from the caller's current project directory.
$ErrorActionPreference = 'Stop'
$frameView = $args.Count -gt 0 -and $args[0] -eq '-FrameView'
$piArgs = @(if ($frameView) { $args | Select-Object -Skip 1 } else { $args })
$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) {
    throw 'Pi Workspace requires Node.js 24 or newer on PATH.'
}

$frontend = Join-Path $PSScriptRoot 'frontend'
$binaryName = if ($env:OS -eq 'Windows_NT') { 'pi-ui.exe' } else { 'pi-ui' }
$defaultBinary = Join-Path (Join-Path $frontend 'target/debug') $binaryName
if ($frameView) {
    # Use a separate target so an open normal Workspace cannot lock this build.
    $cargo = Get-Command cargo -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $traceTarget = Join-Path $frontend 'target/frame-trace'
    & $cargo.Source build --manifest-path (Join-Path $frontend 'Cargo.toml') --locked --target-dir $traceTarget
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $previousBinary = $env:PI_UI_BINARY
    $previousView = $env:PI_UI_FRAME_VIEW
    try {
        $env:PI_UI_BINARY = Join-Path (Join-Path $traceTarget 'debug') $binaryName
        $env:PI_UI_FRAME_VIEW = '1'
        & $node.Source (Join-Path $PSScriptRoot 'workspace.ts') @piArgs
        exit $LASTEXITCODE
    } finally {
        $env:PI_UI_BINARY = $previousBinary
        $env:PI_UI_FRAME_VIEW = $previousView
    }
}
if (-not $env:PI_UI_BINARY -and -not (Test-Path -LiteralPath $defaultBinary -PathType Leaf)) {
    $cargo = Get-Command cargo -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $cargo) {
        throw 'Cargo is required to build Pi Workspace on first run. Install Rust or set PI_UI_BINARY to an existing build.'
    }
    & $cargo.Source build --manifest-path (Join-Path $frontend 'Cargo.toml') --locked
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

& $node.Source (Join-Path $PSScriptRoot 'workspace.ts') @piArgs
exit $LASTEXITCODE
