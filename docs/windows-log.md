# Windows experiment log

Dated record of every Windows build experiment, including the ones that failed
and the theories that were later falsified. Newest first.

This is history, not instructions. What is _currently_ true lives in
[windows.md](windows.md) — when an entry here changes that, edit windows.md too.
Append a new entry rather than rewriting an old one; a wrong theory that cost a
build cycle is worth exactly as much as the fix that followed it.

---

## 2026-12-04 — 2025 verify lost to a 70s guest-agent outage

Run 47225961077 (the rebuild after #53) was the first full build and `cf verify`
of all three Windows recipes with the dual-stack plugin and the
`198.18.0.0/15` verify addressing. 2019 and 2022 built, verified and
published. The 2025 build succeeded in 3h21m and the image was generalized and
armed, but verify failed with 19 passed, 1 warned and 1 failed. The failed check,
`wu-policy-restored`, never ran: four guest-exec attempts between 02:52:10 and
02:53:21 UTC all timed out at the agent (`got timeout` three times,
`guest agent is not running` once). The next check, `pagefile-restored`, passed
at 02:53:27. `rdp-enabled` had needed three attempts a minute earlier for the
same reason.

The outage started about two minutes after Cloudbase-Init went idle. The 2022
build was installing updates on the same node at the time. 2025 clones have
always dropped the agent at this point: the 2026-11-20 verify retried
`no-plaintext-build-password` and `wu-policy-restored` too, but its outages were
short enough. The retry policy was four attempts with 5s/10s/20s backoff,
about 35s plus the attempts themselves, sized from the ~30-35s outages of run 30868276107. This one lasted 60-70s. None of the failed calls was about the
network: the agent channel is virtio-serial, and `static-network-applied`
passed.

Fix: `src/verify/guest.ts` now retries a transport error until 150s have
passed instead of a fixed number of times, with backoff capped at 30s and the
last attempt at the end of the budget. The boot-id baseline before each reboot
uses the same budget. Once one check spends the whole budget, later checks in
its phase get one attempt each until one of them reaches the agent, so a dead
agent costs about 150s in total rather than 150s per check. 2025 is not yet
rebuilt with the fix, so the CDN still serves the 2025 template without the
dual-stack plugin.

## 2026-12-03 — dual-stack clones come up on `169.254.x.x`

A Convoy user reported that a Windows clone's configured IP was replaced by
`169.254.234.23`. Reproduced on us-west with the published windows-server-2022
template (built 2026-11-20), installed by coport as VMID 2001. The clones sat on
a temporary bridge with no DHCP server (`cfrepro0`, `192.168.250.1/24` and
`fd00:cf:250::1/64` on the host). Proxmox was qemu-server 9.2.14.

| VMID | `ipconfig0`                         | Template           | IPv4 after first boot          | IPv6                  |
| ---- | ----------------------------------- | ------------------ | ------------------------------ | --------------------- |
| 9821 | IPv4 + IPv6, both with a gateway    | stock              | `169.254.40.12`, DHCP enabled  | static, applied       |
| 9822 | IPv4 only                           | stock              | static, applied, gateway pings | link-local only       |
| 9823 | IPv4 + IPv6                         | patched            | static, applied, gateway pings | static, gateway pings |
| 9824 | IPv6 only                           | patched            | `169.254.x.x` (none requested) | static, applied       |
| 9825 | IPv4 only                           | patched            | static, applied, gateway pings | link-local only       |
| 9826 | IPv4 `198.18.0.0/15` + IPv6, verify | patched, repo file | static, applied                | static, applied       |
| 9827 | same shape as 9826                  | stock              | `169.254.55.239`, DHCP enabled | static, applied       |

The config drive of a Windows `ostype` carries Debian interfaces stanzas in
`openstack/content/0000` (qemu-server's `cloudbase_network_eni`): an
`iface eth0 inet static` and an `iface eth0 inet6 static` stanza for a
dual-stack NIC. `qm cloudinit dump 9821 network` printed a different file, the
Linux `configdrive2` format with the nameservers under `lo`. The real file came
from loop-mounting the VM's cloud-init volume.

Cause, from the Cloudbase-Init 1.1.8 source: `debiface._get_iface_blocks` starts
a new block at every `iface` line, so the `inet6` stanza becomes a second
`NetworkDetails` named `eth0` with its address in the IPv4 fields (the
`continue` that used to route it into the IPv6 half was removed upstream in
`4c80dd5`). `NetworkConfigPlugin._process_network_details` fills the missing MAC
for both from the first adapter and keys them by MAC, so the IPv6 entry
overwrites the IPv4 one. The log shows one "Configuring network adapter:
Ethernet" and no error, so `cloudbase-init-completed` passed the broken clones.
The verify suite never caught it because Windows clones got `ip=dhcp` only.

The patched clones were made offline: a linked clone of 2001, its qcow2 attached
with `qemu-nbd`, C: mounted with ntfs3 at the `sgdisk` offset,
`cofoundry_networkconfig.py` copied into `Python\Lib\site-packages`, and the
plugin path swapped in `cloudbase-init.conf`. 9826 used the repo's final file.
On 9823 the addresses, `Dhcp=Disabled` on both families, and both default routes
survived a reboot, and the plugin's registry status stayed `1` (run once). The
new `static-network-applied` check, rendered from the TypeScript and run through
the guest agent, passed on 9826 and failed on 9827 naming the APIPA address.
`import cofoundry_networkconfig` exits 0 under the service's Python 3.13.

Not yet done: a full build of any Windows recipe with the change, and a full
`cf verify` run with the new `198.18.0.0/15` addressing, which takes IPv4
reachability away from the guest for the run.

## 2026-11-20 — a stale `/dev/nbd0` failed every Windows job of a CI run

Rebuild-changed run 44623195255 (main at `17cbcfb`) produced no Windows
template. windows-server-2019 failed all three attempts the same way: sysprep
finished, then `assert-generalized: could not read a partition table` from
`base-200002-disk-1.qcow2`. windows-server-2022 failed attempt 1 identically
after 4h20m, and GitHub's 6-hour job limit cancelled attempt 2.
windows-server-2025 spent the full 6 hours at `[queue] waiting for another
windows-server-2025 run` behind a manual build holding that recipe's lease, and
never started.

The node's `dmesg` at each failure (00:29, 01:55 and 03:25 UTC for 2019, 03:12
for 2022) shows reads of `nbd0` failing at sector 0 and at sector 209715192, the
last sector of the 100 GiB build disk, then `Send disconnect failed -32`.
`nbd0p2` had carried an ext4 mount since 2026-11-16 17:26, left by an offline
inspection of a Linux image. It was unmounted on 2026-11-20 at 05:33.

`5addefe` makes `assert-generalized.sh` skip a device whose sysfs `size` is
non-zero or that has a `pid` file. Reproduced on the spare `/dev/nbd12`, outside
the script's `nbd0`–`4` range, with a 64 MiB ext4 qcow2:

| State before the next connect            | sysfs `size` / `pid` | New `--read-only --connect` | Sector 0 read | New check              |
| ---------------------------------------- | -------------------- | --------------------------- | ------------- | ---------------------- |
| Mounted, then `qemu-nbd --disconnect`    | kept / kept          | accepted                    | fails         | skips, names the mount |
| Mounted, then the server `kill -9`'d     | kept / kept          | refused                     | fails         | skips, names the mount |
| Not mounted, then the server `kill -9`'d | 0 / gone             | accepted                    | —             | treats it as free      |

The first row is the production signature: the stale device accepts the new
connection and then fails every read. The third row is a device that really is
free. The reproduction mounted the whole device: the kernel had not created a
`/dev/nbd12p1` node in time for a partition mount, so the partition case was not
run.

## 2026-11-13 — 2025 keeps Windows Terminal and Feedback Hub

The Appx cleanup had been removing both from every 2025 template. Each was
registered for the build user as an architecture package
(`Microsoft.WindowsTerminal_1.18.10301.0_x64__8wekyb3d8bbwe`) and provisioned as
the bundle that carries it
(`Microsoft.WindowsTerminal_3001.18.10301.0_neutral_~_8wekyb3d8bbwe`). The
"provisioned?" test compared full names, never matched a bundle, and sent both to
`Remove-AppxPackage -AllUsers`. That dropped their provisioning too, and Windows
deleted the payload with it. The PR #40 build shows both halves: the `WARNING the
cleanup dropped provisioning ... ABSENT on every clone` list names both bundles,
then `could not re-provision Microsoft.WindowsTerminal : no package payload found
under C:\Program Files\WindowsApps` (and the same for Feedback Hub).

Change: Finalize reads each provisioned bundle's
`AppxMetadata\AppxBundleManifest.xml`, keys its application packages by name,
version and architecture, and keeps a registered package that a provisioned entry
covers. Edge's identity package is exempt and still goes: it is the package that
blocked sysprep in the 2026-08-01 "failed sysprep shipped a successful template"
entry. The deprovision fallback may no longer take an entry that covers a kept
package. The matching was first run in a mac `pwsh` harness against
`DesktopAppInstaller`'s real bundle manifest from the PR #40 export, with mocked
Appx objects; it picked out the `x64` application packages and ignored the
resource and `b5` stub entries.

Full `windows-server-2025` build of PR #40's `f1dac45` plus the change: 3h16m,
26100.33822 (`KB5131080`).

- **Appx:** 5 provisioned packages. Finalize kept Terminal (`1.18.10301.0_x64`,
  provisioned via bundle `3001.18.10301.0`) and Feedback Hub
  (`1.2401.20253.0_x64`, via bundle `2024.125.1522.0`), unregistered Edge's
  identity package, and went from 5 provisioned packages to 4 with no `ABSENT`
  warning.
- **Generalize** armed on attempt 1 of 2 with both packages still registered for
  the build user; `assert-generalized` OK. Keeping a covered registration does not
  trip `0x80073cf2`.
- **`cf verify`:** 19 passed, 1 warned (`rearm-headroom`, count 0), 18m52s. The
  new `terminal-present` and `edge-present` checks passed after logon. Feedback Hub
  has no check; the build log is the only evidence it ships.
- **Zero pass:** 12.6 GB zeroed and released at once, 13.6 GB free at the gate.
  Second full build in a row with no hold.
- **WU round two exited 1 once.** After the round that installed the cumulative,
  `WU.ps1` died about 4 min into its search with no message, and `max_retries`
  re-ran it; the retry found one Defender platform update and finished. That is the
  round-two signature `restart_check` is meant to wait out. Nothing captured the
  guest, so the cause is unconfirmed.

## 2026-11-13 — truncating `zero.fill` before the close; the holder reproduced on a lab clone

Lab: a clone of the PR #40 `windows-server-2025` template (26100.33822) on
us-west, VM 9711: 4 cores and 8 GB like the build VM, no NIC, Defender real-time
protection on, and `discard=ignore` on the system disk so TRIM cannot zero freed
clusters behind the test's back. `Zero-FreeSpace` variants were cut verbatim from
`Finalize.ps1`. Two instruments:

- **Free-cluster scanner.** `FSCTL_GET_VOLUME_BITMAP`, then unbuffered reads of
  every free cluster on `\\.\C:`, counting the ones holding non-zero data. Free
  space alone cannot tell "space freed" from "zeros written"; this can.
- **Holder.** A second process opens `zero.fill` with delete sharing, either at
  the delete (a `Remove-Item` shim, as in the 2026-11-11 lab) or during the write
  (harness-only `FileShare` change), optionally mapping a 4 KiB view.

Holder runs:

| Run | Code             | Holder                               | Result                                                                                                    |
| --- | ---------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| E2  | PR #40           | plain handle at the delete, 60s      | Waited 65s for the space; released when the holder closed                                                 |
| E4  | flush + truncate | plain handle at the delete, 120s     | Holder opened a 0-byte file; 12.6 GB free 0.2s after the pass; returned while the holder still held it    |
| E8  | flush + truncate | plain handle opened during the write | Truncate succeeded under the open handle; space back at once                                              |
| E9e | flush + truncate | 4 KiB mapped view during the write   | `SetLength` failed ("user-mapped section open"); logged `NOT truncated`; `WARNING 11.6 GB ... after 300s` |

Zeros on disk, as non-zero data left in free space (12.6 GB free):

| State                                       | Non-zero free |
| ------------------------------------------- | ------------- |
| After a dirtying pass (0xA5, then delete)   | 11.97 GB      |
| E4: `Flush($true)`, then truncate           | 0.47 GB       |
| E6: truncate after only `Flush()` (control) | 1.67 GB       |
| E2: PR #40 code, after the holder let go    | 0.57 GB       |

So the zeros survive the truncate only when flushed to disk first: without
`Flush($true)` about 1.2 GB of zeros still in the cache were discarded with the
truncated range.

The natural holder appeared without any harness:

- **3 of 7 untruncated fills held**: two dirtying passes and one verbatim PR #40
  run, which printed `WARNING 11.6 GB of the deleted C:\zero.fill is still
allocated after 300s` exactly as the 2026-11-11 build state. Each stayed held
  until a reboot (watched for 2 to 27 minutes). "The same code on an idle clone
  releases the space immediately" was true only of the runs before.
- **No handle in any openable process.** A handle-table scan duplicated 891 file
  handles and none was the file. The processes it could not open are all
  protected: System, MsMpEng, MpDefenderCoreService, NisSrv, sppsvc, csrss, smss,
  wininit, services. MsMpEng was idle (0.4s CPU in 10s), and `MPLog` never
  mentions the file.
- **Real-time protection off for 90s released nothing.** Inconclusive: the status
  readback lagged on both toggles.
- **A mapping present at delete time pins the file past its own release.** In E9e
  the holder unmapped and closed 26s after the delete, and the space was still
  held 4.5 minutes later, until a reboot. A plain handle at the delete (E2) gave
  the space back the moment it closed, and a file mapped and fully released
  _before_ the delete was freed at once (2 of 2, controls 2 of 2). A lingering
  section with no handle fits every natural observation; who maps it is still
  unproven.
- **No natural hold caught a truncated run that we could see.** Truncated runs
  released 8 of 8, but by construction a holder of a truncated file pins nothing,
  and an offline listing of `$Extend\$Deleted` after three truncated runs and one
  PR #40 run was empty.

Harness failures, kept so nobody repeats them:

- The first E8/E9 ran on 0.99 GB free: the dirtying pass before them had been
  caught by the natural holder, so the zero pass skipped.
- The first mapped-view runs never mapped anything. PowerShell passes `$null` to a
  `string` parameter as `""`, so `CreateFromFile` threw "Map name cannot be an
  empty string"; the holder had no `Stop` preference and logged success
  unconditionally. `[NullString]::Value` fixed it; the holder now fails loudly.
- A zsh loop over `set -- $s` passed each step as one word (zsh does not
  word-split); the steps run from a bash script now.

Fix: `Zero-FreeSpace` calls `Flush($true)` and then `SetLength(0)` before closing
the fill file, each in its own `try`, and logs whether it truncated. PR #40's
300s wait, warning, and gate message stay as the backstop for a truncate that
fails, which on this evidence means something mapped the file during the write.
Not measured: the build VM's own `discard=on` disk, where TRIM may also zero the
freed clusters.

## 2026-11-13 — PR #40 verified: full 2025 build passes `cf verify`

A full `windows-server-2025` build of PR #40's head (`f1dac45`, stacked on #39)
took 3h31m. The image is 26100.33822 (SOFTWARE hive `UBR` `0x841e`), the
November cumulative that broke `WindowsLicensingPlugin`. `cf verify`: 17 passed,
1 warned, 0 failed (19m26s).

- **Licensing:** `cloudbase-init-completed` passed with `log_licensing_info=false`.
  This is the check the #39 build failed.
- **Recovery partition:** `reagentc /disable exit 0`, one partition removed, and
  `Winre.wim` on C:. The export has EFI, MSR and C: only.
- **Zero pass:** `12.5 GB zeroed`, and the space came straight back: the next
  line read `the fill file's space is released` with 13.5 GB free, and the
  generalize gate saw the same. The export's
  `$Extend\$Deleted` is empty, and `df` reads 16.61 GiB used against September's
  16.43. The hold did not recur, so only the lab reproduction has exercised the
  `WARNING` and the gate's new message.
- **`rearm-headroom`** warned with `remaining Windows rearm count: 0`. It is the
  first 2025 verify to print the check's output, and it settles the open issue:
  the probe matches 2025, and the template ships with no rearms left.
- **Appx:** Finalize reported Edge, Feedback Hub and Terminal provisioning dropped
  and not re-provisioned. This is not a regression: offline reads of the September
  and #39 exports also provision only `DesktopAppInstaller` and `SecHealthUI`.
  Edge's Win32 install ships either way (`msedge.exe` 157.0.4341.46 and its
  all-users Start menu shortcut).

