$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$root = Join-Path $repo ('output/docker-meli-config-tests/' + [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($root) | Out-Null
$utf8 = New-Object Text.UTF8Encoding($false)
$script = Join-Path $repo 'docker/configure-meli.ps1'
$secret = 'Synthetic-Meli-App-Secret-Only-12345'
$origin = 'https://hub.example.invalid'
$baseRuntime = "NODE_ENV=development`nPUBLIC_HUB_URL=$origin`nPUBLIC_DASHBOARD_URL=$origin`nCORS_ORIGINS=$origin`nJWT_SECRET=keep-existing-jwt`nDATABASE_URL=keep-existing-database`nCONNECTIONS_ENABLED=true`n"
$baseSource = "MELI_APP_ID=123456789`nMELI_CLIENT_SECRET='$secret' # local test only`nMELI_REDIRECT_URI=$origin/api/oauth/meli/callback`nJWT_SECRET=do-not-import-this`nMELI_REFRESH_TOKEN=do-not-import-this`nCONNECTION_KEYS_FILE=do-not-import-this`n"
$passed = 0
function Assert-True([bool]$Condition, [string]$Message) { if (!$Condition) { throw $Message } }
function Invoke-Case([string]$Name, [string]$Source, [string]$Runtime = $baseRuntime, [bool]$Valid = $true, [bool]$CheckOnly = $false, [bool]$MissingKey = $false) {
  $folder = Join-Path $root $Name
  $private = Join-Path $folder 'private with spaces'
  [IO.Directory]::CreateDirectory($private) | Out-Null
  $config = Join-Path $folder 'docker.env'; $envFile = Join-Path $folder 'source.env'
  $target = Join-Path $private 'runtime.env'; $key = Join-Path $private 'connection-keys.json'
  [IO.File]::WriteAllText($config, "DOCKER_PRIVATE_DIR=$private`n", $utf8)
  [IO.File]::WriteAllText($envFile, $Source, $utf8)
  [IO.File]::WriteAllText($target, $Runtime, $utf8)
  $keyText = '{"activeVersion":"v1","keys":{"v1":"synthetic-test-preserve-byte-for-byte"}}'
  if (!$MissingKey) { [IO.File]::WriteAllText($key, $keyText, $utf8) }
  $arguments = @('-NoProfile', '-File', $script, '-EnvFile', $envFile, '-ConfigPath', $config)
  if ($CheckOnly) { $arguments += '-Check' }
  $ErrorActionPreference = 'Continue'
  $captured = (& powershell @arguments 2>&1 | Out-String); $exitCode = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  Assert-True (($exitCode -eq 0) -eq $Valid) "$Name returned an unexpected exit code."
  Assert-True (!$captured.Contains($secret)) "$Name exposed a secret in command output."
  $after = [IO.File]::ReadAllText($target)
  if (!$Valid -or $CheckOnly) {
    Assert-True ($after -ceq $Runtime) "$Name changed runtime during validation/rejection."
    Assert-True (!(Test-Path -LiteralPath (Join-Path $private 'access-backups'))) "$Name created a backup despite no mutation."
  } else {
    Assert-True ($after.Contains("MELI_CLIENT_SECRET=$secret")) "$Name did not copy the app secret."
    Assert-True ($after.Contains('CONNECTION_KEYS_FILE=/run/secrets/connection-keys')) "$Name did not select the mounted keyring."
    Assert-True ($after.Contains('JWT_SECRET=keep-existing-jwt') -and $after.Contains('DATABASE_URL=keep-existing-database')) "$Name changed unrelated settings."
    Assert-True (!$after.Contains('do-not-import-this') -and !$after.Contains('MELI_REFRESH_TOKEN')) "$Name copied non-allowlisted settings."
    $backups = @(Get-ChildItem -LiteralPath (Join-Path $private 'access-backups') -File)
    Assert-True ($backups.Count -eq 1 -and [IO.File]::ReadAllText($backups[0].FullName) -ceq $Runtime) "$Name failed to preserve the prior runtime."
    $ErrorActionPreference = 'Continue'
    $repeatOutput = (& powershell @arguments 2>&1 | Out-String); $repeatExit = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    Assert-True ($repeatExit -eq 0 -and !$repeatOutput.Contains($secret)) "$Name failed idempotent reconfiguration."
    Assert-True ([IO.File]::ReadAllText($target) -ceq $after) "$Name changed values on repeated configuration."
    Assert-True (@(Get-ChildItem -LiteralPath (Join-Path $private 'access-backups') -File).Count -eq 1) "$Name created another backup without a change."
  }
  if (!$MissingKey) { Assert-True ([IO.File]::ReadAllText($key) -ceq $keyText) "$Name replaced encryption keys." }
  Assert-True ([IO.File]::ReadAllText($envFile) -ceq $Source) "$Name changed the source .env."
  $script:passed++
  Write-Output "PASS $Name"
}
Invoke-Case 'check-only' $baseSource -CheckOnly $true
Invoke-Case 'apply-and-repeat' $baseSource
Invoke-Case 'missing-secret' ($baseSource.Replace("MELI_CLIENT_SECRET='$secret' # local test only`n", '')) -Valid $false
Invoke-Case 'placeholder' ($baseSource.Replace($secret, 'SUBSTITUIR_PELA_CHAVE')) -Valid $false
Invoke-Case 'duplicate-source' ($baseSource + "MELI_APP_ID=987654321`n") -Valid $false
Invoke-Case 'wrong-callback-host' ($baseSource.Replace("MELI_REDIRECT_URI=$origin", 'MELI_REDIRECT_URI=https://other.example.invalid')) -Valid $false
Invoke-Case 'callback-query' ($baseSource.Replace('/callback', '/callback?unexpected=1')) -Valid $false
Invoke-Case 'callback-trailing-slash' ($baseSource.Replace('/callback', '/callback/')) -Valid $false
Invoke-Case 'production' $baseSource ($baseRuntime.Replace('NODE_ENV=development', 'NODE_ENV=production')) -Valid $false
Invoke-Case 'missing-keyring' $baseSource -Valid $false -MissingKey $true
Invoke-Case 'duplicate-runtime' $baseSource ($baseRuntime + "CONNECTION_KEYS_FILE=first`nCONNECTION_KEYS_FILE=second`n") -Valid $false
Invoke-Case 'no-env-substitution' ($baseSource.Replace($secret, '$UNRELATED_SECRET')) -Valid $false
Write-Output "$passed configuration cases passed; no real credentials, containers or databases were used."
