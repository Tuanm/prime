// IP address classification shared by the vault broker and other local-network checks.
// Everything that is not globally routable unicast fails closed as non-public.

export function parseIPv4(address: string): number[] | null {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) return null;
  const parts = address.split(".").map(Number);
  return parts.every((p) => Number.isInteger(p) && p >= 0 && p <= 255) ? parts : null;
}

export function parseIPv6(address: string): number[] | null {
  let text = address.trim().toLowerCase();
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  // An IPv4 tail is two 16-bit groups.
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tail) {
    const v4 = parseIPv4(tail[1]!);
    if (!v4) return null;
    text = text.slice(0, tail.index) + ((v4[0]! << 8) | v4[1]!).toString(16) + ":" + ((v4[2]! << 8) | v4[3]!).toString(16);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === "") return [];
    const groups = part.split(":");
    if (groups.length === 0 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
    return groups.map((g) => parseInt(g, 16));
  };
  const head = parse(halves[0]!);
  const back = halves.length === 2 ? parse(halves[1]!) : [];
  if (!head || !back) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  if (head.length + back.length >= 8) return null;
  return [...head, ...Array<number>(8 - head.length - back.length).fill(0), ...back];
}

function ipv4NonPublic(parts: number[]): boolean {
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [a, b, c] = parts as [number, number, number, number];
  return (
    a === 0 || // "this network"
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    a === 127 || // loopback (not public; callers that may reach it check separately)
    (a === 169 && b === 254) || // link-local / cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF protocol / TEST-NET-1
    (a === 192 && b === 168) ||
    (a === 192 && b === 88 && c === 99) || // 6to4 relay
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast, reserved, broadcast
  );
}

/** Whether an address is not a public unicast destination (IPv4-mapped IPv6, CGNAT, metadata ranges included). Fail closed. */
export function isNonPublicAddress(address: string): boolean {
  const text = address.trim().toLowerCase();
  if (!text.includes(":")) {
    const v4 = parseIPv4(text);
    return v4 === null || ipv4NonPublic(v4);
  }
  const groups = parseIPv6(text);
  if (!groups) return true;
  // IPv4-mapped (::ffff:a.b.c.d or ::ffff:XXXX:YYYY) and IPv4-compatible: classify the embedded IPv4.
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return ipv4NonPublic([groups[6]! >> 8, groups[6]! & 255, groups[7]! >> 8, groups[7]! & 255]);
  }
  if (groups.slice(0, 6).every((g) => g === 0)) return true; // ::, ::1, IPv4-compatible
  // Only global unicast (2000::/3) is reachable; reject documentation, 6to4 and Teredo.
  if ((groups[0]! & 0xe000) !== 0x2000) return true;
  if (groups[0] === 0x2001 && (groups[1] === 0x0db8 || groups[1] === 0x0000)) return true;
  if (groups[0] === 0x2002) return true;
  return false;
}

/** Whether an address is loopback (127.0.0.0/8, ::1, or an IPv4-mapped loopback). */
export function isLoopbackAddress(address: string): boolean {
  const text = address.trim().toLowerCase();
  if (!text.includes(":")) {
    const v4 = parseIPv4(text);
    return v4 !== null && v4[0] === 127;
  }
  const groups = parseIPv6(text);
  if (!groups) return false;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return groups[6]! >> 8 === 127;
  }
  return groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
}
