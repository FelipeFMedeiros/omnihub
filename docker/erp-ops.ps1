param(
  [Parameter(Mandatory = $true)][string]$WorkspaceId,
  [Parameter(Mandatory = $true)][ValidateSet('inventory', 'orders', 'adjust', 'reconcile-check', 'reconcile')][string]$Action,
  [string]$DestinationId = '',
  [string]$Sku = '',
  [int]$Delta = 0,
  [string]$MovementId = '',
  [switch]$ConfirmReconcile,
  [string]$ConfigPath = 'docker/.env.docker',
  [string]$ProjectName = ''
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$config = if ([IO.Path]::IsPathRooted($ConfigPath)) { [IO.Path]::GetFullPath($ConfigPath) } else { [IO.Path]::GetFullPath((Join-Path $repo $ConfigPath)) }
if (!(Test-Path -LiteralPath $config -PathType Leaf)) { throw 'Docker configuration file not found.' }

$cmdArgs = @('compose', '--env-file', $config)
if ($ProjectName) { $cmdArgs += @('-p', $ProjectName) }
$cmdArgs += @('-f', (Join-Path $PSScriptRoot 'compose.integrated.yml'), 'exec', '-T', 'app', 'bun', 'apps/hub-api/scripts/docker-erp-ops.ts', '--action', $Action, '--workspace', $WorkspaceId)
if ($DestinationId) { $cmdArgs += @('--destination', $DestinationId) }
if ($Action -eq 'adjust') {
  if (!$Sku -or $Delta -lt 1) { throw 'Action adjust requires -Sku and positive -Delta.' }
  $cmdArgs += @('--sku', $Sku, '--delta', [string]$Delta)
  if ($MovementId) { $cmdArgs += @('--movement-id', $MovementId) }
}
if ($ConfirmReconcile) { $cmdArgs += '--confirm-reconcile' }

& docker @cmdArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
