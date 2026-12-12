param(
  [int]$Port = 8765
)

$Root = $PSScriptRoot
$Prefix = "http://localhost:$Port/"

$MimeTypes = @{
  ".html" = "text/html; charset=utf-8"
  ".css"  = "text/css; charset=utf-8"
  ".js"   = "application/javascript; charset=utf-8"
  ".mjs"  = "application/javascript; charset=utf-8"
  ".json" = "application/json; charset=utf-8"
  ".svg"  = "image/svg+xml"
  ".png"  = "image/png"
  ".jpg"  = "image/jpeg"
  ".jpeg" = "image/jpeg"
  ".webp" = "image/webp"
  ".ico"  = "image/x-icon"
}

$Listener = New-Object System.Net.HttpListener
$Listener.Prefixes.Add($Prefix)
$Listener.Start()

Write-Host "Study Quest server running at $Prefix" -ForegroundColor Green
Write-Host "  Child App : ${Prefix}index.html"
Write-Host "  Admin UI  : ${Prefix}admin.html"
Write-Host "Press Ctrl+C to stop."

Start-Process "${Prefix}admin.html"

try {
  while ($Listener.IsListening) {
    $Context = $Listener.GetContext()
    $Req = $Context.Request
    $Res = $Context.Response

    $RelPath = [System.Uri]::UnescapeDataString($Req.Url.AbsolutePath.TrimStart('/'))
    if ([string]::IsNullOrWhiteSpace($RelPath)) { $RelPath = "index.html" }

    $FullPath = [System.IO.Path]::GetFullPath((Join-Path $Root $RelPath))
    if (-not $FullPath.StartsWith($Root, [System.StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path $FullPath -PathType Leaf)) {
      $Res.StatusCode = 404
      $Bytes = [System.Text.Encoding]::UTF8.GetBytes("404 Not Found")
      $Res.OutputStream.Write($Bytes, 0, $Bytes.Length)
      $Res.Close()
      continue
    }

    $Ext = [System.IO.Path]::GetExtension($FullPath).ToLowerInvariant()
    $Res.ContentType = if ($MimeTypes.ContainsKey($Ext)) { $MimeTypes[$Ext] } else { "application/octet-stream" }
    $Res.Headers.Add("Cache-Control", "no-store")
    $FileBytes = [System.IO.File]::ReadAllBytes($FullPath)
    $Res.ContentLength64 = $FileBytes.Length
    $Res.OutputStream.Write($FileBytes, 0, $FileBytes.Length)
    $Res.Close()
  }
} finally {
  $Listener.Stop()
  $Listener.Close()
}
