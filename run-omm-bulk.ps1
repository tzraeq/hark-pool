$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$bulkScriptPath = Join-Path $scriptDir "bulk.js"
if (-not (Test-Path -LiteralPath $bulkScriptPath -PathType Leaf)) {
  throw "脚本目录中未找到 bulk.js"
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "PATH 中未找到 Node.js"
}

$baseUrl = (Read-Host "OMM 服务 URL").Trim()
if ([string]::IsNullOrWhiteSpace($baseUrl)) {
  throw "服务 URL 不能为空"
}

$countText = Read-Host "本次创建数量"
$count = 0
if (-not [int]::TryParse($countText, [ref]$count) -or $count -lt 1) {
  throw "请输入大于 0 的整数"
}

$secureToken = Read-Host "OMM API Token" -AsSecureString
if ($secureToken.Length -eq 0) {
  throw "API Token 不能为空"
}
$tokenPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
try {
  $tokenText = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($tokenPointer)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($tokenPointer)
}

$savedOmmBaseUrl = $env:OMM_BASE_URL
$savedOmmApiToken = $env:OMM_API_TOKEN
$locationPushed = $false
$nodeExitCode = 1
try {
  $env:OMM_BASE_URL = $baseUrl
  $env:OMM_API_TOKEN = $tokenText
  Push-Location -LiteralPath $scriptDir
  $locationPushed = $true
  & node $bulkScriptPath --count $count --inbox omm
  $nodeExitCode = $LASTEXITCODE
} finally {
  if ($locationPushed) {
    Pop-Location
  }
  if ($null -eq $savedOmmBaseUrl) {
    Remove-Item Env:OMM_BASE_URL -ErrorAction SilentlyContinue
  } else {
    $env:OMM_BASE_URL = $savedOmmBaseUrl
  }
  if ($null -eq $savedOmmApiToken) {
    Remove-Item Env:OMM_API_TOKEN -ErrorAction SilentlyContinue
  } else {
    $env:OMM_API_TOKEN = $savedOmmApiToken
  }
  $tokenText = $null
  $secureToken.Dispose()
}

if ($nodeExitCode -ne 0) {
  exit $nodeExitCode
}
