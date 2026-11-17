param([string]$ConfigPath = 'docker/.env.docker', [string]$PrivateDirectory = 'output/task-015/private', [int]$AppPort = 3000)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $repo
$config = [IO.Path]::GetFullPath((Join-Path $repo $ConfigPath))
$private = [IO.Path]::GetFullPath((Join-Path $repo $PrivateDirectory))
if ((Test-Path -LiteralPath $config) -or (Test-Path -LiteralPath $private)) { throw 'Configuration already exists; refusing to replace persistent secrets. Reuse it or choose a new explicit directory/project.' }
if ($AppPort -lt 1 -or $AppPort -gt 65535) { throw 'Invalid port.' }
New-Item -ItemType Directory -Path $private -Force | Out-Null
$utf8 = New-Object Text.UTF8Encoding($false)
function Write-Private([string]$Name, [string]$Value) { [IO.File]::WriteAllText((Join-Path $private $Name), $Value, $utf8) }
function New-Secret { $bytes = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes); return [Convert]::ToBase64String($bytes) }
$password = (New-Secret).Replace('+','-').Replace('/','_').TrimEnd('=')
$destination = [guid]::NewGuid().ToString()
Write-Private 'db-password' $password
Write-Private 'connection-keys.json' (@{ activeVersion='v1'; keys=@{ v1=(New-Secret) } } | ConvertTo-Json)
Write-Private 'erp-targets.json' '[]'
Write-Private 'synthetic-account.json' (@{ email='task015@example.invalid'; password=(New-Secret); erpDestinationId=$destination } | ConvertTo-Json)
$jwt = New-Secret; $admin = New-Secret; $mock = New-Secret; $hmac = New-Secret
Write-Private 'database.env' "DATABASE_URL=postgresql://omnihub:${password}@db:5432/omnihub_task015`n"
Write-Private 'mock.env' @"
MOCK_ERP_ADMIN_TOKEN=$mock
ERP_WEBHOOK_SECRET=$hmac
MOCK_ERP_HOST=0.0.0.0
MOCK_ERP_PORT=3002
HUB_ERP_ALLOWED_ORIGINS=http://app:3000
HUB_ERP_WEBHOOK_URL=http://app:3000/api/webhooks/erp-stock/$destination
"@
Write-Private 'runtime.env' @"
NODE_ENV=development
DATABASE_URL=postgresql://omnihub:${password}@db:5432/omnihub_task015
JWT_SECRET=$jwt
HUB_ADMIN_TOKEN=$admin
MOCK_ERP_ADMIN_TOKEN=$mock
ERP_WEBHOOK_SECRET=$hmac
PUBLIC_HUB_URL=http://localhost:$AppPort
PUBLIC_DASHBOARD_URL=http://localhost:$AppPort
CORS_ORIGINS=http://localhost:$AppPort
CLOUDFLARE_TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA
CONNECTIONS_ENABLED=true
ERP_ALLOWED_ORIGINS=http://mock-erp:3002
"@
[IO.File]::WriteAllText($config, "DOCKER_PRIVATE_DIR=$($private.Replace('\','/'))`nAPP_PORT=$AppPort`nVITE_TURNSTILE_SITE_KEY=1x00000000000000000000AA`n", $utf8)
Write-Output 'Docker configuration created; secrets are in the ignored private directory. No legacy configuration was read.'