## 2026-11-11 — the November cumulative breaks `WindowsLicensingPlugin` on 2025

Found while verifying the PR #39 (recovery partition) build of
`windows-server-2025`. `cf verify`: 16 passed, 1 warned (`rearm-headroom`), 1
failed — `cloudbase-init-completed`, on `WindowsLicensingPlugin` raising
`x_wmi: Invalid parameter (-2147217400)` from `licensing.py:95 execute` →
`refresh_status()` → `SoftwareLicensingService.RefreshLicenseStatus()`.

The PR changed the partition layout and the build picked up two months of
updates (26100.33438 → 26100.33822, KB5131079/KB5131080/KB5127690), so either
could be to blame. Controlled tests:

- **Partition removal alone does not break it.** On a running clone of the
  September template, `reagentc /disable`, removing the Recovery partition,
  `reagentc /enable`, and an `sppsvc` restart left `RefreshLicenseStatus` working.
  Not conclusive on its own, since it skips sysprep.
- **The cumulative alone does.** A fresh clone of the September template
  succeeded on 26100.33438. Windows Update installed the November cumulative on
  that clone by itself (the shipped WU policy is Windows' default), and after the
  reboot into 26100.33822 the call failed identically, through both CIM and WMI.
  The first attempt at this experiment was lost for two hours to a harness bug,
  not a Windows one: the boot wait was piped through `head -1`, so the update task
  was registered while the guest was still booting and never existed.

Cloudbase-Init 1.1.8's plugin calls `refresh_status()` only under
`log_licensing_info` (default true), alongside an `slmgr /dlv` dump into its log.
On a lab clone of the PR artifact, rerunning the plugin with the shipped conf
reproduced the failure; with `log_licensing_info=false` added it ran clean and was
recorded as done. Fix: `log_licensing_info=false` in `cloudbase-init.conf`. The
plugin stays listed so a configured KMS host or activation still applies.

No public report of the regression turned up.

## 2026-11-11 — `zero.fill` parked in `$Extend\$Deleted` through generalize

Same build. `Finalize.ps1` logged `zero pass done; 12.2 GB zeroed and released`
and then `C: has 1.1 GB free before generalize` — 0.35 GB above the gate. The
exported image looked equally wrong offline: `df` reported 31.5 GB used against
18.0 GB of files (the September image: 17.6 against 17.2).

Mounting with ntfs3's `showmeta` found it: a 13,086,228,480-byte file in
`$Extend\$Deleted`, timestamped at the zero pass. `Remove-Item` had succeeded and
`Test-Path` was false, but another handle was still open on the file, so NTFS's
POSIX delete moved it out of the namespace with its clusters allocated. It
survived to export. The qcow2 grew only 630 MB because the clusters are zeros;
that growth is the cumulative's files, not WinRE (both images carry the same
~760 MB `Winre.wim` on C:).

