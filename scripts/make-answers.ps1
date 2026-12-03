# Windows (no installs): turns each "answer" in interview-script.json into a speech WAV with the built-in voice.
#   powershell -ExecutionPolicy Bypass -File scripts/make-answers.ps1
param([string]$Script = "interview-script.json", [string]$Out = "fixtures/answers")
Add-Type -AssemblyName System.Speech
$json = Get-Content $Script -Raw | ConvertFrom-Json
$items = @()
if ($json.prelude) { $items += $json.prelude }
if ($json.items) { $items += $json.items }
if ($json.bank) { $items += $json.bank }
# The "fixed" greeting/intro/outro block is spoken by the app, not by the candidate.
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$outDir = (Resolve-Path $Out).Path
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$synth.Rate = -1   # slightly slower = better speech-to-text accuracy
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(48000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
foreach ($i in $items) {
  $file = Join-Path $outDir $i.audio
  $synth.SetOutputToWaveFile($file, $fmt); $synth.Speak($i.answer); $synth.SetOutputToNull()
  $bytes = [Text.Encoding]::UTF8.GetBytes($i.answer)
  $hash = [System.Security.Cryptography.SHA256]::Create().ComputeHash($bytes)
  $hashString = [System.BitConverter]::ToString($hash).Replace("-", "").ToLower()
  $hashPath = "${file}.txthash"
  Set-Content -Path $hashPath -Value $hashString
  Write-Host "wrote $file  (hash: $hashString)"
}