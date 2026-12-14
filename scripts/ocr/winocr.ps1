<#
  书蛊 OCR 管线 · Windows.Media.Ocr 识别器（DESIGN.md §11 / 方案 C）

  单张 PNG → 行/词级像素坐标 JSON。
  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File winocr.ps1 `
      -ImagePath <png> -OutJson <json> [-Lang zh-Hans-CN] [-TimeoutSec 120]

  批处理（P8.1 并发化）：一次进程内只建一个 OcrEngine，连续识别多页。
    powershell -NoProfile -ExecutionPolicy Bypass -File winocr.ps1 `
      -BatchManifest <manifest.json> -OutDir <dir> [-Prefix p] [-Lang zh-Hans-CN] [-TimeoutSec 120]
    manifest.json: [{"page":30,"png":"C:\\x\\p0030.png","width_pt":595.3,"height_pt":841.9,"dpi":300}, ...]
    逐页结果写入 <OutDir>\<Prefix><页号4位>.json；逐页进度走 stderr，
    stdout 只输出一行汇总 JSON：
      {"batch":true,"total":8,"ok":7,"failed":[{"page":35,"error":"..."}],"elapsed_ms":12345,...}

  为什么要有批处理：单页模式每页都要新起一个 PowerShell 进程 + 新建 OcrEngine
  （实测各约 0.3-0.6s），页级并发时这部分固定开销会与识别时间同量级。

  退出码：0 成功（批处理含页级失败仍为 0，逐页错误见汇总 JSON）/ 2 无可用识别器
          / 3 图片无法打开 / 4 识别超时或异常
  输出：UTF-8(no BOM)；单页模式额外回显 stdout
#>
param(
  [string]$ImagePath = '',
  [string]$OutJson = '',
  [string]$BatchManifest = '',
  [string]$OutDir = '',
  [string]$Prefix = 'p',
  [string]$Lang = 'zh-Hans-CN',
  [int]$TimeoutSec = 120
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

function Fail([string]$msg, [int]$code) {
  # 走 stdout：脚本已把 stdout 设为 UTF-8，stderr 会按控制台代码页编码导致中文乱码。
  # 调用方（daemon/src/ocr/winocr.ts）以退出码判定失败，并从输出里提取 [ERROR] 行。
  Write-Output "[ERROR] $msg"
  exit $code
}

function Note([string]$msg) {
  # 批处理逐页进度：走 stderr，避免污染 stdout 里给 daemon 解析的汇总 JSON。
  try { [Console]::Error.WriteLine($msg) } catch { }
}

if (-not $BatchManifest) {
  if (-not $ImagePath) { Fail '必须提供 -ImagePath 或 -BatchManifest' 3 }
  if (-not (Test-Path -LiteralPath $ImagePath)) { Fail "图片不存在：$ImagePath" 3 }
}

Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]

function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  if (-not $netTask.Wait($TimeoutSec * 1000)) { throw "WinRT 调用超时（${TimeoutSec}s）" }
  $netTask.Result
}

# PS 5.1 必须先显式加载 WinRT 元数据，否则后面引用具体类型会报“找不到类型”。
# 契约名统一用 Windows.Foundation（所有 WinRT 类型的通用契约程序集），
# 用具体模块名（Windows.Storage / Windows.Media ...）在部分系统上解析不到。
# 脚本里用到的每个 WinRT 类型都必须列上，缺一个就会在调用处报错。
$TStorageFile = [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime]
$TStream = [Windows.Storage.Streams.IRandomAccessStream, Windows.Foundation, ContentType = WindowsRuntime]
$TDecoder = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
$TBitmap = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType = WindowsRuntime]
$TOcrEngine = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$TOcrResult = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
$TLanguage = [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]

# 1) 引擎：优先指定语言，失败则退回用户配置语言（批处理下只建一次，全批复用）
$engine = $null
$engineTag = ''
try {
  $language = New-Object -TypeName $TLanguage -ArgumentList $Lang
  $engine = $TOcrEngine::TryCreateFromLanguage($language)
  if ($engine) { $engineTag = $Lang }
} catch { }

if (-not $engine) {
  $engine = $TOcrEngine::TryCreateFromUserProfileLanguages()
  if (-not $engine) {
    $avail = $TOcrEngine::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }
    $list = if ($avail) { ($avail -join ', ') } else { '（无）' }
    Fail "无可用 OCR 识别器（请求语言 $Lang；系统已装：$list）。请在「设置 → 时间和语言 → 语言」中为中文(简体)添加“光学字符识别”可选功能。" 2
  }
  $engineTag = $engine.RecognizerLanguage.LanguageTag
}