- **Clones are unaffected.** A 32 GiB clone of the artifact read 11.97 GiB free
  on first boot and 12.91 GiB once settled: Windows purges `$Deleted` on mount.
- **The holder was not identified.** Defender's `MPLog` never mentions
  `zero.fill`. On an idle lab clone the verbatim `Zero-FreeSpace` released its
  11.4 GB at once, with and without `Flush($true)` before the close. A third run
  with Defender real-time protection off was spoiled: the guest agent dropped the
  call while the script kept running, and the harness rebooted mid-fill, leaving
  an 8.24 GB `zero.fill` (removed by hand).
- **Likely the same phenomenon as before.** The comment it replaces recorded one
  run logging "1.0 GB free" right after the delete and 13.8 GB at the gate, and
  called it reclaim timing. That reads as a holder which let go in time.

Fix: `Zero-FreeSpace` now waits up to 300s for free space to return to its
pre-fill figure less 1 GB and logs a `WARNING` with the held amount if it does
not; the generalize gate, if it fails, names the held file instead of listing
directories. Exercised on the lab clone with the functions cut verbatim from
`Finalize.ps1`, plus a test-only `Remove-Item` wrapper that has a second process
hold `zero.fill` open (with delete sharing) at the moment of the delete. That
reproduced the build's state exactly: name gone, space still allocated.

- **40s hold:** the space returned after 46s and was reported released; the gate
  kept its directory-listing message.
- **330s hold:** `WARNING 11.6 GB ... still allocated after 300s`, then 0.7 GB
  free at the gate — under its 0.75 GB threshold, so the real gate would fail —
  and the gate's message named the held fill file instead of `C:\Windows`. Free
  space returned to 12.4 GB when the holder exited.

## 2026-11-11 — PR #39 verified: C: extends to the end of a large disk

Full `windows-server-2025` build of PR #39 (`Remove-PartitionsBehindSystem`).
The new step logged the Recovery partition behind C: (926,941,184 bytes at
offset 106,445,144,064), `reagentc /disable exit 0`, `Winre.wim` on C:, and the
removal; generalize armed, and the export has three partitions with C: last.

- **150 GiB clone of the PR artifact:** C: 149.89 GiB, nothing unallocated,
  WinRE enabled on C:.
- **150 GiB clone of the September template:** C: stops at 99.01 GiB with 50 GiB
  stranded behind a Recovery entry at 99.13–100.00 GiB. That entry lies past the
  end of the 32 GiB export and holds no data; the clone already ran WinRE from C:.
- **In-place remedy on that clone** (the PR's commands, run live): C: grew from
  99.01 to 149.89 GiB.

`system-volume-extended` passed on both, because it only checks that C: reaches
the shipped size; it cannot see this cap.

## 2026-11-10 — clones cap C: near 99 GiB: a recovery partition's GPT entry survives the truncation

A clone with a 250G disk reported C: at 99.0 GB. Proxmox and the guest both saw a
250G disk. `Get-Partition` listed EFI, MSR, C: at 99.01 GB, and a 0.88 GB Recovery
partition at offset 99.12 GB with no filesystem, with 150 GB unallocated behind
it. `Get-PartitionSupportedSize -DriveLetter C` gave a maximum equal to the
current size, and `reagentc /info` placed the recovery environment on partition 3,
which is C:.

That clone came from an out-of-tree image that uses the same answer-file disk
layout and the same shared `Finalize.ps1`. Reading the primary GPT of the three
templates built from this repo shows which of them carry the same entry (all
three headers still describe a 100 GiB disk, as expected after the truncation):

```text
windows-server-2019  image 30 GiB  EFI 0.00-0.10  MSR 0.10-0.11  Basic 0.11-29.11
windows-server-2022  image 30 GiB  EFI 0.00-0.10  MSR 0.10-0.11  Basic 0.11-29.11
windows-server-2025  image 32 GiB  EFI 0.00-0.10  MSR 0.10-0.11  Basic 0.11-31.11  Recovery 99.10-100.00
```

The disk sections of the 2022 and 2025 answer files are identical, so the fourth
partition is not something the recipe asks for: 2025 creates it during
installation, at the end of the 100G build disk. `Shrink-SystemPartition` then
shrinks C: and the host truncates the image at 32G. The partition's contents are
gone; its entry is not. `ExtendVolumesPlugin` grows C: into the free space that
follows it, and that space ends at the entry.

`system-volume-extended` passed throughout. Verify grows the clone by 4G, so C:
reaches ~36G with nothing in its way; the entry only matters on a disk larger than
about 99 GiB.

**Fix:** `Finalize.ps1` gains `Remove-PartitionsBehindSystem`, run before the
shrink and regardless of `CF_FINAL_DISK_SIZE`. It runs `reagentc /disable` so
`Winre.wim` is back in `System32\Recovery`, removes the recovery partition, and
throws if anything is still behind C: or if what lies there is not a recovery
partition.

On the affected clone, removing the empty partition and `Resize-Partition` to
`SizeMax` took C: from 99.0 to 249.9 GB online, without a reboot.

**Not yet done:** a full 2025 build with the change, and inspecting a 2025 clone
directly — the 2025 evidence here is the template's partition table. Whether
`Remove-Partition` behaves the same on the live recovery partition of a build VM
as it did on the empty one of a clone is what that build will show.

## 2026-08-27 — `cipassword` starting with a YAML indicator breaks every clone

Proxmox interpolates `--cipassword` into its cloud-init user-data unquoted
(confirmed on PVE 9.2.2 with `qm cloudinit dump <vmid> user`). A password
beginning with `@ ! # % * -` makes the document unparseable —
`yaml.scanner.ScannerError ... line 6, column 11`, column 11 being the password's
first character. Cloudbase-Init aborts `UserDataPlugin`; the clone comes up with
no hostname and no password while every earlier plugin logs success. Nothing names
the password, which is what made it expensive.

Not Windows-specific: the same user-data is generated for `nocloud`.

Fixed for Cofoundry's own sentinel (`sentinelPassword()` forces an alphanumeric
first character; `tests/verify-clone.test.ts` round-trips the real document
through a YAML parser). Consumers passing user-supplied passwords remain exposed.

