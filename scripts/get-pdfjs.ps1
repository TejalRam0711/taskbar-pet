# Downloads Mozilla's pdf.js viewer (Apache-2.0), the editor for PDFs dropped on the pet, into public\pdfjs, where
# the build picks it up. Checks it against the release's published SHA-256 first. Run once, before building:
#   powershell -ExecutionPolicy Bypass -File .\scripts\get-pdfjs.ps1
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # the progress bar makes Invoke-WebRequest many times slower
$version = '6.5.438'
$sha256 = 'fcbe9ba21d9911843e3502adc178a7f549a524a4055f887bedc942e5490c6ba1'
$to = Join-Path $PSScriptRoot '..\public\pdfjs'
$work = Join-Path ([IO.Path]::GetTempPath()) "pdfjs-$version-$PID"
New-Item -ItemType Directory $work | Out-Null
try {
  $zip = Join-Path $work 'pdfjs.zip'
  Invoke-WebRequest -UseBasicParsing "https://github.com/mozilla/pdf.js/releases/download/v$version/pdfjs-$version-dist.zip" -OutFile $zip
  $got = (Get-FileHash $zip -Algorithm SHA256).Hash
  if ($got -ne $sha256) { throw "pdf.js: checksum $got doesn't match, not kept" }
  Expand-Archive $zip (Join-Path $work 'files')
  # Not needed to run it: source maps and the sample document.
  Get-ChildItem (Join-Path $work 'files') -Recurse -Include *.map, *.pdf | Remove-Item
  if (Test-Path $to) { Remove-Item -Recurse -Force $to }
  New-Item -ItemType Directory -Force (Split-Path $to) | Out-Null
  Move-Item (Join-Path $work 'files') $to
} finally { Remove-Item -Recurse -Force $work }
"pdf.js $version is ready in public\pdfjs"
