$ErrorActionPreference = 'Stop'
$taskName = 'Amics Handbol - Sincronizar iSquad'
$project = Split-Path -Parent $PSScriptRoot
$entryPoint = Join-Path $PSScriptRoot 'sync-isquad-windows.mjs'
$runtime = Join-Path $project 'tmp\isquad-windows'
$log = Join-Path $runtime 'run.log'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$shell = (Get-Command powershell.exe -CommandType Application | Select-Object -First 1).Source

if (!(Test-Path -LiteralPath (Join-Path $project 'node_modules\playwright-core\package.json'))) {
    throw 'Install the project dependencies with npm ci before registering the sync.'
}
New-Item -ItemType Directory -Force -Path $runtime | Out-Null

$existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($existing -and $existing.Actions.Arguments -notlike '*sync-isquad-windows.mjs*') {
    throw 'A different task already uses this name.'
}

$nodePath = $node.Replace("'", "''")
$scriptPath = $entryPoint.Replace("'", "''")
$logPath = $log.Replace("'", "''")
$command = "`$ErrorActionPreference='Stop'; & '$nodePath' '$scriptPath' *>> '$logPath'; exit `$LASTEXITCODE"
$arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command "' + $command + '"'
$action = New-ScheduledTaskAction -Execute $shell -Argument $arguments -WorkingDirectory $project
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$triggers = @(
    (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 15))
    (New-ScheduledTaskTrigger -AtLogOn -User $identity)
)
$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
$settingsOptions = @{
    StartWhenAvailable = $true
    MultipleInstances = 'IgnoreNew'
    ExecutionTimeLimit = New-TimeSpan -Minutes 6
    AllowStartIfOnBatteries = $true
    DontStopIfGoingOnBatteries = $true
}
$settings = New-ScheduledTaskSettingsSet @settingsOptions
$description = 'Sincroniza los calendarios publicos de iSquad y solicita la publicacion de GitHub Pages.'
$task = New-ScheduledTask -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Description $description
Register-ScheduledTask -TaskName $taskName -TaskPath '\' -InputObject $task -Force | Out-Null
Get-ScheduledTaskInfo -TaskName $taskName -TaskPath '\' | Select-Object TaskName, NextRunTime
