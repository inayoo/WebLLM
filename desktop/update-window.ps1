# SPDX-License-Identifier: GPL-3.0-or-later
#
# The window WebLLM shows while it updates itself. The app copies this script
# to the temp folder and starts it just before it quits to run the installer,
# because the installer replaces the app's own files. It follows the update:
# the old app closing, the installer running, and the new version starting,
# and closes when the new WebLLM window is on screen.
#
#   -Version   the version being installed
#   -AppPid    the old app's main process id
#   -LogFile   where to note what happened (optional)
#   -Demo      walk through the steps without watching processes (for checks)
#   -Snapshot  save a PNG of the window at the install step, then close

param(
  [string]$Version = '',
  [int]$AppPid = 0,
  [string]$LogFile = '',
  [switch]$Demo,
  [string]$Snapshot = ''
)

$ErrorActionPreference = 'Stop'
function Write-UpdateLog([string]$text) {
  if (-not $LogFile) { return }
  try { Add-Content -LiteralPath $LogFile -Value ((Get-Date).ToString('o') + ' window ' + $text) -Encoding UTF8 } catch { }
}

try {
  Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase
} catch {
  Write-UpdateLog ('cannot load WPF: ' + $_.Exception.Message)
  exit 0
}

$subtitle = if ($Version) { "Version $Version is being installed" } else { 'The new version is being installed' }

[xml]$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="Updating WebLLM" Width="520" Height="400" WindowStyle="None" AllowsTransparency="True"
        Background="Transparent" ResizeMode="NoResize" WindowStartupLocation="CenterScreen" Topmost="True"
        ShowInTaskbar="True" Opacity="0" FontFamily="Segoe UI Variable Display, Segoe UI">
  <Grid Margin="40">
    <Border x:Name="Card" CornerRadius="22" BorderThickness="1" BorderBrush="#14FFFFFF" VerticalAlignment="Center">
      <Border.Background>
        <LinearGradientBrush StartPoint="0,0" EndPoint="0,1">
          <GradientStop Color="#202124" Offset="0"/>
          <GradientStop Color="#18191B" Offset="1"/>
        </LinearGradientBrush>
      </Border.Background>
      <Border.Effect>
        <DropShadowEffect BlurRadius="40" ShadowDepth="14" Direction="270" Opacity="0.55" Color="#000000"/>
      </Border.Effect>
      <Grid x:Name="Inner" ClipToBounds="True">
        <Ellipse Width="340" Height="200" Margin="-70,-100,0,0" HorizontalAlignment="Left" VerticalAlignment="Top" IsHitTestVisible="False">
          <Ellipse.Fill>
            <RadialGradientBrush>
              <GradientStop Color="#477A8EE0" Offset="0"/>
              <GradientStop Color="#007A8EE0" Offset="1"/>
            </RadialGradientBrush>
          </Ellipse.Fill>
        </Ellipse>
        <StackPanel Margin="28,28,28,24">
          <!-- Header: the WebLLM mark and the titles -->
          <DockPanel LastChildFill="True">
            <Border Width="52" Height="52" CornerRadius="16" Background="#131314" BorderThickness="1.5" DockPanel.Dock="Left">
              <Border.BorderBrush>
                <LinearGradientBrush StartPoint="0,0" EndPoint="1,1">
                  <GradientStop Color="#4796E3" Offset="0"/>
                  <GradientStop Color="#9177C7" Offset="0.55"/>
                  <GradientStop Color="#CA6673" Offset="1"/>
                </LinearGradientBrush>
              </Border.BorderBrush>
              <Border.Effect>
                <DropShadowEffect BlurRadius="18" ShadowDepth="0" Opacity="0.35" Color="#7A8EE0"/>
              </Border.Effect>
              <Viewbox Width="26" Height="26">
                <Canvas Width="24" Height="24">
                  <Path Data="M5,6 L11,12 L5,18 M13.5,18 L19.5,18" StrokeThickness="2.6" StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round">
                    <Path.Stroke>
                      <LinearGradientBrush StartPoint="0,0" EndPoint="1,1">
                        <GradientStop Color="#4796E3" Offset="0"/>
                        <GradientStop Color="#9177C7" Offset="0.55"/>
                        <GradientStop Color="#CA6673" Offset="1"/>
                      </LinearGradientBrush>
                    </Path.Stroke>
                  </Path>
                </Canvas>
              </Viewbox>
            </Border>
            <StackPanel Margin="16,0,0,0" VerticalAlignment="Center">
              <TextBlock x:Name="Title" Text="Updating WebLLM" FontSize="20" FontWeight="SemiBold" Foreground="#E3E3E3"/>
              <TextBlock x:Name="Subtitle" Text="" FontSize="13" Foreground="#8E918F" Margin="0,3,0,0" TextWrapping="Wrap"/>
            </StackPanel>
          </DockPanel>

          <!-- Indeterminate progress -->
          <Border x:Name="Track" Height="6" CornerRadius="3" Background="#12FFFFFF" Margin="0,24,0,0" ClipToBounds="True">
            <Rectangle x:Name="Bar" Width="150" Height="6" RadiusX="3" RadiusY="3" HorizontalAlignment="Left">
              <Rectangle.Fill>
                <LinearGradientBrush StartPoint="0,0" EndPoint="1,0">
                  <GradientStop Color="#004796E3" Offset="0"/>
                  <GradientStop Color="#FF4796E3" Offset="0.35"/>
                  <GradientStop Color="#FF9177C7" Offset="0.7"/>
                  <GradientStop Color="#00CA6673" Offset="1"/>
                </LinearGradientBrush>
              </Rectangle.Fill>
              <Rectangle.RenderTransform>
                <TranslateTransform x:Name="BarMove" X="-150"/>
              </Rectangle.RenderTransform>
            </Rectangle>
          </Border>

          <!-- Steps -->
          <StackPanel Margin="0,20,0,0">
            <StackPanel Orientation="Horizontal" Margin="0,0,0,10">
              <Grid Width="18" Height="18" VerticalAlignment="Center">
                <Ellipse x:Name="Halo0" Width="18" Height="18" Opacity="0" RenderTransformOrigin="0.5,0.5"><Ellipse.RenderTransform><ScaleTransform/></Ellipse.RenderTransform></Ellipse>
                <Ellipse x:Name="Dot0" Width="8" Height="8"/>
              </Grid>
              <TextBlock x:Name="Step0" Text="Closing the old version" FontSize="13" Margin="6,0,0,0" VerticalAlignment="Center"/>
            </StackPanel>
            <StackPanel Orientation="Horizontal" Margin="0,0,0,10">
              <Grid Width="18" Height="18" VerticalAlignment="Center">
                <Ellipse x:Name="Halo1" Width="18" Height="18" Opacity="0" RenderTransformOrigin="0.5,0.5"><Ellipse.RenderTransform><ScaleTransform/></Ellipse.RenderTransform></Ellipse>
                <Ellipse x:Name="Dot1" Width="8" Height="8"/>
              </Grid>
              <TextBlock x:Name="Step1" Text="Installing the update" FontSize="13" Margin="6,0,0,0" VerticalAlignment="Center"/>
            </StackPanel>
            <StackPanel Orientation="Horizontal">
              <Grid Width="18" Height="18" VerticalAlignment="Center">
                <Ellipse x:Name="Halo2" Width="18" Height="18" Opacity="0" RenderTransformOrigin="0.5,0.5"><Ellipse.RenderTransform><ScaleTransform/></Ellipse.RenderTransform></Ellipse>
                <Ellipse x:Name="Dot2" Width="8" Height="8"/>
              </Grid>
              <TextBlock x:Name="Step2" Text="Starting WebLLM" FontSize="13" Margin="6,0,0,0" VerticalAlignment="Center"/>
            </StackPanel>
          </StackPanel>

          <Rectangle Height="1" Fill="#12FFFFFF" Margin="0,22,0,14"/>
          <TextBlock x:Name="Foot" Text="Your chats, folders and settings stay as they are. WebLLM opens again by itself." FontSize="12" Foreground="#8E918F" TextWrapping="Wrap" LineHeight="17"/>
        </StackPanel>
      </Grid>
    </Border>
  </Grid>
