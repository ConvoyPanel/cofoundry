import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
    autologonScript,
    cloudInitSetCommand,
    verifyStaticNetwork,
    verifyWindowsStaticNetwork,
    parseDiskSize,
    sentinelHostname,
    sentinelPassword,
} from '@/verify/clone.ts'
import { summarize, formatFailures, formatWarnings } from '@/verify/report.ts'
import type { CheckResult } from '@/verify/guest.ts'

describe('parseDiskSize', () => {
    test('reads the Proxmox size suffix', () => {
        expect(
            parseDiskSize('scsi0: local:9501/vm-9501-disk-0.qcow2,size=32G')
        ).toBe(32 * 1024 ** 3)
        expect(parseDiskSize('size=512M')).toBe(512 * 1024 ** 2)
        expect(parseDiskSize('size=1T')).toBe(1024 ** 4)
        expect(parseDiskSize('size=2048')).toBe(2048)
    })

    test('returns null rather than guessing when there is no size', () => {
        expect(
            parseDiskSize('scsi0: local:9501/vm-9501-disk-0.qcow2')
        ).toBeNull()
        expect(parseDiskSize('')).toBeNull()
    })
})

describe('sentinel values', () => {
    test('the hostname survives the Windows 15-character NetBIOS limit', () => {
        for (let i = 0; i < 50; i++) {
            const name = sentinelHostname()
            expect(name.length).toBeLessThanOrEqual(15)
            // Must also be a legal DNS label for the Linux side.
            expect(name).toMatch(/^[a-z][a-z0-9-]*[a-z0-9]$/)
        }
    })

    test('the password satisfies Windows complexity every time', () => {
        // A password that fails complexity leaves the account unusable with no
        // visible error, so this must hold for every generated value.
        for (let i = 0; i < 50; i++) {
            const pw = sentinelPassword()
            expect(pw.length).toBeGreaterThanOrEqual(14)
            expect(pw).toMatch(/[A-Z]/)
            expect(pw).toMatch(/[a-z]/)
            expect(pw).toMatch(/[0-9]/)
            expect(pw).toMatch(/[!@#%^*\-_=+]/)
        }
    })

    test('survives Proxmox writing it unquoted into cloud-init user-data', () => {
        // Proxmox emits `password: <value>` with no quoting, so the password
        // has to be a legal YAML plain scalar on its own. When it is not, the
        // whole user-data document fails to parse and cloud-init silently
        // leaves the clone unconfigured -- caught live on a 2019 verify clone
        // whose password led with '@'.
        //
        // Reproduce the real document rather than asserting the narrower
        // "starts with a letter" rule, so this keeps testing the property that
        // actually matters if the generator changes shape.
        for (let i = 0; i < 200; i++) {
            const pw = sentinelPassword()
            const doc = [
                '#cloud-config',
                'hostname: cfv-abc123',
                'manage_etc_hosts: true',
                'fqdn: cfv-abc123',
                'user: Administrator',
                `password: ${pw}`,
                'chpasswd:',
                '  expire: False',
            ].join('\n')
            const parsed = Bun.YAML.parse(doc) as Record<string, unknown>
            // Parsing is necessary but not sufficient: the value must also
            // survive as the exact string, not as a tag, alias, or comment.
            expect(parsed.password, `broke on ${JSON.stringify(pw)}`).toBe(pw)
        }
    })

    test('values differ between runs', () => {
        expect(sentinelHostname()).not.toBe(sentinelHostname())
        expect(sentinelPassword()).not.toBe(sentinelPassword())
    })
})

describe('cloudInitSetCommand', () => {
    test('attaches every value with = so a leading-dash password stays a value', () => {
        // The sentinel password samples '-'; with `--cipassword <value>`,
        // Proxmox's Getopt CLI parses a leading-dash value as an option name
        // and rejects the command ("Unknown option: <password minus dash>").
        const cmd = cloudInitSetCommand(
            9500,
            'cfv-ab12',
            'cfverify',
            '-ci8q=#t5u7pb4qvkjl=',
            '/tmp/verify.pub'
        )
        expect(cmd).toContain("--cipassword='-ci8q=#t5u7pb4qvkjl='")
        expect(cmd).toContain("--name='cfv-ab12'")
        expect(cmd).toContain("--ciuser='cfverify'")
        expect(cmd).toContain("--sshkeys='/tmp/verify.pub'")
        expect(cmd).not.toMatch(/--(name|ciuser|cipassword|sshkeys) /)
    })

    test('omits --sshkeys when no key path is given (Windows clones)', () => {
        // Windows templates ship no OpenSSH; seeded keys only make
        // SetUserSSHPublicKeysPlugin fail (WinError 2) and trip the
        // cloudbase-init-completed check.
        const cmd = cloudInitSetCommand(9500, 'cfv-ab12', 'Administrator', 'pw')
        expect(cmd).not.toContain('--sshkeys')
        expect(cmd).toContain('--ipconfig0 ip=dhcp')
        expect(cmd).not.toContain('--nameserver')
    })

    test('gives a Linux clone a static address and nameserver beside DHCP', () => {
        // cloud-init attaches nameservers only to statically addressed
        // interfaces, so DHCP alone never tests the panel's DNS.
        const cmd = cloudInitSetCommand(
            9500,
            'cfv-ab12',
            'cfverify',
            'pw',
            '/tmp/verify.pub',
            { ip6: 'fd5e:cf0:7e57::2', nameserver: '9.9.9.9' }
        )
        expect(cmd).toContain("--ipconfig0='ip=dhcp,ip6=fd5e:cf0:7e57::2/64'")
        expect(cmd).toContain("--nameserver='9.9.9.9'")
    })

    test('gives a Windows clone the dual-stack ipconfig Convoy writes', () => {
        // Static IPv4 and IPv6 under one NIC is the shape stock Cloudbase-Init
        // reduced to IPv6 only, leaving IPv4 on DHCP (169.254.x.x).
        const cmd = cloudInitSetCommand(
            9500,
            'cfv-ab12',
            'Administrator',
            'pw',
            undefined,
            verifyWindowsStaticNetwork(9500)
        )
        expect(cmd).toContain(
            "--ipconfig0='ip=198.18.37.30/15,gw=198.18.0.1," +
                "ip6=fd5e:cf0:7e57::251c/64,gw6=fd5e:cf0:7e57::1'"
        )
        expect(cmd).toContain("--nameserver='9.9.9.9'")
    })
})

describe('autologonScript', () => {
    test('arms a single logon so the session is not left open', () => {
        const script = autologonScript('Administrator', 'pw')
        expect(script).toContain('AutoAdminLogon')
        expect(script).toContain('AutoLogonCount')
        expect(script).toContain('-Value 1 -Type DWord')
    })

    test('escapes quotes in the password', () => {
        expect(autologonScript('Administrator', "a'b")).toContain("'a''b'")
    })
})

describe('report', () => {
    const result = (
        id: string,
        status: CheckResult['status'],
        output = ''
    ): CheckResult => ({
        id,
        description: id,
        status,
        detail: status === 'pass' ? '' : 'exit 1',
        output,
        durationMs: 1,
    })

    test('counts each status independently', () => {
        expect(
            summarize([
                result('a', 'pass'),
                result('b', 'warn'),
                result('c', 'fail'),
                result('d', 'fail'),
            ])
        ).toEqual({ passed: 1, warned: 1, failed: 2 })
    })

    test('failures carry the guest output that explains them', () => {
        const text = formatFailures([
            result('a', 'pass', 'ignored'),
            result(
                'shell-no-crashes',
                'fail',
                'ShellHost.exe faulted\n0xc0000409'
            ),
        ])
        expect(text).toContain('shell-no-crashes')
        expect(text).toContain('0xc0000409')
        expect(text).not.toContain('ignored')
    })

    test('output is truncated so one noisy check cannot bury the rest', () => {
        const noisy = Array.from({ length: 40 }, (_, i) => `line ${i}`).join(
            '\n'
        )
        const lines = formatFailures([result('x', 'fail', noisy)]).split('\n')
        expect(lines.length).toBeLessThanOrEqual(9)
    })

    test('warnings carry the guest output too', () => {
        // A warn-severity check still reports something the reader has to act
        // on. `rearm-headroom` prints either a count or "could not read..." --
        // printing the description alone makes a template with no rearms left
        // indistinguishable from a broken probe. The 2026-08-03
        // windows-server-2025 verify hit exactly that ambiguity.
        const text = formatWarnings([
            result('a', 'pass', 'ignored'),
            result(
                'rearm-headroom',
                'warn',
                'remaining Windows rearm count: 0'
            ),
        ])
        expect(text).toContain('rearm-headroom')
        expect(text).toContain('remaining Windows rearm count: 0')
        expect(text).not.toContain('ignored')
    })

    test('warning output is truncated like failure output', () => {
        const noisy = Array.from({ length: 40 }, (_, i) => `line ${i}`).join(
            '\n'
        )
        const lines = formatWarnings([result('x', 'warn', noisy)]).split('\n')
        expect(lines.length).toBeLessThanOrEqual(9)
    })
})

describe('rebootGuest boot-id baseline', () => {
    // A static guard, not a behavioural one: rebootGuest calls guestExec through
    // module scope, so exercising the retry would mean restructuring for
    // injection. What must not silently regress is that the baseline read is
    // retried at all.
    //
    // 2026-08-04: a windows-server-2019 verify reached its final phase with 12
    // checks passed and 1 warned, then threw "could not read a boot id before
    // rebooting the guest" because a single guest-exec timed out while the guest
    // was busy arming autologon. One transient agent timeout discarded the
    // validation of a 1h16m build.
    const guest = readFileSync(
        fileURLToPath(new URL('../src/verify/guest.ts', import.meta.url)),
        'utf8'
    )

    test('retries the baseline read for the same budget as a check', () => {
        const fn = guest.slice(guest.indexOf('export const rebootGuest'))
        expect(fn).toMatch(
            /retryWithinBudget\(\s*\(\) => readBootId\([^)]*\),[^,]*,\s*TRANSPORT_BUDGET_MS/
        )
    })
})

describe('verifyStaticNetwork', () => {
    test('gives every clone its own address', () => {
        // Two verify VMs holding one address fail IPv6 duplicate-address
        // detection and boot degraded waiting for the network.
        expect(verifyStaticNetwork(9500).ip6).not.toBe(
            verifyStaticNetwork(9501).ip6
        )
        expect(verifyStaticNetwork(9500).ip6).toBe('fd5e:cf0:7e57::251c')
    })
})

describe('verifyWindowsStaticNetwork', () => {
    const toInt = (ip: string): number =>
        ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0)
    const network = toInt('198.18.0.0')

    test('gives every clone its own IPv4 address', () => {
        // A second holder trips Windows' IPv4 conflict detection, which falls
        // back to 169.254.x.x: the very failure the check looks for.
        const a = verifyWindowsStaticNetwork(9500).ip4!.address
        expect(a).toBe('198.18.37.30')
        expect(verifyWindowsStaticNetwork(9501).ip4!.address).not.toBe(a)
    })

    test('stays a usable host in 198.18.0.0/15 for any VMID', () => {
        for (const vmid of [100, 9500, 9999, 131_068, 131_069, 999_999_999]) {
            const { ip4 } = verifyWindowsStaticNetwork(vmid)
            const offset = toInt(ip4!.address) - network
            // Not the network address, the gateway, or the broadcast address.
            expect(offset, `vmid ${vmid}`).toBeGreaterThanOrEqual(2)
            expect(offset, `vmid ${vmid}`).toBeLessThanOrEqual(2 ** 17 - 2)
            expect(ip4!.gateway).toBe('198.18.0.1')
            expect(ip4!.prefixLength).toBe(15)
        }
    })
})
