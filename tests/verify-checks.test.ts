import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CheckContext, GuestCheck } from '@/verify/checks/types.ts'
import { checksForPhase, renderScript } from '@/verify/checks/types.ts'
import { linuxSuite, sshKeyBody } from '@/verify/checks/linux.ts'
import { windowsSuite } from '@/verify/checks/windows.ts'
import { verifyWindowsStaticNetwork } from '@/verify/clone.ts'
import { bashPath } from './bash-path.ts'
import {
    isWindowsRecipe,
    mergeChecks,
    suiteFor,
} from '@/verify/checks/index.ts'
import type { RecipeInfo } from '@/config.ts'

const ctx: CheckContext = {
    hostname: 'cfv-abc123',
    ciUser: 'cfverify',
    ciPassword: 'p\'w"d$x',
    sshPublicKey:
        'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyBody test@host',
    minRootBytes: 34_359_738_368,
    buildPassword: "bu'ild-pw",
    firmware: 'seabios',
}

const recipe = (name: string): RecipeInfo => ({
    name,
    path: `recipes/${name}.pkr.hcl`,
    display: name,
    arch: 'amd64',
})

const pwsh = spawnSync('sh', ['-c', 'command -v pwsh']).status === 0

describe('suite selection', () => {
    test('routes windows recipes to the windows suite', () => {
        expect(isWindowsRecipe('windows-server-2025')).toBe(true)
        expect(isWindowsRecipe('ubuntu-24.04')).toBe(false)
        expect(suiteFor(recipe('windows-server-2019')).shell).toBe('powershell')
        expect(suiteFor(recipe('almalinux-9')).shell).toBe('sh')
    })

    test('an override replaces the base check sharing its id', () => {
        const base: GuestCheck[] = [
            {
                id: 'a',
                description: 'a',
                script: 'true',
                severity: 'fail',
                phase: 'first-boot',
            },
            {
                id: 'b',
                description: 'b',
                script: 'true',
                severity: 'fail',
                phase: 'first-boot',
            },
        ]
        const overrides: GuestCheck[] = [
            {
                id: 'b',
                description: 'relaxed b',
                script: 'true',
                severity: 'warn',
                phase: 'first-boot',
            },
            {
                id: 'c',
                description: 'extra c',
                script: 'true',
                severity: 'fail',
                phase: 'first-boot',
            },
        ]
        const merged = mergeChecks(base, overrides)
        expect(merged.map(c => c.id)).toEqual(['a', 'b', 'c'])
        expect(merged[1]!.severity).toBe('warn')
        expect(merged[1]!.description).toBe('relaxed b')
    })
})

describe.each([
    ['linux', linuxSuite],
    ['windows', windowsSuite],
])('%s suite integrity', (_name, suite) => {
    test('check ids are unique', () => {
        const ids = suite.checks.map(c => c.id)
        expect(new Set(ids).size).toBe(ids.length)
    })

    test('every check is reachable from a phase the runner executes', () => {
        const phases = ['first-boot', 'post-reboot', 'post-logon'] as const
        const reachable = phases.flatMap(p => checksForPhase(suite, p))
        expect(reachable.length).toBe(suite.checks.length)
    })

    test('the uniformity threshold leaves room for a real screen', () => {
        expect(suite.screenUniformThreshold).toBeGreaterThan(0.9)
        expect(suite.screenUniformThreshold).toBeLessThan(1)
    })
})

