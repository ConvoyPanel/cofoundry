import type { CheckSuite, GuestCheck } from '@/verify/checks/types.ts'

/**
 * Shell surfaces whose crash is the "boots fine, desktop is unusable" signature
 * that a guest-agent ping cannot see. ShellHost.exe is the one that faulted in
 * ControlCenter.dll against a stale generalized profile; explorer.exe kept
 * running throughout, which is exactly why process-presence alone is not a
 * sufficient check. See docs/windows.md.
 */
const SHELL_PROCESSES = [
    'ShellHost.exe',
    'explorer.exe',
    'ShellExperienceHost.exe',
    'StartMenuExperienceHost.exe',
    'SearchHost.exe',
]

/** Answer files and setup logs known to echo the unattend password verbatim. */
const SECRET_BEARING_PATHS = [
    'C:\\Windows\\Panther\\unattend.xml',
    'C:\\Windows\\Panther\\unattend\\unattend.xml',
    'C:\\Windows\\System32\\Sysprep\\unattend.xml',
    'C:\\Windows\\Temp\\cb-sysprep-unattend.xml',
]

const psQuote = (s: string): string => `'${s.replace(/'/g, "''")}'`

const psList = (items: string[]): string => items.map(psQuote).join(',')

/**
 * windows-server-2025 only. Winget is inbox on 2025 (and ships two coexisting
 * DesktopAppInstaller versions, which is what makes it fragile there); 2019 and
 * 2022 do not carry it, so asserting its presence on those legs would fail a
 * template that is behaving correctly.
 */
export const wingetPresentCheck: GuestCheck = {
    // windows-server-2025 only. Winget is inbox on 2025 (and ships two
    // coexisting DesktopAppInstaller versions, which is what makes it fragile
    // there); 2019 and 2022 do not carry it, so asserting its presence on those
    // legs would fail a template that is behaving correctly.
    //
    // Deliberately NOT `Get-Command winget.exe`. Guest checks run over
    // `qm guest exec`, i.e. as SYSTEM, while winget resolves through a per-user
    // App Execution Alias in %LOCALAPPDATA%\\Microsoft\\WindowsApps. SYSTEM
    // cannot resolve that on ANY template, so a PATH probe fails universally
    // and proves nothing — the first cut of this check did exactly that and
    // failed a good 2025 image.
    //
    // What actually matters for #32 is the provisioned entry: provisioning is
    // what registers the app into each new profile, and remove-build-profile.ps1
    // deletes the build profile so every clone starts fresh. Losing it is how
    // winget went missing. The per-profile alias is then reported as
    // corroboration, since a profile exists by the post-logon phase.
    id: 'winget-present',
    description: 'winget is provisioned so new profiles receive it',
    script: `$prov = @(Get-AppxProvisionedPackage -Online |
  Where-Object { $_.DisplayName -eq 'Microsoft.DesktopAppInstaller' })
if (-not $prov) {
  Write-Output 'Microsoft.DesktopAppInstaller is NOT provisioned - every clone profile will lack winget'
  exit 1
}
Write-Output "provisioned: $($prov[0].PackageName)"

$alias = @(Get-ChildItem 'C:\\Users\\*\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe' -ErrorAction SilentlyContinue)
if ($alias) {
  Write-Output "alias present for $($alias.Count) profile(s): $($alias[0].FullName)"
} else {
  Write-Output 'note: no per-profile winget alias yet (provisioning is the gate that matters)'
}`,
    severity: 'fail',
    phase: 'post-logon',
    timeoutS: 120,
}

/**
 * windows-server-2025 only, for the same reason as `winget-present`: Terminal
 * is inbox on 2025. Finalize's Appx cleanup used to unregister it with
 * -AllUsers, which dropped its provisioning and let Windows delete the payload,
 * so every 2025 clone shipped without it. Provisioning is the gate, as for
 * winget.
 */
export const terminalPresentCheck: GuestCheck = {
    id: 'terminal-present',
    description: 'Windows Terminal is provisioned so new profiles receive it',
    script: `$prov = @(Get-AppxProvisionedPackage -Online |
  Where-Object { $_.DisplayName -eq 'Microsoft.WindowsTerminal' })
if (-not $prov) {
  Write-Output 'Microsoft.WindowsTerminal is NOT provisioned - every clone profile will lack Terminal'
  exit 1
}
Write-Output "provisioned: $($prov[0].PackageName)"
$alias = @(Get-ChildItem 'C:\\Users\\*\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe' -ErrorAction SilentlyContinue)
if ($alias) {
  Write-Output "alias present for $($alias.Count) profile(s): $($alias[0].FullName)"
} else {
  Write-Output 'note: no per-profile wt.exe alias yet (provisioning is the gate that matters)'
}`,
    severity: 'fail',
    phase: 'post-logon',
    timeoutS: 120,
}