</Window>
'@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$window = [Windows.Markup.XamlReader]::Load($reader)
function Find([string]$name) { $window.FindName($name) }
(Find 'Subtitle').Text = $subtitle

# Rounded clip for the glow, matching the card's corners.
$inner = Find 'Inner'
$inner.Add_SizeChanged({
  $inner.Clip = New-Object System.Windows.Media.RectangleGeometry((New-Object System.Windows.Rect(0, 0, $inner.ActualWidth, $inner.ActualHeight)), 21, 21)
})
$window.Add_MouseLeftButtonDown({ try { $window.DragMove() } catch { } })

function Brush([string]$hex) { New-Object System.Windows.Media.SolidColorBrush ([System.Windows.Media.ColorConverter]::ConvertFromString($hex)) }
function Animate($target, $property, $from, $to, [double]$seconds, [bool]$forever, [bool]$reverse) {
  $a = New-Object System.Windows.Media.Animation.DoubleAnimation
  if ($null -ne $from) { $a.From = $from }
  $a.To = $to
  $a.Duration = New-Object System.Windows.Duration ([TimeSpan]::FromSeconds($seconds))
  if ($forever) { $a.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever }
  $a.AutoReverse = $reverse
  $ease = New-Object System.Windows.Media.Animation.SineEase
  $ease.EasingMode = 'EaseInOut'
  $a.EasingFunction = $ease
  $target.BeginAnimation($property, $a)
}