**Supersedes the earlier triage of upstream #34**, which blamed the keyboard-layout
problem. That problem is real and separately fixed, but cannot explain #34:
`cipassword-validates` passes in-guest via `LogonUser`, which never touches a
keyboard layout. An unparseable user-data document does explain it.

## 2026-08-27 — 2019 MTUPlugin fails `WinError 10013`

A rebuilt 2019 clone failed `cloudbase-init-completed` with `plugin 'MTUPlugin'
failed with error '[WinError 10013]'`, twice in one verify run (first boot and
post-reboot) — deterministic, not a flake.

Not caused by the RDP change or the Finalize edits landed the same day: 2022 was
rebuilt from the same tree and passes, and the 2026-08-04 2019 artifact passed.
What is unique is 2019 plus three weeks of newer cumulatives. Everything else on
the clone was healthy — 15 of 16 checks passed.

**Diagnosed by probing a live clone, not by guessing.** MTUPlugin queries DHCP
option 26 by binding UDP/68 itself; `Get-NetUDPEndpoint -LocalPort 68` showed
`svchost` — the DHCP Client service — already holding it. Binding a port another
process owns exclusively is WSAEACCES, surfacing as 10013. 2022/2025 pass with the
same MSI, so this is 2019's service start ordering.

Fix: `mtu_use_dhcp_config=false` in both confs. The adapter was already at
`mtu=1500`, so the query never applied anything — the flag costs no behaviour and
removes a guaranteed failure. Verified on the same clone: 0 failure lines, against
a reproducible failure without it. MTUPlugin stays in the plugin lists; the
specialize conf runs it and nothing else precisely because it never requests a
reboot.

## 2026-08-26 — 2022 clears the restart gate; RDP and winget compose

windows-server-2022 rebuilt with the `PackagesPending` fix and cleared the gate
that had killed it twice: sysprep armed on attempt 1/2, `assert-generalized`
reported the image armed, export completed. Its clone passed `cf verify` (928s)
including `rdp-enabled` — so the restart gate, the RDP enablement from #33, and the
winget work all compose on one artifact.

## 2026-08-25/26 — 2022: `PackagesPending` survives the restart gate

2022 failed twice in a row, ~4h into each attempt, at Finalize's pre-sysprep gate:
`servicing still pending before sysprep (CBS RebootPending/PackagesPending)`.
Twice is signal; once would have been flakiness. The gate was right to refuse — the
bug is that the build reached it in that state.

`restart_check` tested CBS `RebootPending` but not `PackagesPending`, while
Finalize's guard tested both. A cumulative can clear the former on the restart that
follows it and still leave the latter set, so packer reported the machine settled
and provisioning continued.

Finalize's own 10-minute wait cannot rescue that: `PackagesPending` is CBS work
that completes _during_ a restart, so waiting for it to clear on a running system
waits forever and then throws.

Fix: `restart_check` tests `PackagesPending` in all three recipes; Finalize's guard
becomes a backstop rather than the primary gate. The guard also now names what is
pending — which keys, which entries, the last few Setup-log servicing events —
instead of asserting bare. Two four-hour attempts reported only _that_ CBS was
pending, never which package.

## 2026-08-25 — winget missing from shipped 2025 templates (#32)

`Microsoft.DesktopAppInstaller` was absent from 2025 clones. Not a build failure:
every build passed, and the loss was visible only by preserving a VM and looking.

Cause: the deprovision-and-retry fallback in the Appx cleanup. 2025 ships two
coexisting DesktopAppInstaller versions; sysprep rejects the per-user-registered
one, and removing it fails `0x80070032 ERROR_NOT_SUPPORTED` until the sibling's
provisioned entry is dropped. Provisioning is what registers an app into each new
profile, and `remove-build-profile.ps1` deletes the build profile — so every
clone's first logon creates a profile with no winget.

The `provisioned packages: N -> M` reporting added earlier made the loss visible;
it did not stop it.

Fix: after the removal loop, Finalize re-provisions every family whose provisioning
the cleanup dropped, from on-disk payload (`C:\Windows\InboxApps`, then
`%ProgramFiles%\WindowsApps`) — no network. Deliberately generic, not
winget-specific: anything the cleanup drops is something a clone was supposed to
have. Failures are logged, never fatal.

A `winget-present` check asserts `winget.exe` _resolves_ on the clone — a template
whose provisioning survived but never registered for the user is the same defect
from the clone's point of view. 2025-only override (`RECIPE_OVERRIDES`): winget is
not inbox on 2019 or 2022.

## 2026-08-19 — shipped templates enable RDP

Windows Server ships with RDP off, and nothing in the build changed that, so a
clone's only first contact was the noVNC console. That path breaks in practice: the
console types against the guest's en-US layout, so a `--cipassword` containing
symbols typed on a non-US client keyboard arrives as different characters.

Observed live 2026-08-18 on a 2025 clone: `=` typed on a Swedish layout never
matched; the Security log filled with `0xC000006A` while the same string passed an
in-guest `LogonUser` type 2. Convoy provisions clones with only `--cipassword`, so
RDP is the expected first door in.

`Finalize.ps1` sets `fDenyTSConnections=0` and enables the inbox Remote Desktop
firewall group in the post-generalize block — same slot as the WU-policy restore,
same reason: writes after `/quit` land in the sealed image, and the RD rules are
disjoint from the WinRM rules the teardown removes.

Verified live on a clone: the listener came up instantly with no TermService
restart, an external connect to 3389 succeeded, `fw-rules-enabled=3` matched.
Untested on a full build as of this date.

## 2026-08-04 — all three recipes build and verify

| Recipe              | Build | `cf verify`                  |
| ------------------- | ----- | ---------------------------- |
| windows-server-2019 | 1h16m | 15 passed, 1 warned (13m27s) |
| windows-server-2022 | —     | 15 passed, 1 warned          |
| windows-server-2025 | 2h54m | 14 passed, 2 warned (17m27s) |

Both warnings are check defects, not template defects — see windows.md's open
issues. `no-critical-service-failures` fires on all three because it classifies
delayed-auto services by a hard-coded name allowlist; on 2019 it named
`cloudbase-init` itself, whose stopped state at that point _is_ the success
condition. `rearm-headroom` fires on 2025 only and cannot distinguish a real
0-rearm template from a probe that does not match the release.

**2019's first run failed on its last step, not on the image**: `readBootId` was a
single `guestExec` with no retry, and one agent timeout while the guest was arming
autologon discarded a run that had 12 checks passed. Every other phase of
`src/verify/guest.ts` already assumes Windows guest agents go unresponsive under
load. Fixed in `e6e1a57`; the re-run passed cleanly.

## 2026-08-03 — 2025 verified end to end

First successful 2025 build: 2h54m, 14 passed / 2 warned (17m27s), including
`cipassword-validates`, `generalization-state`, `winrm-not-exposed`,
`hostname-applied`, `system-volume-extended`.

**A 2025 clone takes far longer to settle than a 2022 one.** 2022 answered the
agent in ~90s; the 2025 clone spent several minutes at ~80% CPU across 4 cores with
steady disk I/O, console a blank framebuffer throughout, and still finished inside
the 900s window. Before concluding a clone is wedged, sample `/proc/<pid>/stat` and
`/proc/<pid>/io` for the QEMU process — a working clone is visibly busy.

## 2026-08-03 — 2022 verified end to end

`cf verify windows-server-2022` passed on the `124401b` artifact: 15 passed, 1
warned, including `cipassword-validates`, `winrm-not-exposed`, and
`hostname-applied`. Reached after five consecutive clean builds.

