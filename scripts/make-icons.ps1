Add-Type -AssemblyName System.Drawing

function New-SquirclePath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Render-NexIcon([int]$size, [bool]$isTray) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $pad = [float]($size * 0.04)
    $boxSize = $size - ($pad * 2)
    $radius = [float]($boxSize * 0.24)
    $bgPath = New-SquirclePath $pad $pad $boxSize $boxSize $radius

    # Deep pure OLED black monochrome gradient
    $gradRect = New-Object System.Drawing.RectangleF($pad, $pad, $boxSize, $boxSize)
    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        $gradRect,
        [System.Drawing.Color]::FromArgb(255, 16, 16, 18),
        [System.Drawing.Color]::FromArgb(255, 2, 2, 3),
        90
    )
    $g.FillPath($bgBrush, $bgPath)

    # Subtle crisp monochrome rim highlight (visibly frames icon against dark taskbar)
    $penW = [Math]::Max(1.0, [float]($size * 0.016))
    $borderPad = $pad + ($penW / 2.0)
    $borderBox = $size - ($borderPad * 2)
    $borderPath = New-SquirclePath $borderPad $borderPad $borderBox $borderBox ([Math]::Max(1.0, $radius - $penW/2.0))
    $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(75, 255, 255, 255), $penW)
    $g.DrawPath($borderPen, $borderPath)

    # Sharp architectural monochrome "N"
    $left   = [float]($size * 0.275)
    $right  = [float]($size * 0.725)
    $top    = [float]($size * 0.245)
    $bottom = [float]($size * 0.755)
    $stroke = [float]($size * 0.115)

    $nPath = New-Object System.Drawing.Drawing2D.GraphicsPath
    $pts = [System.Drawing.PointF[]]@(
        (New-Object System.Drawing.PointF($left, $bottom)),
        (New-Object System.Drawing.PointF($left, $top)),
        (New-Object System.Drawing.PointF(($left + $stroke * 1.15), $top)),
        (New-Object System.Drawing.PointF(($right - $stroke), ($bottom - $stroke * 1.65))),
        (New-Object System.Drawing.PointF(($right - $stroke), $top)),
        (New-Object System.Drawing.PointF($right, $top)),
        (New-Object System.Drawing.PointF($right, $bottom)),
        (New-Object System.Drawing.PointF(($right - $stroke * 1.15), $bottom)),
        (New-Object System.Drawing.PointF(($left + $stroke), ($top + $stroke * 1.65))),
        (New-Object System.Drawing.PointF(($left + $stroke), $bottom))
    )
    $nPath.AddPolygon($pts)

    $whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 255, 255, 255))
    $g.FillPath($whiteBrush, $nPath)

    $nPath.Dispose(); $whiteBrush.Dispose()
    $borderPen.Dispose(); $borderPath.Dispose()
    $bgBrush.Dispose(); $bgPath.Dispose(); $g.Dispose()
    return $bmp
}

$assetsDir = Join-Path $PSScriptRoot "..\assets"
$png256 = Render-NexIcon 256 $false
$png256.Save((Join-Path $assetsDir "icon.png"), [System.Drawing.Imaging.ImageFormat]::Png)
$png256.Dispose()

$tray64 = Render-NexIcon 64 $true
$tray64.Save((Join-Path $assetsDir "tray-icon.png"), [System.Drawing.Imaging.ImageFormat]::Png)
$tray64.Dispose()

$sizes = @(16, 24, 32, 48, 64, 128, 256)
$pngBytesList = @()
foreach ($sz in $sizes) {
    $bmp = Render-NexIcon $sz $false
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $pngBytesList += ,($ms.ToArray())
    $ms.Dispose()
    $bmp.Dispose()
}

$icoPath = Join-Path $assetsDir "icon.ico"
$fs = New-Object System.IO.FileStream($icoPath, [System.IO.FileMode]::Create)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([uint16]0)
$bw.Write([uint16]1)
$bw.Write([uint16]$sizes.Count)

$offset = 6 + (16 * $sizes.Count)
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $sz = $sizes[$i]
    $data = $pngBytesList[$i]
    $wByte = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
    $bw.Write($wByte)
    $bw.Write($wByte)
    $bw.Write([byte]0)
    $bw.Write([byte]0)
    $bw.Write([uint16]1)
    $bw.Write([uint16]32)
    $bw.Write([uint32]$data.Length)
    $bw.Write([uint32]$offset)
    $offset += $data.Length
}
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $bw.Write($pngBytesList[$i])
}
$bw.Close()
$fs.Close()
Write-Output "Generated sleek icon.png, tray-icon.png, and multi-res icon.ico"
