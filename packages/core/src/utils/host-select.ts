import {
  networkInterfaces,
  type NetworkInterfaceInfo
} from "node:os";

export type NetworkInterfaceTable = Record<
  string,
  NetworkInterfaceInfo[] | undefined
>;

/**
 * Resolve a concrete display/binding host address. When bound to a wildcard
 * address (`0.0.0.0` or `::`), prefers a physical private IPv4 LAN interface
 * over virtual/tunnel adapters, falling back to `127.0.0.1`.
 */
export function selectLanHost(
  configuredHost: string,
  interfaces: NetworkInterfaceTable = networkInterfaces()
): { host: string; reachableOnPhone: boolean } {
  if (configuredHost !== "0.0.0.0" && configuredHost !== "::") {
    return {
      host: configuredHost,
      reachableOnPhone: !isLoopback(configuredHost)
    };
  }

  const candidates = Object.entries(interfaces)
    .flatMap(([name, addresses]) =>
      (addresses ?? []).map((address) => ({ name, address }))
    )
    .filter(
      ({ address }) =>
        address.family === "IPv4" &&
        !address.internal &&
        !address.address.startsWith("169.254.")
    )
    .sort((left, right) => scoreInterface(right) - scoreInterface(left));
  const selected = candidates[0]?.address.address;
  return selected
    ? { host: selected, reachableOnPhone: true }
    : { host: "127.0.0.1", reachableOnPhone: false };
}

function scoreInterface(candidate: {
  name: string;
  address: NetworkInterfaceInfo;
}): number {
  const name = candidate.name.toLowerCase();
  let score = isPrivateIpv4(candidate.address.address) ? 100 : 20;
  if (/wi-?fi|wireless|wlan|ethernet|lan/.test(name)) score += 40;
  if (
    /vethernet|virtual|vmware|virtualbox|hyper-v|wsl|docker|tailscale|vpn/.test(
      name
    )
  ) {
    score -= 80;
  }
  return score;
}

function isPrivateIpv4(address: string): boolean {
  if (/^10\./.test(address) || /^192\.168\./.test(address)) return true;
  const match = address.match(/^172\.(\d+)\./);
  const second = Number(match?.[1]);
  return Boolean(match) && second >= 16 && second <= 31;
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\./.test(host);
}