The clone side took five layers, each found by reading the guest's own logs offline
(`qemu-nbd` + mount), never by guessing:

    allow_reboot=true            cloudbase-init self-terminated (ControlService 1062)
    reset_service_password=true  next call died (OpenSCManager 1115)
    SetHostNamePlugin            renamed in specialize; reboot landed mid-OOBE
    (still failed)               guest rebooted ~44s into specialize regardless
    -> removed the command       specialize is now just the profile cleanup

**The lesson worth keeping:** after three fixes to cloudbase-init's specialize
entry each surfaced another failure, deleting the command entirely was what worked.
It was never load-bearing — its only purpose was keeping `SetUserPasswordPlugin`
out of specialize, which removal achieves outright. Prefer removing a fragile step
over repairing it when a later stage already does the work.

## 2026-08-03 — clone specialize aborted by the Cloudbase-Init _service_ (solved)

A clone of the `339eccd` artifact settled on its own: agent up at 90s, hostname
applied, cloudbase-init ran to completion and stopped. The event log shows the
designed sequence — winlogon's planned restart at 08:13:23, then a Cloudbase-Init
reboot at 08:16:24 — rather than an abort. The cloudbase-init reboot moved from
~46s to ~2.5 min after boot, which is the delayed auto-start working.

Note the working clone settles (90s) faster than the failing ones took to time out.
The theory that verify's 900s window was simply too short was **wrong**.

**Two earlier readings of this failure were wrong and cost a cycle each:**

1. The randomized `WIN-…` hostname in event 1074 is what **sysprep** assigns on
   generalize. It is _not_ evidence that `SetHostNamePlugin` ran. Removing that
   plugin from the specialize conf therefore changed nothing.
2. `allow_reboot=false` **does** work. `init.py` reads
   `if reboot_required and CONF.allow_reboot: osutils.reboot()` — and the clone's
   `cloudbase-init-unattend.log` ends in the else-branch, so the specialize run
   never reboots.

The reboot came from the cloudbase-init **service**, which `Finalize.ps1` sets to
`Automatic`. On a clone's first boot it starts while specialize/OOBE is still
running, uses `cloudbase-init.conf` (which has `SetHostNamePlugin` and no
`allow_reboot=false`), renames the machine, and reboots mid-pass. Corroboration:
the failed clone carries a populated `cloudbase-init.log` from that service run.

Fix: **delayed auto-start for every release**, not just 2019 — the
`BuildNumber <= 17763` gate assumed 2022/2025 reach `GeneralizationState=7` only
after OOBE completes, and they do not. Plus a specialize-pass conf running
`MTUPlugin` only.

Reading the System event log offline (`python-evtx`, in a venv — system pip is
PEP-668 managed) is what settled this. `setupact.log` and CBS only ever showed
TrustedInstaller _reacting_ to the shutdown.

## 2026-08-03 — the Appx cleanup manufactured its own generalize blocker

`Finalize.ps1`'s Appx cleanup caused the failure it exists to prevent. The image
entered Finalize with 5 provisioned packages and left with 0. Confirmed on a live
2025 guest preserved with `qm set <vmid> --protection 1`:

1. The WU round installs KB5007651. `Microsoft.SecHealthUI` becomes a Store-signed
   package, registered for the build's Administrator **and correctly provisioned**.
   sysprep is happy.
2. The cleanup sees it registered, does not skip, and calls `Remove-AppxPackage
-AllUsers`. Windows refuses `0x80070032 ERROR_NOT_SUPPORTED`. (Per-user removal
   is refused too, `0x80073CFA`; `Set-NonRemovableAppsPolicy -NonRemovable 0`
   reports success and changes nothing.) The package is not removable by any route.
3. The failure drives the deprovision fallback, which **removes the provisioning
   while reporting "Removal failed. Please contact your software vendor."** Payload
   stays; provisioning is gone.
4. The package is now registered-but-not-provisioned — the one state generalize
   refuses — and sysprep aborts `0x80073cf2` naming it.

Fixes: skip `$pkg.NonRemovable`, and never deprovision an entry whose `PackageName`
equals the registered `PackageFullName`.

**The blocker-count warning is not a severity signal.** That image listed 41
registered, non-provisioned packages and generalize objected to exactly one — the
only `SignatureKind` `Store` entry. The other 40 were non-removable inbox
SystemApps.

## 2026-08-03 — 2025: DesktopAppInstaller blocks generalize

2025 cleared both WU rounds for the first time, reached sysprep, and failed to arm
— correctly caught and reported rather than silently exported:

    PROVISIONER ERROR: sysprep did not arm the image for OOBE after 2 attempts
    SYSPRP Package Microsoft.DesktopAppInstaller_1.26.510.0_x64__8wekyb3d8bbwe
           was installed for a user, but not provisioned for all users
    SYSPRP Failed to remove apps for the current user: 0x80073cf2

Two versions coexist — 1.26.510.0 (rejected) and 1.29.280.0. 62 packages attempted,
0 recovered, 47 still registered. The deprovision-and-retry fallback added for Edge
never fired on this path.

Cause: the fallback re-queried `Get-AppxProvisionedPackage` _inside_ the catch, so a
query returning nothing or throwing made the outer catch log `STILL REGISTERED`
with no `deprovisioning` line — a silent no-op. It now uses the list enumerated once
up front, matches on package **family** so both versions are found, deprovisions
each match with its own error handling, and skips frameworks (`$pkg.IsFramework`),
which can never be removed while dependents remain and only inflate the list.

Note 2022 passes with 32 packages still registered, so "still registered" is not
itself fatal — only packages sysprep names are.

## 2026-08-03 — the 2025 finalize space failure

Two consecutive 2025 attempts died at 3h04m each and produced no usable diagnosis,
for two separate reasons:

- **Attempt 1** threw `There is not enough space on the disk` — raised by whichever
  statement after the zero pass happened to need a write first, so it named neither
  the drive nor the consumer. This is the guest's C:, not the node (which had 400G
  free). Finalize shrinks C: to `final_disk_size` minus 1G before sysprep, so the
  partition is ~31G while sysprep and the Appx work run.
- **Attempt 2** failed the arming gate twice, and the gate's own error told the
  reader to inspect a log on a VM that no longer existed.

**`C:\Windows.old` was investigated and ruled out.** The 2025 checkpoint cumulative
is applied as a full OS re-deploy, so the directory _is_ created and looked like the
obvious 2025-only consumer. Measured on the live guest it is an empty stub — 0
files, 0 enumeration errors. Note a naive `Get-ChildItem -Recurse -Force
-ErrorAction SilentlyContinue | Measure-Object Length -Sum` also returns 0 for a
_populated_ tree, because ACLs stop the enumeration and the error is silenced;
count the errors before believing the size. Finalize removes it anyway; it reclaims
nothing on this release.

The instrumentation matters more than either fix: a build whose failure mode is
"3 hours, then a sentence" cannot be debugged, only guessed at. Windows provisioner
scripts are now parse-checked by `tests/windows-ps-syntax.test.ts` using `pwsh`,
since a syntax error in `Finalize.ps1` otherwise costs a full rebuild to find.

## 2026-08-02 — `allow_reboot` and `reset_service_password`

Root cause found on an image the export gate had already certified as correctly
generalized and armed. The template was fine; every _clone_ failed specialize and
looped on "The computer restarted unexpectedly", so Cloudbase-Init never ran and
verify failed with `Cloudbase-Init did not settle within 900s`.

Chain, from the clone's own logs read offline via qemu-nbd:

    Panther/setupact.log        SETUPUGC.EXE specialize -> process exit code = 3
    Panther/UnattendGC/…        cloudbase-init.exe … && exit 1 || exit 2
                                Process returned with exit code 0x2
    cloudbase-init-unattend.log CRITICAL pywintypes.error: (1062,
                                  'ControlService', 'The service has not been started.')

`SetHostNamePlugin` requests a reboot after renaming. Cloudbase-Init defaults to
`allow_reboot=true`, so it acts on that itself: `terminate()` stops the
cloudbase-init _service_ — but during specialize it runs as a console process, the
service is not started, `ControlService` raises 1062 unhandled, the non-zero exit
takes the `|| exit 2` branch, SetupUGC returns 3, and specialize fails every boot.
The reboot is the _unattend's_ job: `&& exit 1` is what signals
`WillReboot=OnRequest`, and cloudbase-init must exit 0 for that to happen.

