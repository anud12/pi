#!/usr/bin/env pwsh
& (Join-Path $PSScriptRoot '../ui/pi-workspace.ps1') @args
exit $LASTEXITCODE