# 2) 单页识别：解码 → 识别 → 组装 payload。失败一律 throw，由调用方决定记账方式。
function Get-PagePayload([string]$img, [double]$ptW, [double]$ptH, [int]$dpi, [int]$pageNo) {
  if (-not (Test-Path -LiteralPath $img)) { throw "图片不存在：$img" }
  $file = $null
  $stream = $null
  $bitmap = $null
  try {
    $file = Await ($TStorageFile::GetFileFromPathAsync($img)) $TStorageFile
    $stream = Await ($file.OpenAsync(0)) $TStream
    $decoder = Await ($TDecoder::CreateAsync($stream)) $TDecoder
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) $TBitmap
  } catch {
    throw "图片解码失败：$($_.Exception.Message)"
  }

  try {
    $result = Await ($engine.RecognizeAsync($bitmap)) $TOcrResult
  } catch {
    if ($bitmap) { try { $bitmap.Dispose() } catch { } }
    if ($stream) { try { $stream.Dispose() } catch { } }
    throw "OCR 识别异常：$($_.Exception.Message)"
  }

  $lines = New-Object System.Collections.ArrayList
  $charCount = 0
  foreach ($line in $result.Lines) {
    $words = New-Object System.Collections.ArrayList
    foreach ($w in $line.Words) {
      $r = $w.BoundingRect
      $charCount += $w.Text.Length
      [void]$words.Add([pscustomobject]@{
          text = $w.Text
          x    = [math]::Round($r.X, 2)
          y    = [math]::Round($r.Y, 2)
          w    = [math]::Round($r.Width, 2)
          h    = [math]::Round($r.Height, 2)
        })
    }
    [void]$lines.Add([pscustomobject]@{
        text  = $line.Text
        words = @($words.ToArray())
      })
  }

  $payload = [pscustomobject]@{
    page          = $pageNo
    image         = $img
    image_width   = $decoder.PixelWidth
    image_height  = $decoder.PixelHeight
    width_pt      = $ptW
    height_pt     = $ptH
    dpi           = $dpi
    engine        = "Windows.Media.Ocr/$engineTag"
    lang          = $engineTag
    max_dimension = ($TOcrEngine::MaxImageDimension)
    line_count    = $lines.Count
    char_count    = $charCount
    lines         = @($lines.ToArray())
  }

  if ($bitmap) { try { $bitmap.Dispose() } catch { } }
  if ($stream) { try { $stream.Dispose() } catch { } }
  return $payload
}

function Write-JsonFile([string]$file, $obj) {
  $dir = Split-Path -Parent $file
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $json = $obj | ConvertTo-Json -Depth 8 -Compress
  [System.IO.File]::WriteAllText($file, $json, (New-Object System.Text.UTF8Encoding($false)))
  return $json
}

# 3) 批处理模式：一个进程 + 一个引擎，顺序识别清单内所有页
if ($BatchManifest) {
  if (-not (Test-Path -LiteralPath $BatchManifest)) { Fail "清单文件不存在：$BatchManifest" 3 }
  if (-not $OutDir) { Fail '批处理模式必须提供 -OutDir' 3 }
  if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }

  try {
    # 注意：PS 5.1 下 `Get-Content -Raw | ConvertFrom-Json` 对「对象数组」会退化成单个对象
    # （属性变成数组），导致后面 [int]$it.page 报「无法将 System.Object[] 转换为 System.Int32」。
    # 因此必须避开管道，直接 -InputObject 传整个文本。
    $rawText = [System.IO.File]::ReadAllText($BatchManifest)
    $parsed = ConvertFrom-Json -InputObject $rawText
    $items = @($parsed | ForEach-Object { $_ })
  } catch {
    Fail "清单文件解析失败：$($_.Exception.Message)" 3
  }

  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $ok = 0
  $failed = New-Object System.Collections.ArrayList
  foreach ($it in $items) {
    $pageNo = 0
    try {
      $pageNo = [int]$it.page
      $payload = Get-PagePayload ([string]$it.png) ([double]$it.width_pt) ([double]$it.height_pt) ([int]$it.dpi) $pageNo
      $outFile = Join-Path $OutDir ("{0}{1}.json" -f $Prefix, $pageNo.ToString('0000'))
      [void](Write-JsonFile $outFile $payload)
      $ok++
      Note ("[PAGE] p{0} ok chars={1}" -f $pageNo, $payload.char_count)
    } catch {
      [void]$failed.Add([pscustomobject]@{ page = $pageNo; error = $_.Exception.Message })
      Note ("[PAGE] p{0} failed: {1}" -f $pageNo, $_.Exception.Message)
    }
  }
  $sw.Stop()

  $summary = [pscustomobject]@{
    batch      = $true
    prefix     = $Prefix
    out_dir    = (Resolve-Path -LiteralPath $OutDir).Path
    engine     = "Windows.Media.Ocr/$engineTag"
    total      = $items.Count
    ok         = $ok
    failed     = @($failed.ToArray())
    elapsed_ms = [int]$sw.ElapsedMilliseconds
  }
  Write-Output ($summary | ConvertTo-Json -Depth 6 -Compress)
  exit 0
}

# 4) 单页模式（保持旧行为，便于手工冒烟排查）
try {
  $payload = Get-PagePayload $ImagePath 0 0 0 0
} catch {
  $msg = $_.Exception.Message
  if ($msg -like '*解码*') { Fail $msg 3 }
  Fail $msg 4
}

$json = $payload | ConvertTo-Json -Depth 8 -Compress
if ($OutJson) {
  [void](Write-JsonFile $OutJson $payload)
}
Write-Output $json
exit 0
