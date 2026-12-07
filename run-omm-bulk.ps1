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
if (-not [int]::TryParse($countText, [ref]$count) -or $count -lt 0) {
  throw "请输入大于等于 0 的整数，0 表示处理全部剩余邮箱"
}
$startMail = (Read-Host "起始邮箱（留空从第一个可用邮箱开始）").Trim()

$securePassword = Read-Host "Hark 注册密码" -AsSecureString
if ($securePassword.Length -eq 0) {
  $securePassword.Dispose()
  throw "注册密码不能为空"
}

$secureToken = Read-Host "OMM API Token" -AsSecureString
if ($secureToken.Length -eq 0) {
  $securePassword.Dispose()
  $secureToken.Dispose()
  throw "API Token 不能为空"
}

function Convert-SecureValueToPlainText {
  param([System.Security.SecureString]$Value)
  $valuePointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Value)
  try {
    return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($valuePointer)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($valuePointer)
  }
}

$passwordText = Convert-SecureValueToPlainText $securePassword
$tokenText = Convert-SecureValueToPlainText $secureToken
if ([string]::IsNullOrEmpty($passwordText) -or [string]::IsNullOrEmpty($tokenText)) {
  $passwordText = $null
  $tokenText = $null
  $securePassword.Dispose()
  $secureToken.Dispose()
  throw "注册密码和 API Token 不能为空"
}

$savedHarkPassword = $env:HARK_PASSWORD
$savedOmmBaseUrl = $env:OMM_BASE_URL
$savedOmmApiToken = $env:OMM_API_TOKEN
$locationPushed = $false
$nodeExitCode = 1
try {
  $env:HARK_PASSWORD = $passwordText
  $env:OMM_BASE_URL = $baseUrl
  $env:OMM_API_TOKEN = $tokenText
  Push-Location -LiteralPath $scriptDir
  $locationPushed = $true
  $nodeArgs = @("--count", $count, "--inbox", "omm")
  if ($startMail) {
    $nodeArgs += @("--start-mail", $startMail)
  }
  & node $bulkScriptPath @nodeArgs
  $nodeExitCode = $LASTEXITCODE
} finally {
  if ($locationPushed) {
    Pop-Location
  }
  if ($null -eq $savedHarkPassword) {
    Remove-Item Env:HARK_PASSWORD -ErrorAction SilentlyContinue
  } else {
    $env:HARK_PASSWORD = $savedHarkPassword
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
  $passwordText = $null
  $tokenText = $null
  $securePassword.Dispose()
  $secureToken.Dispose()
}

if ($nodeExitCode -ne 0) {
  exit $nodeExitCode
}