describe('linux checks', () => {
    test('every script is valid POSIX shell', () => {
        for (const check of linuxSuite.checks) {
            const result = spawnSync('sh', ['-n'], {
                input: renderScript(check, ctx),
                encoding: 'utf8',
            })
            expect(result.status, `${check.id}: ${result.stderr}`).toBe(0)
        }
    })

    test('a systemd failure reports the journal, not just the unit name', () => {
        // "grub2-common.service loaded failed failed Record successful boot for
        // GRUB" was the entire diagnostic run 30868276107 produced for
        // ubuntu-26.04; the cause ("grub-editenv: error: invalid environment
        // block") was one journal line away inside the guest. Both phases must
        // dump it, and only on the failing path.
        for (const id of ['systemd-healthy', 'systemd-healthy-first-boot']) {
            const script = renderScript(
                linuxSuite.checks.find(c => c.id === id)!,
                ctx
            )
            expect(script, id).toContain('journalctl')
            // Reached only after the poll loop gives up, so a healthy guest
            // never pays for it.
            expect(script.indexOf('journalctl'), id).toBeGreaterThan(
                script.indexOf('system state:')
            )
        }
    })

    test('sentinel values reach the scripts that assert them', () => {
        const byId = (id: string): string =>
            renderScript(linuxSuite.checks.find(c => c.id === id)!, ctx)
        expect(byId('hostname-applied')).toContain(ctx.hostname)
        expect(byId('ci-user-exists')).toContain(ctx.ciUser)
        // disk-fully-partitioned measures the partition table, not a sentinel.
        expect(byId('disk-fully-partitioned')).toContain('lsblk')
    })

    test('key matching uses the key body, so a differing comment still matches', () => {
        const body = sshKeyBody(ctx.sshPublicKey)
        expect(body).toBe('AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyBody')
        const script = renderScript(
            linuxSuite.checks.find(c => c.id === 'no-foreign-authorized-keys')!,
            ctx
        )
        expect(script).toContain(body)
        expect(script).not.toContain('test@host')
    })

    test('byte sums survive awk formatting and 32-bit truncation', () => {
        // %.6g turns a multi-gigabyte count into 5.36556e+09, which the shell
        // then rejects with "Illegal number" — observed against a real guest.
        const script = renderScript(
            linuxSuite.checks.find(c => c.id === 'disk-fully-partitioned')!,
            ctx
        )
        // Bare print gives %.6g (5.36556e+09); mawk's %d saturates at
        // 2147483647 past 2GiB. Both observed against a real guest.
        expect(script).toContain('printf "%.0f')
        expect(script).not.toMatch(/printf "%d/)
        expect(script).not.toMatch(/END\{print s/)
    })

    test('the packer build-user teardown has a direct regression check', () => {
        // The recipe teardown is `userdel ... || true`, so a failed removal is
        // silent at build time; this check is what makes it loud at verify.
        const script = renderScript(
            linuxSuite.checks.find(c => c.id === 'no-build-user')!,
            ctx
        )
        expect(script).toContain('getent passwd packer')
        expect(script).toContain('/home/packer')
        expect(script).toContain('/etc/sudoers.d/')
    })

    test('no-build-user fails on a NOPASSWD grant that never names packer', () => {
        // The kickstarts grant `%wheel ALL=(ALL) NOPASSWD:ALL` in their own
        // file. A check that searched for "packer" passed with it still there.
        const root = mkdtempSync(join(tmpdir(), 'cf-sudoers-'))
        try {
            mkdirSync(join(root, 'etc/sudoers.d'), { recursive: true })
            writeFileSync(
                join(root, 'etc/sudoers'),
                'root ALL=(ALL) ALL\n# %wheel ALL=(ALL) NOPASSWD: ALL\n'
            )
            // cloud-init writes this for the users it creates on the clone.
            writeFileSync(
                join(root, 'etc/sudoers.d/90-cloud-init-users'),
                'root ALL=(ALL) NOPASSWD:ALL\n'
            )
            // Every path the check reads points into the temp root, the user
            // lookup included: CI runner images can have a real `packer` user.
            const fake = bashPath(root)
            const script = renderScript(
                linuxSuite.checks.find(c => c.id === 'no-build-user')!,
                ctx
            )
                .replaceAll('/etc/sudoers', `${fake}/etc/sudoers`)
                .replaceAll('/home/packer', `${fake}/home/packer`)
                .replace(
                    'getent passwd packer',
                    `grep -qs '^packer:' ${fake}/etc/passwd`
                )
            const run = () =>
                spawnSync('sh', ['-c', script], { encoding: 'utf8' })

            expect(run().status).toBe(0)

            writeFileSync(
                join(root, 'etc/sudoers.d/wheel'),
                '%wheel ALL=(ALL) NOPASSWD:ALL\n'
            )
            const leaked = run()
            expect(leaked.status).toBe(1)
            expect(leaked.stdout).toContain('sudoers.d/wheel')
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    test('static-network-applied fails when the panel nameserver is past the third', () => {
        // el8/el9 images shipped the build's three resolvers; cloud-init
        // appended the panel's as the fourth, which glibc never reads.
        const dir = mkdtempSync(join(tmpdir(), 'cf-resolv-'))
        try {
            const script = renderScript(
                linuxSuite.checks.find(c => c.id === 'static-network-applied')!,
                {
                    ...ctx,
                    staticNetwork: {
                        ip6: 'fd5e:cf0:7e57::2',
                        nameserver: '9.9.9.9',
                    },
                }
            )
                .replaceAll(
                    '/etc/resolv.conf',
                    bashPath(join(dir, 'resolv.conf'))
                )
                // The address half needs a real guest; only DNS is under test.
                .replace(/^ip -6 .*$/m, 'true || {')
            const run = (resolv: string) => {
                writeFileSync(join(dir, 'resolv.conf'), resolv)
                return spawnSync('sh', ['-c', script], { encoding: 'utf8' })
            }
            expect(
                run(
                    'nameserver 10.10.10.1\nnameserver 2606:4700:4700::1111\n' +
                        'nameserver 2001:4860:4860::8888\nnameserver 9.9.9.9\n'
                ).status
            ).toBe(1)
            expect(
                run('nameserver 9.9.9.9\nnameserver 10.10.10.1\n').status
            ).toBe(0)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    test('first-boot-only checks are not repeated post-reboot', () => {
        // Host-key and machine-id regeneration are observable on the first boot
        // only; asserting them again after a reboot would always fail.
        const postReboot = checksForPhase(linuxSuite, 'post-reboot').map(
            c => c.id
        )
        expect(postReboot).not.toContain('ssh-host-keys-regenerated')
        expect(postReboot).not.toContain('machine-id-regenerated')
    })
})

describe('windows checks', () => {
    test('the gray-desktop regressions each have a dedicated check', () => {
        const ids = windowsSuite.checks.map(c => c.id)
        expect(ids).toContain('generalization-state')
        expect(ids).toContain('build-profile-removed')
        expect(ids).toContain('cloudbase-init-completed')
        expect(ids).toContain('winrm-not-exposed')
        expect(ids).toContain('shell-no-crashes')
    })

    test('the sysprep-wait hang is caught by requiring a completion marker', () => {
        // The stuck-at-sysprep clone loops "Waiting for sysprep completion"
        // forever and never reaches "Plugins execution done", so asserting the
        // completion marker catches it without grepping benign ERROR noise.
        const script = renderScript(
            windowsSuite.checks.find(c => c.id === 'cloudbase-init-completed')!,
            ctx
        )
        expect(script).toContain('Plugins execution done')
        // A genuine plugin failure is still a failure.
        expect(script).toContain("plugin '[^']+' failed with error")
    })

    test('static-network-applied asserts every half of the dual-stack config', () => {
        // Stock Cloudbase-Init applied only the IPv6 half; the clone kept IPv4
        // on DHCP. The address must be Manual, not merely present: a DHCP lease
        // for the same address would otherwise pass.
        const check = windowsSuite.checks.find(
            c => c.id === 'static-network-applied'
        )!
        expect(check.phase).toBe('post-reboot')
        const script = renderScript(check, {
            ...ctx,
            staticNetwork: verifyWindowsStaticNetwork(9500),
        })
        for (const want of [
            '198.18.37.30',
            'fd5e:cf0:7e57::251c',
            '198.18.0.1',
            'fd5e:cf0:7e57::1',
            '9.9.9.9',
        ])
            expect(script).toContain(want)
        expect(script).toContain("$_.PrefixOrigin -eq 'Manual'")
        // A run without a static network has nothing to assert.
        expect(renderScript(check, ctx)).toBe('exit 0')
    })

    test('shell health is judged after a logon, not before', () => {
        for (const id of ['shell-no-crashes', 'shell-session-present']) {
            expect(windowsSuite.checks.find(c => c.id === id)!.phase).toBe(
                'post-logon'
            )
        }
        // The build profile must be checked before a logon recreates it.
        expect(
            windowsSuite.checks.find(c => c.id === 'build-profile-removed')!
                .phase
        ).toBe('first-boot')
    })

    test('event-log queries seek by id rather than scanning by provider', () => {
        // A ProviderName filter made Get-WinEvent scan: >180s and a timeout on
        // a live Server 2025 clone, versus under 7s for the id form.
        const script = renderScript(
            windowsSuite.checks.find(c => c.id === 'shell-no-crashes')!,
            ctx
        )
        expect(script).toContain('Id = 1000,1001,1002')
        expect(script).toContain('-MaxEvents')
        expect(script).not.toContain('ProviderName')
    })

    test('disk size is read via WMI, not the wedge-prone Storage module', () => {
        // Get-Volume hung indefinitely on a live clone while every other
        // cmdlet answered in seconds.
        const script = renderScript(
            windowsSuite.checks.find(c => c.id === 'system-volume-extended')!,
            ctx
        )
        expect(script).toContain('Win32_LogicalDisk')
        expect(script).not.toContain('Get-Volume')
    })

    test('the cipassword check escapes quoting and never echoes the secret', () => {
        // ctx.ciPassword deliberately contains a single quote: inside a
        // PowerShell single-quoted literal it must double, or the script
        // truncates at the quote and the remainder executes as code.
        const script = renderScript(
            windowsSuite.checks.find(c => c.id === 'cipassword-validates')!,
            ctx
        )
        expect(script).toContain("'p''w\"d$x'")
        expect(script).toContain('ValidateCredentials')
        // The password may appear only as the quoted argument, never in output.
        expect(script).not.toMatch(/Write-Output[^\n]*p''w/)
    })

    test('the WU-restore regression check covers both the policy and the tasks', () => {
        // Finalize.ps1 restores the AU policy and the UpdateOrchestrator
        // reboot tasks after generalize; a regression ships templates that
        // never auto-update.
        const script = renderScript(
            windowsSuite.checks.find(c => c.id === 'wu-policy-restored')!,
            ctx
        )
        expect(script).toContain('NoAutoUpdate')
        expect(script).toContain('UpdateOrchestrator')
        for (const t of ['Reboot', 'Reboot_AC', 'Reboot_Battery']) {
            expect(script).toContain(`'${t}'`)
        }
    })

    test('the password-leak check greps the exact value when it is known', () => {
        const check = windowsSuite.checks.find(
            c => c.id === 'no-plaintext-build-password'
        )!
        expect(renderScript(check, ctx)).toContain("bu''ild-pw")
        // Without a recovered password it falls back to a structural assertion.
        const structural = renderScript(check, {
            ...ctx,
            buildPassword: undefined,
        })
        expect(structural).toContain('AdministratorPassword')
        expect(structural).not.toContain('ild-pw')
    })

    // 30s timeout: even a single pwsh cold-start can exceed bun's 5s default on
    // a loaded CI runner (observed ~7s), which failed this step at random. One
    // invocation for the whole suite keeps the wall time well under this cap.
    test.skipIf(!pwsh)(
        'every script parses as PowerShell',
        () => {
            // One pwsh invocation for the whole suite, not one per check: pwsh
            // cold-start is ~hundreds of ms, and N of them serially blew bun's 5s
            // per-test timeout on slower CI runners, failing the step at random.
            // Each script travels as base64 so no quoting choices are needed, and
            // the parser id is echoed back on any failure so the offender is named.
            const items = windowsSuite.checks
                .map(check => {
                    const b64 = Buffer.from(
                        renderScript(check, {
                            ...ctx,
                            staticNetwork: verifyWindowsStaticNetwork(9500),
                        }),
                        'utf8'
                    ).toString('base64')
                    return `@{id='${check.id}';b64='${b64}'}`
                })
                .join(',')
            const program = `$fail=0
foreach($it in @(${items})){
  $s=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($it.b64))
  $e=$null
  [void][System.Management.Automation.Language.Parser]::ParseInput($s,[ref]$null,[ref]$e)
  if($e.Count){$fail=1;Write-Output ("{0}: {1}" -f $it.id, (($e | ForEach-Object { $_.Message }) -join '; '))}
}
exit $fail`
            const scriptFile = join(
                tmpdir(),
                `cf-pwsh-parse-${process.pid}.ps1`
            )
            writeFileSync(scriptFile, program)
            try {
                const result = spawnSync(
                    'pwsh',
                    ['-NoProfile', '-File', scriptFile],
                    {
                        encoding: 'utf8',
                    }
                )
                expect(result.status, result.stdout).toBe(0)
            } finally {
                rmSync(scriptFile, { force: true })
            }
        },
        30000
    )
})

describe('boot firmware check', () => {
    const check = linuxSuite.checks.find(c => c.id === 'boot-firmware')!

    test('asks OVMF clones for UEFI with Secure Boot enforcing', () => {
        const script = renderScript(check, { ...ctx, firmware: 'ovmf' })
        expect(script).toContain('[ -d /sys/firmware/efi ]')
        expect(script).toContain(
            'SecureBoot-8be4df61-93ca-11d2-aa0d-00e098032b8c'
        )
        expect(script).toContain('[ "$sb" = 1 ]')
        expect(script).toContain('/boot/efi')
    })

    test('asks SeaBIOS clones for BIOS, and still for the ESP', () => {
        const script = renderScript(check, ctx)
        expect(script).toContain('[ ! -d /sys/firmware/efi ]')
        expect(script).not.toContain('SecureBoot')
        expect(script).toContain('/boot/efi')
    })

    test('both renderings are valid sh', () => {
        for (const firmware of ['seabios', 'ovmf'] as const) {
            const run = spawnSync('sh', ['-n'], {
                input: renderScript(check, { ...ctx, firmware }),
                encoding: 'utf8',
            })
            expect(run.status, `${firmware}: ${run.stderr}`).toBe(0)
        }
    })
})
