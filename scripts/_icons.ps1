# Replace Capacitor's default launcher / foreground / splash images with the Ashen Oath icon.
# Overwrites each existing PNG in place at the same pixel dimensions so the resource layout is unchanged.
Add-Type -AssemblyName System.Drawing
$root = Split-Path -Parent $PSScriptRoot
$srcPath = Join-Path $root 'artifacts\icon-256.png'
$res = Join-Path $root 'android\app\src\main\res'
$src = [System.Drawing.Image]::FromFile($srcPath)

function New-Canvas([int]$w, [int]$h, $bg, [double]$pad) {
  $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  if ($null -eq $bg) { $g.Clear([System.Drawing.Color]::Transparent) } else { $g.Clear($bg) }
  $side = [int]([Math]::Min($w, $h) * $pad)
  $x = [int](($w - $side) / 2); $y = [int](($h - $side) / 2)
  $g.DrawImage($src, $x, $y, $side, $side)
  $g.Dispose()
  return $bmp
}

# Sample the icon's corner colour for the adaptive background and the splash backdrop.
$probe = New-Object System.Drawing.Bitmap($srcPath)
$c = $probe.GetPixel(3, 3)
$probe.Dispose()
$bgHex = ('#{0:X2}{1:X2}{2:X2}' -f $c.R, $c.G, $c.B)
$bgCol = [System.Drawing.Color]::FromArgb(255, $c.R, $c.G, $c.B)
Write-Output "icon backdrop colour: $bgHex"

$changed = 0
# App icons: filled edge to edge (legacy), padded to the adaptive safe zone for foreground layers.
foreach ($f in Get-ChildItem $res -Recurse -File -Filter 'ic_launcher*.png') {
  $img = [System.Drawing.Image]::FromFile($f.FullName)
  $w = $img.Width; $h = $img.Height; $img.Dispose()
  $isFg = $f.Name -like '*foreground*'
  $bmp = New-Canvas $w $h ($(if ($isFg) { $null } else { $bgCol })) ($(if ($isFg) { 0.62 } else { 0.94 }))
  $bmp.Save($f.FullName, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose(); $changed++
  Write-Output ("icon " + $f.Directory.Name + "\" + $f.Name + " " + $w + "x" + $h)
}
# Splash screens: dark backdrop with the icon centred.
foreach ($f in Get-ChildItem $res -Recurse -File -Filter 'splash.png') {
  $img = [System.Drawing.Image]::FromFile($f.FullName)
  $w = $img.Width; $h = $img.Height; $img.Dispose()
  $pad = [Math]::Min(0.42, [Math]::Min($w, $h) * 2.2 / [Math]::Max($w, $h))
  $bmp = New-Canvas $w $h $bgCol ([Math]::Max(0.3, $pad))
  $bmp.Save($f.FullName, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose(); $changed++
  Write-Output ("splash " + $f.Directory.Name + " " + $w + "x" + $h)
}
$src.Dispose()
# Adaptive icon background colour resource
$bgXml = Join-Path $res 'values\ic_launcher_background.xml'
@"
<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">$bgHex</color>
</resources>
"@ | Set-Content -Path $bgXml -Encoding ASCII
Write-Output "done, $changed images written"