/**
 * windows-server-2025 only: the release this was established on. Finalize
 * deliberately removes Edge's Appx package identity (generalize refuses it), so
 * this asserts the thing users actually run -- the Win32 browser and its
 * all-users Start menu entry -- rather than any Appx state.
 */
export const edgePresentCheck: GuestCheck = {
    id: 'edge-present',
    description: 'the Edge browser and its Start menu entry ship',
    script: `$exe = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
$lnk = 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Microsoft Edge.lnk'
if (-not (Test-Path $exe)) { Write-Output "missing: $exe"; exit 1 }
Write-Output "msedge.exe $((Get-Item $exe).VersionInfo.ProductVersion)"
if (-not (Test-Path $lnk)) { Write-Output "missing: $lnk"; exit 1 }
Write-Output "start menu: $lnk"`,
    severity: 'fail',
    phase: 'post-logon',
    timeoutS: 120,
}

export const windowsSuite: CheckSuite = {
    shell: 'powershell',
    // A painted desktop has a taskbar, icons, and window chrome, so it never
    // approaches uniformity. The gray-desktop failure is a single flat colour
    // edge to edge — which makes the framebuffer a hard signal here, and the
    // only one that crosses the session-0 boundary (see shell-no-crashes).
    screenUniformThreshold: 0.999,
    screenSeverity: 'fail',
    checks: [
        {
            // Cloudbase-Init refuses to run until sysprep reports generalization
            // complete. Clones sat at 3 and the service looped forever, so
            // nothing cloud-init was supposed to apply ever got applied.
            id: 'generalization-state',
            description: 'sysprep generalization completed (state 7)',
            script: `$k = 'HKLM:\\SYSTEM\\Setup\\Status\\SysprepStatus'
$s = (Get-ItemProperty $k).GeneralizationState
Write-Output "GeneralizationState=$s"
if ($s -ne 7) {
  Write-Output 'OOBE never advanced — Cloudbase-Init will wait forever'
  exit 1
}`,
            severity: 'fail',
            phase: 'first-boot',
        },
        {
            // Assert real completion, not the absence of any ERROR line.
            // Cloudbase-Init logs benign ERRORs on every Proxmox clone that are
            // not failures: the --ciuser/--cipassword we set render as a
            // #cloud-config user_data whose modules it does not implement
            // ("Plugin '...' is currently not supported"), and it tries the Debian
            // netcfg parser first on Proxmox's network config ("Invalid Debian
            // config to parse"). A genuine plugin failure is logged as
            // "plugin '<name>' failed with error"; a CRITICAL is always one. The
            // original 2019 hang is caught by the completion assertion — it looped
            // "Waiting for sysprep completion" forever and never reached the end.
            id: 'cloudbase-init-completed',
            description:
                'Cloudbase-Init ran to completion with no plugin failures',
            script: `$log = 'C:\\Program Files\\Cloudbase Solutions\\Cloudbase-Init\\log\\cloudbase-init.log'
if (-not (Test-Path $log)) {
  Write-Output 'cloudbase-init.log missing — the service never ran'
  exit 1
}
$failed = Select-String -Path $log -Pattern "plugin '[^']+' failed with error", 'CRITICAL'
if ($failed) {
  $failed | Select-Object -First 20 | ForEach-Object { Write-Output $_.Line }
  exit 1
}
if (-not (Select-String -Path $log -Pattern 'Plugins execution done')) {
  Write-Output 'Cloudbase-Init did not finish (no "Plugins execution done") — likely still waiting for sysprep completion'
  exit 1
}`,
            severity: 'fail',
            phase: 'first-boot',
            timeoutS: 120,
        },
        {
            // sysprep /generalize does not delete user profiles. The build's
            // profile shipping in the template is what made every clone's shell
            // fault, so its absence before any logon is the direct assertion.
            id: 'build-profile-removed',
            description:
                "the build's Administrator profile is not in the image",
            script: `if (Test-Path 'C:\\Users\\Administrator') {
  Write-Output 'C:\\Users\\Administrator survived generalize — clones inherit stale shell state'
  Get-ChildItem 'C:\\Users' -Force | ForEach-Object { Write-Output $_.Name }
  exit 1
}`,
            severity: 'fail',
            phase: 'first-boot',
        },
        {
            id: 'winrm-not-exposed',
            description: 'no enabled firewall rule opens 5985/5986 to Public',
            script: `$bad = @()
foreach ($r in Get-NetFirewallRule -Direction Inbound -Enabled True -ErrorAction SilentlyContinue) {
  if ($r.Profile -notmatch 'Public|Any') { continue }
  $p = $r | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue
  if ($p.LocalPort -contains '5985' -or $p.LocalPort -contains '5986') { $bad += $r }
}
if ($bad) {
  $bad | ForEach-Object { Write-Output "open: $($_.DisplayName) [$($_.Profile)]" }
  exit 1
}`,
            severity: 'fail',
            phase: 'first-boot',
            timeoutS: 120,
        },
        {
            // Finalize.ps1 enables RDP for the shipped template: Server's
            // default is off, Convoy hands out clones with only --cipassword,
            // and the noVNC console garbles symbol passwords typed on non-US
            // keyboards against the guest's en-US layout. NLA staying at its
            // required default is asserted alongside — RDP on a public network
            // without it would expose the logon surface pre-auth.
            id: 'rdp-enabled',
            description: 'RDP is enabled, listening on 3389, and requires NLA',
            script: `$ts = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server'
Write-Output "fDenyTSConnections=$($ts.fDenyTSConnections)"
if ($ts.fDenyTSConnections -ne 0) { exit 1 }
$nla = (Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp').UserAuthentication
Write-Output "NLA=$nla"
if ($nla -ne 1) {
  Write-Output 'NLA is off - the logon surface would be reachable pre-auth'
  exit 1
}
$l = Get-NetTCPConnection -LocalPort 3389 -State Listen -ErrorAction SilentlyContinue
if (-not $l) { Write-Output 'no listener on 3389'; exit 1 }
Write-Output 'RDP listening on 3389'`,
            severity: 'fail',
            phase: 'first-boot',
            timeoutS: 120,
        },
        {
            // These templates publish to a public CDN, so a build password left
            // in an answer file ships to everyone. When verify recovered the
            // build password from the node it greps for that exact value;
            // otherwise it falls back to asserting no answer file carries a
            // non-empty password at all.
            id: 'no-plaintext-build-password',
            description: 'no build password left in answer files or setup logs',
            script: ctx => {
                const paths = psList(SECRET_BEARING_PATHS)
                if (ctx.buildPassword) {
                    return `$needle = ${psList([ctx.buildPassword])}
$paths = @(${paths}) + (Get-ChildItem 'C:\\Windows\\Panther' -Filter *.log -Recurse -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
$hits = @()
foreach ($p in $paths) {
  if (-not (Test-Path $p)) { continue }
  if (Select-String -Path $p -SimpleMatch -Pattern $needle -ErrorAction SilentlyContinue) { $hits += $p }
}
if ($hits) {
  $hits | ForEach-Object { Write-Output "build password present in $_" }
  exit 1
}`
                }
                return `$hits = @()
foreach ($p in @(${paths})) {
  if (-not (Test-Path $p)) { continue }
  try { [xml]$x = Get-Content -Raw -LiteralPath $p } catch { continue }
  $nodes = $x.SelectNodes('//*[local-name()="AdministratorPassword" or local-name()="Password"]/*[local-name()="Value"]')
  foreach ($n in $nodes) {
    if ($n.InnerText -and $n.InnerText.Trim().Length -gt 0) { $hits += "$p ($($n.ParentNode.LocalName))" }
  }
}
if ($hits) {
  $hits | ForEach-Object { Write-Output "non-empty password value in $_" }
  exit 1
}`
            },
            severity: 'fail',
            phase: 'first-boot',
            timeoutS: 120,
        },
        {
            id: 'guest-agent-automatic',
            description: 'QEMU guest agent starts automatically',
            script: `$s = Get-Service -Name 'QEMU-GA' -ErrorAction SilentlyContinue
if (-not $s) { $s = Get-Service -DisplayName 'QEMU Guest Agent*' -ErrorAction SilentlyContinue }
if (-not $s) { Write-Output 'guest agent service not found'; exit 1 }
Write-Output "$($s.Name) StartType=$($s.StartType) Status=$($s.Status)"
if ($s.StartType -ne 'Automatic') { exit 1 }`,
            severity: 'fail',
            phase: 'first-boot',
        },
        {
            // The direct regression test for the password-overwrite defect:
            // when the specialize-pass cloudbase run consumes
            // SetUserPasswordPlugin's run-once slot, the oobeSystem pass
            // re-seeds the build's throwaway password afterwards and the
            // cloud-init password never validates (verified live on 2025,
            // 2026-07-21). Checked directly so it fails here by name, not ten
            // minutes later as a mysterious autologon that never appears.
            // The password itself is never echoed.
            id: 'cipassword-validates',
            description: 'the cloud-init password authenticates the ci user',
            script: ctx => `Add-Type -AssemblyName System.DirectoryServices.AccountManagement
$ct = [System.DirectoryServices.AccountManagement.ContextType]::Machine
$pc = New-Object System.DirectoryServices.AccountManagement.PrincipalContext($ct)
$ok = $pc.ValidateCredentials(${psQuote(ctx.ciUser)}, ${psQuote(ctx.ciPassword)})
Write-Output "ValidateCredentials(${ctx.ciUser})=$ok"
if (-not $ok) {
  Write-Output 'cloud-init password does not validate — oobeSystem likely re-applied the seeded build password after cloudbase set it'
  exit 1
}`,
            severity: 'fail',
            phase: 'first-boot',
            timeoutS: 120,
        },
        {
            // Install.ps1 suppresses WU auto-update/auto-reboot for the build;
            // Finalize.ps1 must restore Windows' defaults before export. A
            // regression there ships templates that silently never update.
            id: 'wu-policy-restored',
            description:
                'Windows Update automatic-reboot defaults are restored',
            script: `$bad = @()
$au = 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\AU'
if (Test-Path $au) {
  $v = Get-ItemProperty $au -ErrorAction SilentlyContinue
  if ($v.NoAutoUpdate -eq 1) { $bad += 'AU policy still sets NoAutoUpdate=1' }
  if ($v.NoAutoRebootWithLoggedOnUsers -eq 1) { $bad += 'AU policy still sets NoAutoRebootWithLoggedOnUsers=1' }
}
foreach ($t in @('Reboot', 'Reboot_AC', 'Reboot_Battery')) {
  $task = Get-ScheduledTask -TaskPath '\\Microsoft\\Windows\\UpdateOrchestrator\\' -TaskName $t -ErrorAction SilentlyContinue
  if ($task -and $task.State -eq 'Disabled') { $bad += "UpdateOrchestrator\\$t is still disabled" }
}
if ($bad) {
  $bad | ForEach-Object { Write-Output $_ }
  exit 1
}
Write-Output 'WU update/reboot defaults in place'`,
            severity: 'fail',
            phase: 'first-boot',
            timeoutS: 120,
        },
        {
            // PreFinalize.ps1 disables the pagefile so Finalize's zero pass can
            // compact that space; Finalize re-enables system management before
            // sysprep. If that restore regresses, clones run with no pagefile.
            id: 'pagefile-restored',
            description: 'the system-managed pagefile is back on the clone',
            script: `$cs = Get-CimInstance Win32_ComputerSystem
Write-Output "AutomaticManagedPagefile=$($cs.AutomaticManagedPagefile)"
if (-not $cs.AutomaticManagedPagefile) {
  Write-Output 'pagefile left disabled by the build'
  exit 1
}
if (-not [System.IO.File]::Exists('C:\\pagefile.sys')) {
  Write-Output 'pagefile.sys was not recreated at boot'
  exit 1
}`,
            severity: 'warn',
            phase: 'first-boot',
        },
        {
            // The build may now run sysprep /generalize up to twice (the armed-
            // reseal gate retries once), and each generalize consumes a
            // licensing rearm. Headroom left on the shipped template is what a
            // user's own sysprep of a clone would draw from.
            id: 'rearm-headroom',
            description: 'the template ships with licensing rearms remaining',
            script: `$out = cscript.exe //nologo C:\\Windows\\System32\\slmgr.vbs /dlv 2>&1 | Out-String
$m = [regex]::Match($out, 'Windows rearm count:\\s*(\\d+)')
if (-not $m.Success) {
  Write-Output 'could not read the rearm count from slmgr /dlv'
  exit 1
}
Write-Output "remaining Windows rearm count: $($m.Groups[1].Value)"
if ([int]$m.Groups[1].Value -lt 1) { exit 1 }`,
            severity: 'warn',
            phase: 'first-boot',
            timeoutS: 120,
        },
        {
            // Cloudbase-Init applies the hostname and reboots to make it stick,
            // so this is only meaningful once the guest has come back up.
            // Windows uppercases and truncates to 15 chars — compare loosely.
            id: 'hostname-applied',
            description: 'Cloudbase-Init applied the injected hostname',
            script: ctx => `$want = '${ctx.hostname}'
$got = $env:COMPUTERNAME
Write-Output "hostname=$got want=$want"
if ($got -ine $want) { exit 1 }`,
            severity: 'fail',
            phase: 'post-reboot',
        },
        {
            // Convoy gives a server with both address families one ipconfig
            // carrying both. Stock Cloudbase-Init applied only the IPv6 half,
            // so IPv4 stayed on DHCP and the clone came up on 169.254.x.x on
            // any network without a DHCP server; a DHCP-only verify passed it.
            // Post-reboot, so it also proves the addresses were persisted. See
            // verifyWindowsStaticNetwork in src/verify/clone.ts.
            id: 'static-network-applied',
            description:
                "Cloudbase-Init applied the panel's static IPv4, IPv6 and nameserver",
            script: ctx => {
                const net = ctx.staticNetwork
                if (!net?.ip4 || !net.gateway6) return 'exit 0'
                return `$rc = 0
$addrs = @(Get-NetIPAddress | Where-Object { $_.InterfaceAlias -notlike 'Loopback*' })
foreach ($want in ${psList([net.ip4.address, net.ip6])}) {
  if (-not ($addrs | Where-Object { $_.IPAddress -eq $want -and $_.PrefixOrigin -eq 'Manual' })) {
    Write-Output "static address $want is not configured"
    $rc = 1
  }
}
$hops = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0', '::/0' -ErrorAction SilentlyContinue | ForEach-Object { $_.NextHop })
foreach ($want in ${psList([net.ip4.gateway, net.gateway6])}) {
  if ($hops -notcontains $want) {
    Write-Output "no default route via $want"
    $rc = 1
  }
}
$dns = @(Get-DnsClientServerAddress -AddressFamily IPv4 | ForEach-Object { $_.ServerAddresses })
if ($dns -notcontains ${psQuote(net.nameserver)}) {
  Write-Output "nameserver ${net.nameserver} is not configured"
  $rc = 1
}
$addrs | ForEach-Object { Write-Output "$($_.InterfaceAlias) $($_.IPAddress)/$($_.PrefixLength) $($_.PrefixOrigin)" }
Get-NetIPInterface | Where-Object { $_.InterfaceAlias -notlike 'Loopback*' } |
  ForEach-Object { Write-Output "$($_.InterfaceAlias) $($_.AddressFamily) dhcp=$($_.Dhcp)" }
Write-Output "default routes via: $($hops -join ', ')"
Write-Output "nameservers: $($dns -join ', ')"
exit $rc`
            },
            severity: 'fail',
            phase: 'post-reboot',
            timeoutS: 120,
        },
        {
            // Win32_LogicalDisk, not Get-Volume. Get-Volume comes from the
            // Storage module and goes through the VDS/storage-provider stack,
            // which can wedge — measured hanging indefinitely on a live Server
            // 2025 clone while every other cmdlet answered in seconds. The
            // check would then report a guest-agent timeout rather than a disk
            // size. The WMI class is far older and answers from the filesystem
            // driver.
            id: 'system-volume-extended',
            description: 'the system volume was extended to the full disk',
            script: ctx => `$want = ${ctx.minRootBytes}
$c = Get-CimInstance -ClassName Win32_LogicalDisk | Where-Object DeviceID -eq 'C:'
if (-not $c) { Write-Output 'no C: volume found'; exit 1 }
Write-Output "C=$($c.Size) want>=$want"
if ($c.Size -lt $want) { exit 1 }`,
            severity: 'fail',
            phase: 'post-reboot',
        },
        {
            // "Automatic and not running" is NOT evidence that a service failed
            // to start, which is what this check claims to assert. Many stock
            // Windows services are Automatic and either self-stop when idle or
            // wait on a start trigger, so the old Get-Service query warned on
            // every run of all three recipes and needed a hand-maintained
            // denylist to stay even partly quiet. A warning that always fires
            // trains the reader to ignore the check.
            //
            // Measured 2026-08-04 (jobs 91871497339 / 91872787400), the flagged
            // set was CDPSvc, DPS, MSDTC, StorSvc, UALSVC, UsoSvc and
            // cloudbase-init — all benign. Reading their config offline from a
            // clone disk shows no start-type property separates them from a
            // real failure:
            //
            //   service         Start  DelayedAutostart  TriggerInfo
            //   CDPSvc          Auto   -                 yes
            //   DPS             Auto   -                 -
            //   MSDTC           Auto   1                 -
            //   StorSvc         Auto   1                 yes
            //   UALSVC          Auto   -                 -
            //   UsoSvc          Auto   -                 -
            //   cloudbase-init  Auto   -                 -
            //
            // Filtering on DelayedAutoStart silences only MSDTC and StorSvc;
            // adding trigger-start adds CDPSvc. DPS/UALSVC/UsoSvc are plain
            // Automatic services that simply are not running, and no amount of
            // start-type inspection makes them distinguishable from a failure.
            //
            // So ask the question directly. Win32_Service.ExitCode is the
            // service's own last exit status: 0 means it ran and stopped
            // cleanly, 1077 (ERROR_SERVICE_NEVER_STARTED) means it has not been
            // started this boot, and anything else is a genuine start failure.
            // That is the signal the description promises, and it needs no
            // denylist — every name above reports 0 or 1077.
            //
            // NOT yet observed on a live clone: ExitCode is runtime state, so it
            // cannot be read offline the way the table above was. Severity stays
            // warn, so the cost of being wrong is noise rather than a failed
            // build, and any survivor is named with its exit code.
            id: 'no-critical-service-failures',
            description: 'no automatic-start service failed to start',
            script: `$bad = Get-CimInstance Win32_Service | Where-Object {
  $_.StartMode -eq 'Auto' -and $_.State -ne 'Running' -and
  $_.ExitCode -ne 0 -and $_.ExitCode -ne 1077
}
if ($bad) {
  $bad | ForEach-Object { Write-Output "failed to start: $($_.Name) ($($_.DisplayName)) exitCode=$($_.ExitCode)" }
  exit 1
}`,
            severity: 'warn',
            phase: 'post-reboot',
            timeoutS: 120,
        },
        {
            // The regression test for the gray desktop.
            //
            // This reads the event log rather than probing for a taskbar window:
            // `qm guest exec` runs as SYSTEM in session 0, which has its own
            // window station, so FindWindow('Shell_TrayWnd') can never see the
            // interactive session's shell no matter how healthy it is. Crash
            // records cross that boundary; the console screendump is the other
            // half of the signal.
            id: 'shell-no-crashes',
            description: 'no shell process crashed since boot',
            // Filtered by event id, not ProviderName. A ProviderName filter
            // makes Get-WinEvent scan rather than seek: the same query took
            // over 180s against a live Server 2025 clone and timed out, while
            // the id form returned in under 7s. 1000/1001/1002 are Application
            // Error, Windows Error Reporting, and Application Hang — the same
            // records those providers emit.
            script: `$since = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime
$names = @(${psList(SHELL_PROCESSES)})
$ev = Get-WinEvent -FilterHashtable @{
  LogName = 'Application'
  Id = 1000,1001,1002
  StartTime = $since
} -MaxEvents 200 -ErrorAction SilentlyContinue
$bad = @()
foreach ($e in $ev) {
  foreach ($n in $names) {
    if ($e.Message -like "*$n*") { $bad += $e; break }
  }
}
if ($bad) {
  Write-Output "$($bad.Count) shell crash record(s) since $since"
  $bad | Select-Object -First 5 | ForEach-Object {
    Write-Output ("[{0}] {1}" -f $_.TimeCreated, ($_.Message -split "\`r?\`n")[0])
  }
  exit 1
}`,
            severity: 'fail',
            phase: 'post-logon',
            timeoutS: 180,
        },
        {
            // Necessary but not sufficient: explorer.exe stayed up during the
            // gray-desktop failure. Paired with shell-no-crashes and the
            // framebuffer check, not trusted on its own.
            id: 'shell-session-present',
            description: 'an interactive session is running the shell',
            script: `$e = Get-Process explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }
if (-not $e) { Write-Output 'no explorer.exe in an interactive session'; exit 1 }
Write-Output "explorer.exe session=$($e[0].SessionId)"`,
            severity: 'fail',
            phase: 'post-logon',
        },
    ],
}