**`allow_reboot=false` alone was not enough.** The next call in the same family
failed: `configure_host()` opens by resetting the cloudbase-init service account
password and respawning as that user —
`pywintypes.error: (1115, 'OpenSCManager', 'A system shutdown is in progress.')`,
`SetupUGC returning with exit code [4]`. Fix: `reset_service_password=false`.

**Both flags ship in the MSI's stock conf** and were lost because `Finalize.ps1`
overwrites that file wholesale. The general lesson: the specialize-pass run is a
_console_ invocation, so every service-oriented path in `configure_host()` has to be
disabled by config.

Note what this says about the export gate: a template can be genuinely generalized
and armed and still produce unusable clones. The gate proves the image is armed;
only `cf verify` proves a clone boots.

## 2026-08-02 — pending flags alone are insufficient

A 2022 build rebooted twice after round one, 79 seconds apart, with the CBS/WU
flags clear throughout — captured live from the guest:

    13:21:15  BOOT TIME CHANGED 11:00:10 -> 13:20:44   (packer's restart)
    13:21:29  cbsPending=False wuPending=False servicingRunning=True
    13:22:27  BOOT TIME CHANGED 13:20:44 -> 13:22:03   (second, unsolicited)
    13:24:48  cbsPending=False wuPending=False servicingRunning=False

The registry flags describe work already _queued_; they say nothing about servicing
still executing. `TiWorker`/`TrustedInstaller` running is the signal that another
restart may still be coming. With only the flag checks, packer resumed into that
window and the second reboot destroyed the uploaded provisioner script. The process
check must stay alongside the flags; minimum uptime went 120s → 180s.

## 2026-08-02 — provisioner uploads race the post-update reboots

Even with `restart_check` correctly holding through the double reboot (verified
16:14–16:18Z: it waited past both until `servicingRunning` went False), a
provisioner upload can still fail to land. Three builds were lost this way, each
with a _different_ missing file:

    script-<uuid>.ps1              "is not recognized"        (before the gate existed)
    script-<uuid>.ps1              "never arrived within 300s"
    packer-ps-env-vars-<uuid>.ps1  "is not recognized"

`ps_execute` now reports each by name instead of falling through to `. $_v` and
producing a vague "not recognized". The important change is `max_retries = 2` on
every powershell provisioner: a lost upload used to cost the entire ~3h build.
Treat the upload as inherently unreliable in the window after a cumulative rather
than something a wait can fully prevent.

## 2026-08-01 — the round-two reboot is TrustedInstaller, not the Update Orchestrator

Measured directly at 10:12Z by polling the live guest's System log (`wu-capture.sh`,
event 1074 on VM 200107):

    10:08:42 id=1074  The process C:\Windows\servicing\TrustedInstaller.exe
             has initiated the restart … Operating System: Upgrade (Planned)
             Reason Code: 0x80020003

Sequence on that guest, all within ~90 seconds: packer's restart at 10:07:22, event
log back at 10:07:42, then an **unsolicited** TrustedInstaller restart at 10:08:42.
The servicing stack performs its own planned restart to finish committing the
update, one minute after the machine returns from packer's. That second reboot kills
the provisioner.

**This is why none of the update suppression works.** `NoAutoUpdate` governs the AU
agent and the `UpdateOrchestrator\Reboot*` tasks govern USO-initiated restarts.
Neither has authority over TrustedInstaller. Do not re-attempt suppression as a fix.
`4e1e166`'s re-arm works exactly as instrumented and the build **still** died 2.5
min into round two — the fourth identical 2025 failure. Keep the re-arm (a re-armed
orchestrator is its own hazard) but do not expect it to fix this.

The same run showed why 2022 survives where 2025 dies, and it is timing, not a
per-release difference: TrustedInstaller rebooted the 2022 guest _while packer was
still inside its restart-wait loop_, so packer never resumed into a session about to
be killed. On 2025 the same reboot lands after packer has resumed.

Fix: `restart_check` re-keyed off process presence and onto pending reboot state,
plus an uptime floor.

## 2026-08-01 — superseded: the policy-wipe theory (right observation, wrong conclusion)

Installing a cumulative **does** wipe the suppression — measured directly on a live
2022 guest during round one via `qm guest exec`:

    HKLM:\…\WindowsUpdate\AU
      AUOptions = 3            <- Windows' own value
      (NoAutoUpdate and NoAutoRebootWithLoggedOnUsers are GONE)
    UsoSvc  Running/Automatic   Schedule Scan  Ready   Reboot_AC  Disabled

`Install.ps1` writes those values once, at install time, and the round-one
cumulative removes them. That is real, and `WU.ps1` now re-arms the suppression at
the start of each round and after the installs. But it is **not** what kills round
two — see the TrustedInstaller entry above.

An earlier note claiming the suppression was "still present, not a lost fix"
checked the _source_, never the _guest_. That is the recurring mistake in this
whole investigation: the packer log cannot distinguish an orchestrator reboot from
a load-related WinRM drop, which is why the 07-31 investigation stalled on a
concurrency correlation. Capture the guest directly.

## 2026-08-01 — tried and failed: `restart_check` keyed on process presence

Do not re-attempt this check in this form. 2025 ran with it and failed at 1h58m
with the byte-identical round-two signature. Measured effect: the post-round-one
restart took ~8 min with it versus ~7.4 min without — i.e. **it added nothing
beyond its own 180s uptime floor**.

Why: `TiWorker`/`TrustedInstaller` are a **weak busy signal**. Probing a live 2022
guest mid-update showed `TrustedInstaller` `Stopped` and no `TiWorker` process at
all. Those processes are absent for most of the servicing window, so the gate opens
immediately.

The `ps_execute` hardening landed alongside it (wait-for-upload 120s → 300s, and a
named `script never arrived at <path>` failure instead of running the missing path)
is independent and worth keeping.

## 2026-08-01 — the silent non-generalized export: the WinRM firewall teardown

Root cause of the 2026-07-31 silent export, identified 13:26Z. `Finalize.ps1`
restored the stock WinRM firewall exposure _before_ the Appx cleanup and sysprep.
The build NIC sits on an unidentified (Public-profile) network, so removing
`WinRM-HTTP` and disabling the Public-profile HTTP-In rule drops packer's live WinRM
session. The script kept running on the guest — sysprep ran, and failed — but its
output and exit code never got back, and **packer read the disconnect as provisioner
success** and went straight to export.

The evidence is the truncation point: the log ends at `==> restore stock WinRM
firewall exposure`, next line is packer's `Stopping VM`, identical across both runs.
The earlier `3094234` diagnosis (stale `$LastExitCode`) was a real weakness but not
this — `ps_execute` never got the chance to return anything.

**Moving only part of it is not enough (21:45Z).** With the firewall rules moved,
Finalize reached the Appx step for the first time and truncated _there_ instead,
because the Basic/`AllowUnencrypted` policy unpin was still above sysprep. Packer
connects with Basic auth over unencrypted HTTP, so `winrm set .../auth
@{Basic="false"}` cuts its session exactly as the firewall removal did.

The rule: **nothing above sysprep may touch WinRM auth, its policy keys, or its
firewall rules.** Everything moved together to after generalize.

## 2026-08-01 — a failed sysprep shipped a "successful" template

A 2022 build reported `finished after 3 hours 7 minutes` and published an artifact.
Offline inspection showed it was **never generalized at all**:

| marker                  | good 2019 template           | this 2022 artifact         |
| ----------------------- | ---------------------------- | -------------------------- |
| `SetupType`             | 2                            | **0**                      |
| `CmdLine`               | `oobe\windeploy.exe`         | **empty**                  |
| `ImageState`            | `…GENERALIZE_RESEAL_TO_OOBE` | **`IMAGE_STATE_COMPLETE`** |
| `Sysprep_succeeded.tag` | present                      | **absent**                 |

Facts from the artifact itself: sysprep ran and failed at 23:07:16 in Appx
pre-validation (`Microsoft.MicrosoftEdge.Stable_150…` registered per-user by a WU
round; 2019 is immune because legacy Edge is not an Appx package); the script did
reach sysprep; Finalize's own arming gate never recorded an attempt, so the guest
script was cut off; and **packer never saw a failure**.

**This is most likely the original "Mode B".** Every earlier theory —
post-cumulative CBS corruption, a WMI race, transient generalize corruption — was
inferred from error lines later falsified. This one needs no inference: sysprep
fails, nothing propagates the failure, the unarmed image exports as a success. It
predicts the observed intermittency (whether generalize completes before packer
moves on is timing- and load-dependent) and explains the 2026-07-24 02:43Z template
without appealing to a guest-internal reboot.

