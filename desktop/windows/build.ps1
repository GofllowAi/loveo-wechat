# 打包 Windows 桌面版：dist\loveo-<版本>-windows-x64.zip（解压后双击 loveo.exe）
#
#   pwsh desktop/windows/build.ps1
#   pwsh desktop/windows/build.ps1 -NodeExe C:\path\to\node.exe
#
# 需要 .NET 8 SDK；App 里自带一份 node 运行时和 .NET 运行时，用户不需要装任何东西。
# 运行时需要 WebView2（Windows 11 自带，Windows 10 绝大多数也已经装好）。
param(
  [string]$NodeExe = (Get-Command node).Source,
  [string]$Arch = "x64"
)
$ErrorActionPreference = "Stop"
$root = (Resolve-Path "$PSScriptRoot\..\..").Path
$version = (Get-Content "$root\package.json" -Raw | ConvertFrom-Json).version
$out = Join-Path $root "dist\loveo-windows-$Arch"
Write-Host "→ 打包 loveo $version（windows-$Arch）"
if (Test-Path $out) { Remove-Item -Recurse -Force $out }

# 1. 原生外壳（自带 .NET 运行时，单文件）
dotnet publish "$PSScriptRoot\NianNian.csproj" -c Release -r "win-$Arch" --self-contained true `
  -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:Version=$version -o $out
if ($LASTEXITCODE -ne 0) { throw "dotnet publish 失败" }

# 2. 程序本体
$app = Join-Path $out "app"
New-Item -ItemType Directory -Force $app | Out-Null
foreach ($item in "bin", "src", "personas", "examples", "integrations", "package.json", "LICENSE", "README.md", "README.en.md") {
  Copy-Item -Recurse -Force (Join-Path $root $item) $app
}
if (Test-Path "$root\node_modules") { Copy-Item -Recurse -Force "$root\node_modules" $app }

# 3. node 运行时
Copy-Item -Force $NodeExe (Join-Path $out "node.exe")

# 4. 压缩包
$zip = Join-Path $root "dist\loveo-$version-windows-$Arch.zip"
if (Test-Path $zip) { Remove-Item -Force $zip }
Compress-Archive -Path "$out\*" -DestinationPath $zip
Write-Host "✓ $zip"