# The bar slides across the track, forever.
$track = Find 'Track'
$move = Find 'BarMove'
$window.Add_ContentRendered({
  $w = [Math]::Max(200, $track.ActualWidth)
  Animate $move ([System.Windows.Media.TranslateTransform]::XProperty) -150 $w 1.7 $true $false
  Animate $window ([System.Windows.Window]::OpacityProperty) 0 1 0.25 $false $false
})

# Steps: done (green), now (blue with a halo that breathes), next (grey).
$script:stage = -1
function Set-Stage([int]$n) {
  if ($n -eq $script:stage) { return }
  $script:stage = $n
  Write-UpdateLog ('stage ' + $n)
  for ($i = 0; $i -lt 3; $i++) {
    $dot = Find ('Dot' + $i); $halo = Find ('Halo' + $i); $label = Find ('Step' + $i)
    $halo.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $null)
    $halo.Opacity = 0
    if ($i -lt $n) {
      $dot.Fill = Brush '#81C995'; $label.Foreground = Brush '#C4C7C5'; $label.FontWeight = 'Normal'
    } elseif ($i -eq $n) {
      $dot.Fill = Brush '#A8C7FA'; $label.Foreground = Brush '#E3E3E3'; $label.FontWeight = 'SemiBold'
      $halo.Fill = Brush '#40A8C7FA'
      Animate $halo ([System.Windows.UIElement]::OpacityProperty) 0.15 0.9 0.9 $true $true
    } else {
      $dot.Fill = Brush '#5F6368'; $label.Foreground = Brush '#8E918F'; $label.FontWeight = 'Normal'
    }
  }
  if ($n -eq 2) { (Find 'Subtitle').Text = 'Starting the new version' }
}
Set-Stage 0

function Close-Window {
  $fade = New-Object System.Windows.Media.Animation.DoubleAnimation
  $fade.To = 0
  $fade.Duration = New-Object System.Windows.Duration ([TimeSpan]::FromSeconds(0.3))
  $fade.Add_Completed({ $window.Close() })
  $window.BeginAnimation([System.Windows.Window]::OpacityProperty, $fade)
}

if ($Snapshot) {
  Set-Stage 1
  $window.Opacity = 1
  $window.Add_ContentRendered({
    $script:shot = New-Object System.Windows.Threading.DispatcherTimer
    $script:shot.Interval = [TimeSpan]::FromMilliseconds(900)
    $script:shot.Add_Tick({
      $script:shot.Stop()
      $card = Find 'Card'
      $bmp = New-Object System.Windows.Media.Imaging.RenderTargetBitmap([int]($window.ActualWidth * 2), [int]($window.ActualHeight * 2), 192, 192, [System.Windows.Media.PixelFormats]::Pbgra32)
      $bmp.Render($window.Content)
      $png = New-Object System.Windows.Media.Imaging.PngBitmapEncoder
      $png.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($bmp))
      $out = [IO.File]::Create($Snapshot)
      $png.Save($out)
      $out.Close()
      $window.Close()
    })
    $script:shot.Start()
  })
  [void]$window.ShowDialog()
  exit 0
}

$started = Get-Date
$script:oldGone = $null
$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(500)
$timer.Add_Tick({
  $elapsed = ((Get-Date) - $started).TotalSeconds
  if ($Demo) {
    if ($elapsed -gt 2.5) { Set-Stage 1 }
    if ($elapsed -gt 6) { Set-Stage 2 }
    if ($elapsed -gt 9) { $timer.Stop(); Set-Stage 3; Close-Window }
    return
  }
  $apps = @(Get-Process -Name 'WebLLM' -ErrorAction SilentlyContinue)
  if ($script:stage -eq 0) {
    $old = @($apps | Where-Object { $_.Id -eq $AppPid -or $_.StartTime -lt $started })
    if ($old.Count -eq 0) { $script:oldGone = Get-Date; Set-Stage 1 }
  } elseif ($script:stage -ge 1) {
    $new = @($apps | Where-Object { $_.StartTime -gt $started })
    if ($new.Count -gt 0) { Set-Stage 2 }
    if (@($new | Where-Object { $_.MainWindowHandle -ne 0 }).Count -gt 0) {
      $timer.Stop()
      Write-UpdateLog 'new version is open'
      Set-Stage 3
      Close-Window
      return
    }
  }
  if ($elapsed -gt 150) {
    (Find 'Subtitle').Text = 'This is taking longer than usual'
    (Find 'Foot').Text = 'The installer is still working. If WebLLM does not open, start it from the Start menu.'
  }
  if ($elapsed -gt 300) { $timer.Stop(); Write-UpdateLog 'gave up waiting'; Close-Window }
})
$timer.Start()

[void]$window.ShowDialog()
