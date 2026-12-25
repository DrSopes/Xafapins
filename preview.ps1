$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$venvPython = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
if (Test-Path -LiteralPath $venvPython) {
    $pythonCmd = $venvPython
} elseif (Get-Command python -ErrorAction SilentlyContinue) {
    $pythonCmd = 'python'
} else {
    throw 'Python 3.12+ not found. Install Python and dependencies from requirements.txt first.'
}

if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'dist\data\spain.json')) {
    $dir = 'dist'
} elseif (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'web\data\spain.json')) {
    $dir = 'web'
} else {
    Write-Warning 'No generated forecast data found in dist/ or web/data/. Run download_meteo.py and predict_engine.py first (see README.md).'
    $dir = 'web'
}

Write-Host "Xafapins ($dir): http://127.0.0.1:8000 — press Ctrl+C to stop."
& $pythonCmd -m http.server 8000 --bind 127.0.0.1 --directory $dir
