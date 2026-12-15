# Tethra shell integration for Windows PowerShell 5.1 and PowerShell 7.
#
# Tells the app where a prompt and a command start and end, what was typed,
# and the directory, with the same marks as the bash and zsh hooks:
#
#   prompt, after a command   133;D;<status>
#                             7;file://<host><path>
#                             133;G;<branch>[;d=1];cwd=<url>
#   prompt                    133;A;v=2;sh=<pwsh or powershell>;bp=0
#                             7701;I;v=1;s=<same>;c=0;esc=0
#   end of the prompt         133;B
#   line accepted             133;C;cmdline_url=<text>[;t=1]
#
# A shell the app gave a key ends every mark with ;k=<key>. G and C enclose
# their text the way the other hooks do. The user's prompt function is called
# as it is: oh-my-posh and starship keep drawing it. PSReadLine is wrapped
# when it is there, and a plain line reader is used when it is not. No file
# of the user's is changed.

if ($global:__tethra_v) { return }
$global:__tethra_v = 2
$env:COLORTERM = if ($env:COLORTERM) { $env:COLORTERM } else { 'truecolor' }
$env:TETHRA_SHELL_INTEGRATION = '2'

# Of the key's 64 digits the marks use the first 32.
$global:__tethra_k = ''
$raw = $global:__tethra_key_raw
if ($raw -and $raw -match '^[0-9a-f]{64}$') {
    $global:__tethra_k = ';k=' + $raw.Substring(0, 32)
}
$raw = $null

$global:__tethra_sh = if ($PSVersionTable.PSEdition -eq 'Core') { 'pwsh' } else { 'powershell' }
$global:__tethra_running = $false
$global:__tethra_fresh = $true
if ($global:__tethra_row -eq '1') { $global:__tethra_rows = 1 } else { $global:__tethra_rows = 0 }

function global:__tethra_encode([string]$text) {
    if ($null -eq $text) { return '' }
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($text)
    $out = New-Object System.Text.StringBuilder ($bytes.Length * 3)
    foreach ($byte in $bytes) {
        $plain = ($byte -ge 0x21 -and $byte -le 0x7e -and $byte -ne 0x25 -and $byte -ne 0x3b -and $byte -ne 0x23 -and $byte -ne 0x3f)
        if ($plain) {
            [void]$out.Append([char]$byte)
        }
        else {
            [void]$out.AppendFormat('%{0:X2}', $byte)
        }
    }
    return $out.ToString()
}

function global:__tethra_mark([string]$body) {
    return "$([char]27)]$body$([char]7)"
}

function global:__tethra_enclose([string]$letter, [string]$content) {
    if ($global:__tethra_k) {
        $n = '{0:D6}' -f [System.Text.Encoding]::UTF8.GetByteCount($content)
        return "133;$letter$global:__tethra_k;n=$n$global:__tethra_k;$content$global:__tethra_k"
    }
    return "133;$letter;$content"
}

function global:__tethra_write([string]$text) {
    if (-not $text) { return }
    [Console]::Out.Write($text)
    [Console]::Out.Flush()
}

function global:__tethra_cwd_url {
    $loc = Get-Location
    if ($loc.Provider.Name -ne 'FileSystem') { return $null }
    $path = $loc.ProviderPath -replace '\\', '/'
    if ($path -match '^[A-Za-z]:/') { $path = "/$path" }
    elseif ($path -notmatch '^/') { $path = "/$path" }
    $name = [Environment]::MachineName
    if (-not $name) { $name = 'localhost' }
    return ('file://' + (global:__tethra_encode $name) + (global:__tethra_encode $path))
}

# The first line of a file, and only when it is a regular file. No more than
# a name's length is read.
function global:__tethra_first([string]$path) {
    if (-not $path) { return $null }
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    $stream = $null
    try {
        $stream = [System.IO.File]::Open($path, 'Open', 'Read', 'ReadWrite')
        $buf = New-Object byte[] 1024
        $n = $stream.Read($buf, 0, 1024)
        if ($n -ge 1024) { return $null }
        $text = [System.Text.Encoding]::UTF8.GetString($buf, 0, $n)
        $line = ($text -split "`n", 2)[0]
        return $line.TrimEnd("`r")
    }
    catch {
        return $null
    }
    finally {
        if ($stream) { $stream.Dispose() }
    }
}

# The branch, or a short commit when HEAD is detached. Empty outside a
# repository. Read from .git/HEAD: git is not started.
function global:__tethra_branch {
    $global:__tethra_detached = $false
    $loc = Get-Location
    if ($loc.Provider.Name -ne 'FileSystem') { return '' }
    $dir = $loc.ProviderPath
    $git = $null
    $guard = 0
    while ($guard -lt 32) {
        $guard++
        $candidate = Join-Path $dir '.git'
        if (Test-Path -LiteralPath $candidate) { $git = $candidate; break }
        $parent = Split-Path -Parent $dir
        if (-not $parent -or $parent -eq $dir) { return '' }
        $dir = $parent
    }
    if (-not $git) { return '' }
    if (Test-Path -LiteralPath $git -PathType Leaf) {
        $line = global:__tethra_first $git
        if ($line -notlike 'gitdir: *') { return '' }
        $rel = $line.Substring(8).Trim()
        $parent = Split-Path -Parent $git
        if (-not [System.IO.Path]::IsPathRooted($rel)) { $rel = Join-Path $parent $rel }
        $git = $rel
    }
    $line = global:__tethra_first (Join-Path $git 'HEAD')
    if (-not $line) { return '' }
    if ($line -like 'ref: refs/heads/*') { return $line.Substring(16) }
    if ($line -like 'ref: *') { return $line.Substring(5) }
    if ($line -match '^[0-9a-fA-F]{7,64}$') {
        $global:__tethra_detached = $true
        if ($line.Length -ge 7) { return $line.Substring(0, 7) }
        return $line
    }
    return ''
}

