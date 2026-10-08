# JARVIS accessibility reader — finds controls on screen by name.
#
# Read-only on purpose: it lists what Windows' accessibility tree says is on
# screen (the names a screen reader would announce) and their positions. All
# clicking and typing happens in bridge/desktop.mjs; nothing here touches input
# or pixels.
#
# Long-lived, driven over stdio by desktop.mjs: one base64(JSON) request per
# line in, one base64(JSON) response per line out.

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Dpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
[void][Dpi]::SetProcessDpiAwarenessContext([IntPtr](-4))

$AE = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$INTERACTIVE = 'Button|Edit|ComboBox|ListItem|MenuItem|TabItem|Hyperlink|CheckBox|RadioButton|TreeItem|SplitButton|DataItem'

function Fold([string]$s) {
  if (-not $s) { return '' }
  $d = $s.Normalize([Text.NormalizationForm]::FormD)
  $sb = New-Object Text.StringBuilder
  foreach ($c in $d.ToCharArray()) {
    if ([Globalization.CharUnicodeInfo]::GetUnicodeCategory($c) -ne [Globalization.UnicodeCategory]::NonSpacingMark) { [void]$sb.Append($c) }
  }
  $sb.ToString().ToLowerInvariant()
}

function ByClass([string[]]$classes) {
  $r = @()
  foreach ($cls in $classes) {
    $c = New-Object System.Windows.Automation.PropertyCondition ($AE::ClassNameProperty), $cls
    foreach ($e in $AE::RootElement.FindAll($TS::Children, $c)) { $r += $e }
  }
  $r
}

function Roots($req) {
  switch ($req.scope) {
    'desktop' { return ByClass 'Progman', 'WorkerW' }
    'taskbar' { return ByClass 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd' }
    default {
      $h = if ($req.handle) { [IntPtr][int64]$req.handle } else { [Dpi]::GetForegroundWindow() }
      return @($AE::FromHandle($h))
    }
  }
}

function Find($req) {
  $q = Fold $req.text
  $cr = New-Object System.Windows.Automation.CacheRequest
  foreach ($p in $AE::NameProperty, $AE::ControlTypeProperty, $AE::BoundingRectangleProperty) { $cr.Add($p) }
  $cond = New-Object System.Windows.Automation.PropertyCondition ($AE::IsOffscreenProperty), $false
  $hits = New-Object System.Collections.Generic.List[object]
  $push = $cr.Activate()
  try {
    foreach ($root in (Roots $req)) {
      foreach ($e in $root.FindAll($TS::Descendants, $cond)) {
        $name = $e.Cached.Name
        $type = $e.Cached.ControlType.ProgrammaticName -replace '^ControlType\.', ''
        $rect = $e.Cached.BoundingRectangle
        if ($rect.IsEmpty -or $rect.Width -lt 2 -or $rect.Height -lt 2) { continue }
        $interactive = $type -match "^($INTERACTIVE)$"
        $fn = Fold $name
        if ($q) {
          if (-not $fn.Contains($q)) { continue }
          $score = if ($fn -eq $q) { 3 } elseif ($fn.StartsWith($q)) { 2 } else { 1 }
        } else {
          if (-not $name -or -not $interactive) { continue }
          $score = 1
        }
        if ($interactive) { $score += 1 }
        $hits.Add([pscustomobject]@{
          name = $name; type = $type; score = $score
          x = [int]($rect.X + $rect.Width / 2); y = [int]($rect.Y + $rect.Height / 2)
        })
      }
    }
  } finally { $push.Dispose() }
  $limit = if ($q) { 15 } else { 60 }
  @($hits | Sort-Object -Property @{ Expression = 'score'; Descending = $true } | Select-Object -First $limit)
}

$utf8 = New-Object Text.UTF8Encoding $false
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $req = $null
  try {
    $req = $utf8.GetString([Convert]::FromBase64String($line.Trim())) | ConvertFrom-Json
    $out = @{ id = $req.id; ok = $true; result = @(Find $req) }
  } catch {
    $out = @{ id = $(if ($req) { $req.id } else { $null }); ok = $false; error = $_.Exception.Message }
  }
  $json = ConvertTo-Json -InputObject $out -Depth 5 -Compress
  [Console]::Out.WriteLine([Convert]::ToBase64String($utf8.GetBytes($json)))
  [Console]::Out.Flush()
}
