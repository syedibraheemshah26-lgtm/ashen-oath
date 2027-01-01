Add-Type -AssemblyName System.Drawing
$outDir = Join-Path (Get-Location) 'artifacts\icon'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$sizes = 256,128,64,48,32,16
foreach ($s in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap $s, $s
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.TextRenderingHint = 'AntiAliasGridFit'
  $g.Clear([System.Drawing.Color]::FromArgb(255, 11, 11, 13))
  $pad = [float]($s * 0.075)
  $r = [float]($s * 0.36)
  $cx = [float]($s / 2.0); $cy = [float]($s / 2.0)
  $red = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 229, 70, 45))
  $g.FillEllipse($red, $cx - $r, $cy - $r, $r * 2, $r * 2)
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 240, 234, 223)), ([float][Math]::Max(1.0, $s * 0.012))
  $g.DrawRectangle($pen, $pad, $pad, $s - $pad * 2, $s - $pad * 2)
  $font = New-Object System.Drawing.Font('Yu Mincho', [float]($s * 0.46), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $ink = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 11, 11, 13))
  $fmt = New-Object System.Drawing.StringFormat
  $fmt.Alignment = 'Center'; $fmt.LineAlignment = 'Center'
  $rect = New-Object System.Drawing.RectangleF 0, ([float]($s * 0.015)), $s, $s
  $g.DrawString([string][char]0x8A93, $font, $ink, $rect, $fmt)
  $g.Dispose()
  $bmp.Save((Join-Path $outDir ("icon-" + $s + ".png")), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}
Get-ChildItem $outDir | Select-Object Name, Length