function global:__tethra_place {
    $url = global:__tethra_cwd_url
    $marks = ''
    if ($url) {
        $marks += (global:__tethra_mark "7;$url")
        $branch = global:__tethra_branch
        $body = (global:__tethra_encode $branch) + ';cwd=' + $url
        if ($global:__tethra_detached) { $body = (global:__tethra_encode $branch) + ';d=1;cwd=' + $url }
        $marks += (global:__tethra_mark (global:__tethra_enclose 'G' $body))
    }
    $marks += (global:__tethra_mark "133;A;v=2;sh=$global:__tethra_sh;bp=0$global:__tethra_k")
    $marks += (global:__tethra_mark "7701;I;v=1;s=$global:__tethra_sh;c=0;esc=0$global:__tethra_k")
    return $marks
}

# The line the editor accepted. Written to the terminal before the host runs
# it, so the mark is not part of the command.
function global:__tethra_ran($line) {
    $text = ''
    if ($null -ne $line) {
        if ($line -is [System.Array]) { $text = $line -join "`n" } else { $text = [string]$line }
    }
    $global:__tethra_fresh = $true
    if ($text -eq '') { return }
    $cut = $false
    if ($text.Length -gt 8192) {
        $text = $text.Substring(0, 8192)
        $cut = $true
    }
    $body = 'cmdline_url=' + (global:__tethra_encode $text)
    if ($cut) { $body += ';t=1' }
    global:__tethra_write (global:__tethra_mark (global:__tethra_enclose 'C' $body))
    $global:__tethra_running = $true
}

function global:__tethra_status($ok, $code) {
    if ($ok) { return 0 }
    if ($null -ne $code -and [string]$code -ne '' -and [int]$code -ne 0) { return [int]$code }
    return 1
}

if (Test-Path function:\prompt) {
    $global:__tethra_user_prompt = $function:prompt
}
else {
    $global:__tethra_user_prompt = { 'PS> ' }.GetNewClosure()
}

function global:prompt {
    # First: $? is the command's, and the next statement clears it.
    $ok = $?
    Set-StrictMode -Off
    $code = $null
    if (Get-Variable -Name LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue) {
        $code = $global:LASTEXITCODE
    }
    $ahead = ''
    $announce = $false
    if ($global:__tethra_running) {
        $status = global:__tethra_status $ok $code
        global:__tethra_write (global:__tethra_mark "133;D;$status$global:__tethra_k")
        $global:__tethra_running = $false
        $global:__tethra_fresh = $false
        $announce = $true
    }
    elseif ($global:__tethra_fresh) {
        $global:__tethra_fresh = $false
        $announce = $true
    }
    if ($announce) {
        # 1: not on this first prompt. 2: a blank row between the commands.
        if ($global:__tethra_rows -eq 2) { global:__tethra_write "`n" }
        if ($global:__tethra_rows) { $global:__tethra_rows = 2 }
        $ahead = global:__tethra_place
    }
    # Put $? back so a prompt such as starship or oh-my-posh sees the command.
    # Nothing may run between that and the call: a successful statement would
    # clear the failure.
    if ($null -ne $code) { $global:LASTEXITCODE = $code }
    $shown = ''
    if (-not $ok) { Write-Error 'failure' -ErrorAction Ignore }
    try {
        $shown = @($global:__tethra_user_prompt.Invoke()) -join ''
    }
    catch {
        $shown = 'PS> '
    }
    return ($ahead + $shown + (global:__tethra_mark "133;B$global:__tethra_k"))
}

# PSReadLine defines PSConsoleHostReadLine. Wrap that. Without it, read a line
# the plain way. A test can set TETHRA_PWSH_NO_READLINE to keep the module out.
if (-not $env:TETHRA_PWSH_NO_READLINE) {
    if (-not (Get-Module -Name PSReadLine)) {
        Import-Module PSReadLine -ErrorAction SilentlyContinue
    }
}
if ((Get-Module -Name PSReadLine) -and (Test-Path function:\PSConsoleHostReadLine)) {
    $global:__tethra_read = $function:PSConsoleHostReadLine
    function global:PSConsoleHostReadLine {
        $line = $null
        try {
            $line = $global:__tethra_read.Invoke()
        }
        catch {
            $global:__tethra_fresh = $true
            return
        }
        global:__tethra_ran $line
        if ($line -is [System.Array]) { return ($line -join "`n") }
        return $line
    }
}
else {
    function global:PSConsoleHostReadLine {
        $line = $null
        try {
            $line = $Host.UI.ReadLine()
        }
        catch {
            $global:__tethra_fresh = $true
            return
        }
        global:__tethra_ran $line
        return $line
    }
}
