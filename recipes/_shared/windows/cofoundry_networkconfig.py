"""NetworkConfigPlugin that keeps both halves of a dual-stack NIC.

Finalize.ps1 installs this module into Cloudbase-Init's site-packages and lists
cofoundry_networkconfig.NetworkConfigPlugin in place of the stock plugin. See
docs/windows.md, "The clone's first boot".

Proxmox writes a Windows clone's network as Debian interfaces stanzas
(openstack/content/0000 on the config drive). A NIC with an IPv4 and an IPv6
address gets two stanzas under one name:

    iface eth0 inet static
            address 192.168.250.21
            ...
    iface eth0 inet6 static
            address fd00:cf:250::21
            ...

Cloudbase-Init 1.1.8's debiface parser returns each stanza as its own
NetworkDetails, and the IPv6 one carries its address in the IPv4 fields.
NetworkConfigPlugin keys the list by MAC address, both entries resolve to the
same adapter, and the IPv6 entry replaces the IPv4 one. Only IPv6 is applied,
IPv4 stays on DHCP, and a clone on a network with no DHCP server comes up on a
169.254.x.x address.

This subclass folds the two entries for one interface into one, with the IPv6
values in the IPv6 fields, and hands the list to the stock code. A lone IPv4 or
IPv6 entry passes through unchanged: the stock code applies either correctly.
"""

import ipaddress

from cloudbaseinit.plugins.common import networkconfig


def _is_v6(nic):
    try:
        return ipaddress.ip_address(nic.address).version == 6
    except ValueError:
        return False


def merge_dual_stack(network_details):
    """Fold each interface's IPv4 and IPv6 entries into one entry."""
    merged = {}
    for nic in network_details:
        key = nic.name or nic.mac
        other = merged.get(key)
        if other is not None and _is_v6(nic) != _is_v6(other):
            v4, v6 = (other, nic) if _is_v6(nic) else (nic, other)
            nic = v4._replace(
                mac=v4.mac or v6.mac,
                address6=v6.address,
                netmask6=v6.netmask,
                gateway6=v6.gateway,
                dnsnameservers=v4.dnsnameservers or v6.dnsnameservers,
            )
        merged[key] = nic
    return list(merged.values())


class NetworkConfigPlugin(networkconfig.NetworkConfigPlugin):
    def execute(self, service, shared_data):
        # network_data.json, when a datasource provides it, needs no help.
        if not service.get_network_details_v2():
            network_details = service.get_network_details()
            if network_details:
                return self._process_network_details(
                    merge_dual_stack(network_details)
                )
        return super().execute(service, shared_data)
