# Liga o JARVIS: carrega jarvis.env.local, sobe o bridge + a interface e abre
# uma janela própria do Chrome/Edge (modo aplicativo) quando estiver pronto.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$configFile = Join-Path $PSScriptRoot 'jarvis.env.local'
if (Test-Path $configFile) {
    foreach ($line in Get-Content $configFile) {
        if ($line -match '^\s*([A-Z_]+)\s*=\s*(.*?)\s*$' -and $Matches[2] -ne '') {
            Set-Item "env:$($Matches[1])" $Matches[2]
        }
    }
}

if ($env:ELEVENLABS_API_KEY) {
    Write-Host 'ElevenLabs: chave carregada (voz e reconhecimento da ElevenLabs).' -ForegroundColor Green
} else {
    Write-Host 'ElevenLabs: sem chave - usando a voz e o reconhecimento do navegador.' -ForegroundColor Yellow
}

# Abre a janela assim que a interface responder.
Start-Job -ScriptBlock {
    $url = 'http://localhost:5173'
    for ($i = 0; $i -lt 60; $i++) {
        try { Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 2 | Out-Null; break } catch { Start-Sleep 1 }
    }
    $browsers = @(
        "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
        "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
        "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
        "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
    )
    $exe = $browsers | Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($exe) { Start-Process $exe "--app=$url --window-size=1400,900" } else { Start-Process $url }
} | Out-Null

npm start