Three fixes, each defensive at a different layer:

1. `ps_execute` wraps the script call in `try/catch`. It previously ended `exit
$LastExitCode`, which reflects the last _native_ command, so a thrown error could
   exit with a stale `0`.
2. `recipes/_shared/post/assert-generalized.sh` (new) reads the finished disk **from
   the host** and fails the build unless the image is generalized and armed, dumping
   the guest's `setuperr.log` on failure. No guest-side exit-code plumbing can mask
   it.
3. `Finalize.ps1` unregisters per-user Appx packages not provisioned for all users.

**Gate confirmed working on a live build the same day (13:26Z):**

```
assert-generalized: FAIL Sysprep_succeeded.tag missing — sysprep did not generalize this image
--- guest sysprep setuperr.log (last 20 lines) ---
SYSPRP Package Microsoft.MicrosoftEdge.Stable_150.0.4078.105… was installed for a user…
assert-generalized: REFUSING to export — every clone would stick at GeneralizationState 3
```

The 07-31 silent export, caught loudly, with the culprit named.

**Fix 3 was not sufficient** — it ran and Edge still blocked sysprep, and its
`Remove-AppxPackage -ErrorAction SilentlyContinue` swallowed the reason, so the
build log named nothing and the failure surfaced three hours later as a bare
`0x80073cf2`. Changed so per-package failures print, Edge processes are stopped
first, and survivors are listed by name. Still deliberately non-fatal: sysprep's
pre-validation and the gate remain the authority.

Packer also emits a cosmetic `Error destroying builder artifact: … msgpack decode
error … bad artifact: []` on this path — a plugin quirk when a post-processor
fails, not a separate fault.

Still open: the precise mechanism by which packer concluded success. Not worth
another build cycle, because fix 2 makes the outcome safe either way.

## 2026-08-01 — 2022 Windows Update round-one stall (unexplained)

Distinct from the round-two failure. A 2022 build sat at `install 20%` for 145+
minutes, versus 112 and ~120 min on the two prior runs, with the guest genuinely
idle rather than slow:

- `SoftwareDistribution\Download` frozen at exactly 1,132,977,685 bytes across a
  45-second sample; ~2.5 KB of network received.
- Host-side over 30s: +53 KB disk read, +578 KB disk write, kvm at 8% of one core.
- `TrustedInstaller` `Stopped`, no `TiWorker`, `CBS.log` untouched for 20 minutes
  while WUA still reported `install 20%`.

The bound is `WU.ps1`'s own 3-hour deadline. This run was cancelled before reaching
it, so it is unknown whether the stall self-resolves. Both prior runs _did_ break
out of this plateau after ~2 hours, so a long idle stretch is not by itself proof
of a hang.

## 2026-07-31 — node-only experiments recovered; the "corruption signature" falsified

The 2026-07-24 session continued with **uncommitted** `Finalize.ps1` experiments
that survived only in the node's content-addressed build snapshots
(`/var/lib/vz/dump/cofoundry-snapshots/<hash>/` — these record exactly what each
build ran; treat them as ground truth when the working tree has moved on). Eight
2019 builds ran over 07-23/24 in three stages: the repo script with plain
`/shutdown`; a settle gate before sysprep; then `/quit` plus a retry loop keyed on
grepping `setuperr.log` for `Compat-Gentel|re-specialize internal
providers|RunExternalDlls`.

The final 10:24 template was inspected **offline** (decompress, `vma extract`,
ntfs3 loop-mount at the `sgdisk -p` offset, `reged -x`). Findings, evidence at
`/root/win2019-evidence-20260731/`:

- It is **correctly armed**: `SetupType=2`, `CmdLine="oobe\windeploy.exe"`,
  `OOBEInProgress=1`, `ImageState=IMAGE_STATE_GENERALIZE_RESEAL_TO_OOBE`.
- Its `setuperr.log` nevertheless contains **every** error previously blamed for
  Mode B — `MRTGeneralize: ERROR: Failed ConnectServer`, `Failed to re-enable
Compat-Gentel custom trigger`, BCD `c000000d`. **These appear in known-armed
  builds: benign noise, not a corruption signature.** The stage-3 retry heuristic
  flagged this good build "corrupt" on both attempts and shipped it with a false
  warning. The earlier WMI-race reading of `Failed ConnectServer` loses its
  evidence with it.
- `RespecializeCmdLine = sysprep /respecialize /quiet` is present in this armed
  template too — **normal** on a resealed image, not a Mode-B artifact.
- The real Mode-B anomaly reduces to exactly one thing: `SetupType=0`/empty
  `CmdLine`.
- Proxmox task logs show every build, broken and good, was captured with an
  identical `qmshutdown → qmtemplate → qmstop → vzdump` sequence. If a post-sysprep
  boot consumed the arming, it happened guest-internally and is invisible in
  retained host logs. The 02:43 vma was overwritten, so this cannot be settled
  retroactively.

Handling that superseded both node-only experiments: keep the settle gate, run
sysprep `/quit`, **assert the armed markers directly** instead of grepping error
lines, retry once, and fail the build if still unarmed. Move the WU auto-reboot
restore to after generalize. Delete the plaintext-password `cb-sysprep-unattend.xml`
before power-off (the `/quit` flow finally allows this).

Live verify of that armed 10:24 template confirmed the offline prediction end to
end. Two verify-side defects surfaced and were fixed:

- **`--sshkeys` on a Windows clone makes `SetUserSSHPublicKeysPlugin` fail**
  (`[WinError 2]`) because the template ships no OpenSSH. Verify no longer seeds SSH
  keys for Windows clones, and `Finalize.ps1` drops the plugin. See windows.md for
  how to reverse this if key injection is wanted back.
- **`waitForWindowsInit` could declare done before SetHostName's rename reboot**
  ("Plugins execution done" lands pre-reboot), so the check phase raced the reboot.
  The wait now also requires the sentinel hostname to be the active computer name.

## 2026-07-24 — 2019 clone failures: two distinct modes

Run #51's 2019 verify failed with `Cloudbase-Init did not settle within 900s`. Live
characterisation (restore the export, `qm clone`, boot — the failure is at clone
first boot, not build time) found **two** modes, only one of which the earlier
"GeneralizationState sticks at 3" note described.

**Mode A — reaches state 7 but OOBE blocks on the region screen (fixed).**
`GeneralizationState` does reach 7 and Cloudbase-Init runs, but OOBE stops on the
interactive "Hi there" region/language/keyboard screen and never completes, so no
unattended logon happens. The `Hide*` flags do not cover that first screen — only a
`Microsoft-Windows-International-Core` component does, which the per-recipe
`autounattend.xml` has for the build but the clone answer file lacked. Fixes, all
validated live on clones:

- Inject `Microsoft-Windows-International-Core` (en-US) into the clone's oobeSystem
  unattend.
- Set Cloudbase-Init to delayed-auto-start (scoped to 2019 at the time; later
  extended to every release). A 2019 clone hits state 7 while OOBE is still on
  screen, so an Automatic-start service ran plugins before VDS/WMI/user-profile were
  ready, and its SetUserPassword landed _before_ oobeSystem re-seeded the
  AdministratorPassword — shipping clones with the build's throwaway password.
- Drop `CreateUserPlugin`: Administrator already exists, and the plugin's only
  effect was opening a logon session that re-created the profile
  `remove-build-profile.ps1` deletes.
