# release.ps1
Write-Host "========================================" -ForegroundColor Cyan
Write-Host "BungaaCord Desktop - Сборка с публикацией"
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""

# Загрузка переменных из .env.build
if (Test-Path ".env.build") {
    Get-Content ".env.build" | ForEach-Object {
        if ($_ -match "^\s*([^=]+)=(.*)") {
            [Environment]::SetEnvironmentVariable($matches[1], $matches[2], "Process")
        }
    }
}

$GH_TOKEN = [Environment]::GetEnvironmentVariable("GH_TOKEN")
if (-not $GH_TOKEN) {
    Write-Host "Ошибка: GH_TOKEN не найден в .env.build" -ForegroundColor Red
    exit 1
}
Write-Host "GH_TOKEN Found!"

# Установка зависимостей
npm install
if ($LASTEXITCODE -ne 0) {
    Write-Host "Ошибка: npm install" -ForegroundColor Red
    exit 1
}
Write-Host "npm install success"

# Сборка с публикацией
$env:GH_TOKEN = $GH_TOKEN

npm run build-and-publish
if ($LASTEXITCODE -ne 0) {
    Write-Host "Ошибка: публикация релиза" -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host "Сборка и публикация завершены успешно!" -ForegroundColor Green
