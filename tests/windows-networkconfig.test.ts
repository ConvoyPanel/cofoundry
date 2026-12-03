import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// recipes/_shared/windows/cofoundry_networkconfig.py runs inside Cloudbase-Init
// on every Windows clone. Its merge is plain Python, so it is exercised here
// against a stub of the one Cloudbase-Init module it imports. The inputs are
// what Cloudbase-Init 1.1.8's debiface parser returns for the stanzas Proxmox
// writes (qemu-server's cloudbase_network_eni): one entry per stanza, the IPv6
// one with its values in the IPv4 fields.

const pythonBin = ['python3', 'python'].find(
    bin => spawnSync(bin, ['--version']).status === 0
)
const pyTest = pythonBin ? test : test.skip

const pluginDir = resolve(import.meta.dir, '../recipes/_shared/windows')
const stubDir = mkdtempSync(join(tmpdir(), 'cf-cbi-stub-'))
const common = join(stubDir, 'cloudbaseinit', 'plugins', 'common')
mkdirSync(common, { recursive: true })
for (const pkg of [
    'cloudbaseinit',
    'cloudbaseinit/plugins',
    'cloudbaseinit/plugins/common',
])
    writeFileSync(join(stubDir, pkg, '__init__.py'), '')
// The stock plugin, reduced to the two entry points the subclass calls.
writeFileSync(
    join(common, 'networkconfig.py'),
    `class NetworkConfigPlugin(object):
    def _process_network_details(self, network_details):
        return ("processed", network_details)

    def execute(self, service, shared_data):
        return ("stock", None)
`
)
afterAll(() => rmSync(stubDir, { recursive: true, force: true }))

// -I keeps the host's PYTHONPATH and user site out, so the paths are put on
// sys.path by the program itself. -B keeps a __pycache__ out of the recipe
// tree, which is synced to the build node verbatim.
const PRELUDE = `
import collections, json, sys
sys.path[:0] = [${JSON.stringify(pluginDir)}, ${JSON.stringify(stubDir)}]
import cofoundry_networkconfig as m

NetworkDetails = collections.namedtuple("NetworkDetails", [
    "name", "mac", "address", "address6", "netmask", "netmask6",
    "broadcast", "gateway", "gateway6", "dnsnameservers"])

def nic(name, address, netmask, gateway, dns=None):
    return NetworkDetails(name, None, address, None, netmask, None, None,
                          gateway, None, dns)

def as_dicts(details):
    return [n._asdict() for n in details] if details else details

V4 = nic("eth0", "192.168.250.21", "255.255.255.0", "192.168.250.1", ["9.9.9.9"])
V6 = nic("eth0", "fd00:cf:250::21", "64", "fd00:cf:250::1", ["9.9.9.9"])
`

const run = (body: string): unknown => {
    const r = spawnSync(pythonBin!, ['-I', '-B', '-c', `${PRELUDE}\n${body}`], {
        encoding: 'utf8',
    })
    if (r.status !== 0) throw new Error(r.stderr || r.stdout)
    return JSON.parse(r.stdout)
}

type Nic = Record<string, unknown>

const merge = (entries: string): Nic[] =>
    run(
        `print(json.dumps(as_dicts(m.merge_dual_stack([${entries}]))))`
    ) as Nic[]

describe('cofoundry_networkconfig.merge_dual_stack', () => {
    pyTest(
        'folds an IPv4 and an IPv6 stanza for one NIC into one entry',
        () => {
            // The stock plugin keys entries by MAC, so the second one replaced the
            // first: only IPv6 was applied and IPv4 stayed on DHCP (169.254.x.x).
            const merged = [
                {
                    name: 'eth0',
                    mac: null,
                    address: '192.168.250.21',
                    address6: 'fd00:cf:250::21',
                    netmask: '255.255.255.0',
                    netmask6: '64',
                    broadcast: null,
                    gateway: '192.168.250.1',
                    gateway6: 'fd00:cf:250::1',
                    dnsnameservers: ['9.9.9.9'],
                },
            ]
            expect(merge('V4, V6')).toEqual(merged)
            expect(merge('V6, V4')).toEqual(merged)
        }
    )

    pyTest('passes a single-family NIC through unchanged', () => {
        // The stock code applies a lone IPv6 entry correctly from the IPv4
        // fields. Moving it to address6 would make the stock code synthesize
        // an IPv4 address from the last 32 bits of the IPv6 one.
        expect(merge('V4')[0]).toMatchObject({
            address: '192.168.250.21',
            address6: null,
        })
        expect(merge('V6')[0]).toMatchObject({
            address: 'fd00:cf:250::21',
            address6: null,
        })
    })

    pyTest('keeps NICs apart and in order', () => {
        const out = merge(
            'V4, V6, nic("eth1", "10.1.0.5", "255.255.0.0", None)'
        )
        expect(out.map(n => [n.name, n.address, n.address6])).toEqual([
            ['eth0', '192.168.250.21', 'fd00:cf:250::21'],
            ['eth1', '10.1.0.5', null],
        ])
    })
})

describe('cofoundry_networkconfig.NetworkConfigPlugin', () => {
    const execute = (v2: string, legacy: string): [string, Nic[] | null] =>
        run(`
class Service(object):
    def get_network_details_v2(self):
        return ${v2}
    def get_network_details(self):
        return ${legacy}
kind, details = m.NetworkConfigPlugin().execute(Service(), {})
print(json.dumps([kind, as_dicts(details)]))
`) as [string, Nic[] | null]

    pyTest('hands the merged list to the stock processing', () => {
        const [kind, details] = execute('None', '[V4, V6]')
        expect(kind).toBe('processed')
        expect(details).toHaveLength(1)
        expect(details![0]!.address6).toBe('fd00:cf:250::21')
    })

    pyTest(
        'defers to the stock plugin for network_data.json or no config',
        () => {
            expect(execute('"v2"', '[V4, V6]')).toEqual(['stock', null])
            expect(execute('None', 'None')).toEqual(['stock', null])
        }
    )
})