- Calibrate verify: `cloudbase-init-completed` asserts "Plugins execution done"
  plus no `plugin '<name>' failed with error`/`CRITICAL`, instead of grepping every
  `ERROR` line — every Proxmox Windows clone logs benign ERRORs ("… is currently not
  supported" for the cipassword cloud-config modules; "Invalid Debian config to
  parse" for the netcfg parser). `waitForWindowsInit` requires the completion
  marker, because a delayed-auto service reads as Stopped before it fires.

**Mode B — stuck at `GeneralizationState=3`, specialize never runs.** The clone
boots straight to the lock screen with no `C:\Windows\Panther\setupact.log` and the
build's `C:\Users\Administrator` intact — the first-boot specialize/OOBE passes
never ran, so no Mode-A fix can help. Per-build and intermittent: two clones of a
template built 02:43 both stuck at 3, while two clones of an earlier template both
reached 7, with the only source diff being a runtime config line that cannot affect
sysprep.

The theory at the time was the Windows-Update servicing state at sysprep time (the
working build's update round _rolled back_; the broken build's cumulative installed
cleanly), with `SetupType=0`/empty `CmdLine` and a failing `sysprep /respecialize
/quiet` (`0x8007001f`) as the signature. **Superseded twice**: the error-line
signature was falsified on 07-31, and the actual mechanism was found on 08-01 —
sysprep failed and nothing propagated the failure.

**Dead ends from this session (do not retry).** A `SetupComplete.cmd` forcing
`GeneralizationState=7` never fires — it is gated on the OOBE completion that never
happens. An AtStartup task forcing 7 is fragile and non-deterministic: it can force
7 mid-setup, so Cloudbase-Init reboots mid-specialize and bricks the clone. Forcing
7 treats a symptom; the Mode-A fix is letting OOBE complete.

## 2026-07-21 — verified defect: the seeded AdministratorPassword overwrites the cipassword

Verified on the first clone (2025, first build of this flow) with a full paper
trail. On first boot:

1. Cloudbase-Init's sysprep-phase run executes the full MAIN plugin stage **during
   specialize**: `cloudbase-init.log` 06:37:08, `Password succesfully updated for
user Administrator` (the Proxmox `cipassword`).
2. The **oobeSystem pass runs after it**: `Panther\UnattendGC\setupact.log`
   06:37:37, `[Shell Unattend] UserAccounts: Password set for 'Administrator'` —
   applying the seeded build password **29 seconds later**.
3. Cloudbase-Init's plugins are run-once per instance, so nothing re-applies the
   cipassword on later boots.

Net effect: every clone's final Administrator password is the build's per-build
secret, which is deleted with the build workdir. The original design assumed
Cloudbase-Init would overwrite the seeded password seconds into first boot — exactly
backwards.

Workaround at the time: `qm guest exec <vmid> -- net user Administrator <pw>`.

**Fix (2026-07-31), the generalized third direction:** the mechanism is that the
specialize-pass run used the MSI's shipped conf, which runs the **full** plugin
stage — consuming `SetUserPasswordPlugin`'s run-once slot before oobeSystem applies
the seeded password. `Finalize.ps1` overwrites that conf with a restricted one, so
the password is applied by the post-OOBE **service** run, after oobeSystem — the
same ordering delayed-auto start already gave 2019. `cipassword-validates` is the
direct regression check.

Everything else in the rewritten flow verified GOOD on the same clone:
`GeneralizationState=7`, all plugins ran, `C:\Users` contains only `Public`,
`cb-sysprep-unattend.xml` deleted, no WinRM firewall rules, Panther password
scrubbed (`*SENSITIVE*DATA*DELETED*`).

## 2026-07-21 — Windows Update auto-reboot suppression verified

All three recipes built to completion (2025 at 1h28m of provisioning) with both WU
rounds finishing and no mid-round orchestrator reboot killing a provisioner. This
verified the `NoAutoUpdate`/`NoAutoRebootWithLoggedOnUsers` policy plus the
`UpdateOrchestrator\Reboot*` task disables — later found insufficient against
TrustedInstaller (see 08-01) and to be wiped by each cumulative (see the policy-wipe
entry).

**Recurrence 2026-07-31 under concurrent load.** A 2025 build errored after 1h58m
with the exact original signature. The distinguishing condition versus the 07-21
verification was **concurrency**: two Windows builds in parallel, node load ~9.8,
1h58m to reach round two versus 1h28m total on the quiet run. A concurrently
running 2022 build passed straight through the same window, so it was not a blanket
regression. That correlation was a dead end — the cause was TrustedInstaller, found
only by capturing the guest.

## 2026-07-21 — Setup quit-confirmation modal opened by the boot keypress blanket

Observed live on 2025: three identical "Timeout waiting for WinRM" failures at
exactly 46m14s — the 45m `winrm_timeout` plus fixed overhead, so the identical
duration carries no information about _where_ the guest stalled. A console
screendump of the fourth attempt showed Setup at "23% complete" with a
**"Windows Server Setup — Are you sure you want to quit?"** modal open, focus on
**No**.

The ~60-second `<enter>` blanket covering the OVMF boot prompt keeps typing after
WinPE's GUI loads. The "Installing Windows Server" screen has a single focusable
Cancel button, so a stray Enter opens the modal; any _following_ Enter presses the
modal's default No and closes it — which is why the burst usually gets away with it
— but when the modal opens on the burst's final keystroke, nothing dismisses it.
Whether the race hits depends on how fast WinPE loads, i.e. node I/O load: three
parallel Windows builds reproduced it 3/3, a staggered run the previous day passed.

Live rescue, verified: `qm sendkey <build-vmid> ret` presses the focused No and the
install resumes at once — progress jumped 23% → 56% within seconds, confirming the
modal gates phase transitions. `esc` does **not** close it.

**Applied 2026-08-03 to 2025 only:** the blanket types `<up>` instead. It recurred
that day as the same timeout at 46m17s, so the race is not rare enough to ride out
on retries — each attempt costs ~46 minutes and 07-21 needed four. Deliberately not
applied to 2019/2022, which are verified working; changing a proven recipe on an
untested hypothesis is the wrong trade. The risk is cheap to carry: if OVMF ever
stops honouring the key, the failure is immediate and unmistakable ("no bootable
device" within minutes), not a 46-minute stall.

## 2026-07-21 — gray desktop on a clone: the stale Administrator profile

A cloned VM reached the logon screen, accepted the password, and showed a gray
desktop — no wallpaper, icons, or taskbar, though Ctrl+Alt+Del and Task Manager
worked. Diagnostic signature, confirmed on VM 101 (build 26100.33158):

- `explorer.exe` **is running** and persists; it is not the crasher.
- Application log repeats roughly every 31 seconds: `Faulting application name:
ShellHost.exe … Faulting module name: ControlCenter.dll … Exception code:
0xc0000409` (`STATUS_STACK_BUFFER_OVERRUN`, the `__fastfail` path — a deliberate
  abort, not file damage).
- `sfc /verifyonly` reports **no** integrity violations.
- `ControlCenter.dll` and `ShellHost.exe` share a `LastWriteTime`, so they are from
  the same servicing transaction.
- A newly created local account logs into a full working desktop.
- Deleting the profile and logging back in as Administrator produces first-run
  setup and then a working desktop.

The last two are decisive: the image is fine, only the profile is bad.
`sysprep /generalize` does not delete user profiles, so the template shipped
`C:\Users\Administrator` exactly as the build left it, and its per-user shell state
still referred to pre-generalize package identities.

Handling: `remove-build-profile.ps1` injected as a `RunSynchronousCommand` into the
specialize pass, which runs as SYSTEM before any logon loads the profile — the first
point it can be deleted, since `Finalize.ps1` itself is running as Administrator.
Plus `DisablePrivacyExperience=1`, because a fresh profile would newly hit the
per-profile privacy prompt that `SkipUserOOBE` does not cover.

Verified on the first 2025 build of this flow: `C:\Users` contained only `Public`,
and OOBE auto-completed with no operator prompt.

## 2026-07-21 — Cloudbase-Init never runs on a clone (OOBE never completes)

A clone prompted for an Administrator password at first boot and never applied the
cloud-init password, hostname, or volume extension. `cloudbase-init.log` filled with
one line per second, forever:

    INFO cloudbaseinit.osutils.windows Waiting for sysprep completion.
    GeneralizationState: 3

`wait_for_boot_completion` blocks until `GeneralizationState` reaches 7. The shipped
Cloudbase-Init `Unattend.xml` drives OOBE with `<SkipMachineOOBE>`/`<SkipUserOOBE>`,
both deprecated: they suppress the screens without running the completion work that
advances that value.

Confirmed on VM 101 via `qm guest exec`: state read 3 with `ImageState` empty;
setting it to 7 and restarting the service released it, and every plugin ran on the
next poll.

Handling: `Finalize.ps1` rewrites the `oobeSystem` block of the unattend copy it
passes to sysprep — the deprecated skip pair replaced with explicit `Hide*` settings
plus a `UserAccounts/AdministratorPassword`, the combination the per-recipe
`autounattend.xml` already uses. The OOBE node is rebuilt in schema order rather
than appended to; the schema validates its children as an ordered sequence.
