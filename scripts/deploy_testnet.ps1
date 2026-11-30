# One-click live HashKey Chain Testnet (133) deployment & proof script for AegisHSK.
# Prerequisites: Fund 0xC5c12d8411C0E1a7612340F0CBb76036Bfd02C4F with >= 0.05 HSK via https://faucet.hashkeychain.net/
$ErrorActionPreference = "Stop"
$cast = "$env:USERPROFILE\.foundry\bin\cast.exe"
$forge = "$env:USERPROFILE\.foundry\bin\forge.exe"
$keyFile = "C:\Users\DELL\.gemini\antigravity\scratch\survival-30d\.private\hsk_testnet_key.txt"
$repoRoot = Split-Path -Parent $PSScriptRoot

if (-not (Test-Path $keyFile)) {
  throw "Deployer key not found at $keyFile"
}

$pk = (Get-Content $keyFile -Raw).Trim()
$addr = (& $cast wallet address --private-key $pk).Trim()
$bal = [System.Numerics.BigInteger]::Parse((& $cast balance $addr --rpc-url https://testnet.hsk.xyz).Trim())
Write-Host "Deployer: $addr | Balance: $bal wei"

if ($bal -lt [System.Numerics.BigInteger]::Parse("20000000000000000")) {
  Write-Host "Insufficient testnet HSK (need >= 0.02 HSK)." -ForegroundColor Yellow
  Write-Host "1. Open https://faucet.hashkeychain.net/"
  Write-Host "2. Request testnet HSK for: $addr"
  Write-Host "3. Re-run: powershell -File scripts\deploy_testnet.ps1"
  exit 1
}

Push-Location "$repoRoot\contracts"
try {
  $env:DEPLOYER_PRIVATE_KEY = $pk
  & $forge script script/DeployAegis.s.sol:DeployAegis `
    --rpc-url https://testnet.hsk.xyz `
    --broadcast `
    --legacy `
    -vv
} finally {
  Remove-Item Env:DEPLOYER_PRIVATE_KEY -ErrorAction SilentlyContinue
  Pop-Location
}

Write-Host "`nBroadcast complete! Check contracts\broadcast\DeployAegis.s.sol\133\run-latest.json for exact addresses & TX hashes." -ForegroundColor Green
