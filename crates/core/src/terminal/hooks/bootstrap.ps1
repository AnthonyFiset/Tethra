# Tethra starts PowerShell with -NoProfile -NoExit -Command pointing at this
# file. It takes the app's variables out of the environment, reads the profiles
# PowerShell would have read, and loads the hook. Nothing here is written into
# the user's profile.

# What the app handed this shell. It leaves the environment before a profile
# runs: neither a profile nor a program this shell starts gets to see it.
$global:__tethra_key_raw = $env:TETHRA_MARK_KEY
$global:__tethra_row = $env:TETHRA_PROMPT_ROW
$global:__tethra_hook = $env:TETHRA_PWSH_HOOK
$global:__tethra_rm = $env:TETHRA_HOOK_RM
Remove-Item Env:TETHRA_MARK_KEY -ErrorAction SilentlyContinue
Remove-Item Env:TETHRA_PWSH_HOOK -ErrorAction SilentlyContinue
Remove-Item Env:TETHRA_PROMPT_ROW -ErrorAction SilentlyContinue
Remove-Item Env:TETHRA_HOOK_RM -ErrorAction SilentlyContinue
Remove-Item Env:TETHRA_TAKES_OVER -ErrorAction SilentlyContinue
Remove-Item Env:TETHRA_SHELL_INTEGRATION -ErrorAction SilentlyContinue

# On a host the files were made for this shell alone. Read the hook, then
# remove them, before a profile can end the shell.
$global:__tethra_hook_text = $null
if ($global:__tethra_rm -eq '1' -and $global:__tethra_hook) {
    $dir = Split-Path -Parent $global:__tethra_hook
    if (Test-Path -LiteralPath $global:__tethra_hook) {
        $global:__tethra_hook_text = [System.IO.File]::ReadAllText($global:__tethra_hook)
    }
    if ($dir -and (Test-Path -LiteralPath $dir)) {
        Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
    }
    $global:__tethra_hook = $null
}

# The four profiles, in the order the host would have used. A profile that
# fails does not keep the hook from loading. One that replaces `prompt`
# (oh-my-posh, starship) is wrapped afterwards. A test names one profile and
# no other, so the machine's own profiles are not part of that test.
if ($env:TETHRA_PWSH_ONLY_PROFILE) {
    $only = $env:TETHRA_PWSH_ONLY_PROFILE
    Remove-Item Env:TETHRA_PWSH_ONLY_PROFILE -ErrorAction SilentlyContinue
    if ($only -and (Test-Path -LiteralPath $only)) {
        try {
            . $only
        }
        catch {
            Write-Host "Tethra: the profile failed: $only"
        }
    }
}
else {
    foreach ($path in @(
            $PROFILE.AllUsersAllHosts
            $PROFILE.AllUsersCurrentHost
            $PROFILE.CurrentUserAllHosts
            $PROFILE.CurrentUserCurrentHost
        )) {
        if (-not $path) { continue }
        if (-not (Test-Path -LiteralPath $path)) { continue }
        try {
            . $path
        }
        catch {
            Write-Host "Tethra: the profile failed: $path"
        }
    }
}

try {
    if ($global:__tethra_hook_text) {
        $block = [scriptblock]::Create($global:__tethra_hook_text)
        . $block
    }
    elseif ($global:__tethra_hook -and (Test-Path -LiteralPath $global:__tethra_hook)) {
        . $global:__tethra_hook
    }
}
finally {
    $global:__tethra_hook_text = $null
    Remove-Variable -Name __tethra_key_raw -Scope Global -ErrorAction SilentlyContinue
}
