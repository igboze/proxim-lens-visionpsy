param(
  [string]$Quant = "q4_k_m-imat",
  [int]$Port = 8080,
  [string]$BindHost = "127.0.0.1"
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$ModelPath = Join-Path $Root "models\VisionPsy2-850M-$Quant.gguf"
$MmprojPath = Join-Path $Root "models\mmproj-VisionPsy2-850M-q8.gguf"

if (-not (Test-Path $ModelPath) -or -not (Test-Path $MmprojPath)) {
  Write-Error "Missing GGUF weights in $Root\models. Download VisionPsy2-850M-$Quant.gguf and mmproj-VisionPsy2-850M-q8.gguf from huggingface.co/qvac/VisionPsy2-850M-GGUF first."
}

$ServerExe = Get-Command llama-server -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
if (-not $ServerExe) {
  $LocalExe = Get-ChildItem (Join-Path $Root ".llama-bin") -Filter "llama-server.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
  if ($LocalExe) { $ServerExe = $LocalExe }
}
if (-not $ServerExe) {
  Write-Error "llama-server.exe not found on PATH or in .llama-bin. Download ggml-org/llama.cpp Windows x64 binary release."
}

Write-Host "Starting QVAC VisionPsy2-850M on http://${BindHost}:${Port}/v1 using $ServerExe..."
$env:LLAMA_ARG_CHAT_TEMPLATE_KWARGS = '{"enable_thinking":false}'
& $ServerExe `
  --model $ModelPath `
  --mmproj $MmprojPath `
  --host $BindHost `
  --port $Port `
  --ctx-size 8192 `
  --image-min-tokens 64 `
  --image-max-tokens 16384 `
  --temp 0
