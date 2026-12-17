import { BlockList, isIP } from "node:net";

// Addresses a tenant's MCP server URL may not reach. An IPv6 address that carries an IPv4 one (mapped,
// compatible, 6to4) is judged by the IPv4 it carries, in whichever form it was written: dotted or hex.
const V4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) V4.addSubnet(network, prefix, "ipv4");

const V6 = new BlockList();
for (const [network, prefix] of [
  ["::", 96], // unspecified, loopback and the deprecated IPv4-compatible form
  ["64:ff9b::", 96], ["64:ff9b:1::", 48], // NAT64 reaches any IPv4 address, private ones included
  ["100::", 64], // discard
  ["2001::", 32], // Teredo
  ["2001:db8::", 32], // documentation
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local, deprecated
  ["ff00::", 8], // multicast
] as const) V6.addSubnet(network, prefix, "ipv6");

/** Loopback, private, link-local, unique-local, CGNAT, reserved and cloud metadata addresses. Anything unparsable too. */
export function isPrivate(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const family = isIP(bare);
  if (family === 4) return V4.check(bare, "ipv4");
  if (family !== 6) return true;
  const words = ipv6Words(bare);
  if (!words) return true;
  const carried = carriedIPv4(words);
  if (carried && V4.check(carried, "ipv4")) return true;
  // IPv4-translated (::ffff:0:0:0/96, SIIT): not routed as IPv4 by Linux, and no tenant needs it. Checked on the
  // words: a BlockList subnet for this prefix matched none of its addresses (tested on Node 22).
  if (words.slice(0, 4).every((word) => word === 0) && words[4] === 0xffff && words[5] === 0) return true;
  // A mapped address is the IPv4 one it carries, and that one passed.
  if (carried && isMapped(words)) return false;
  return V6.check(words.map((word) => word.toString(16)).join(":"), "ipv6");
}

const isMapped = (words: number[]) => words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff;

/** The IPv4 address an IPv6 one carries: mapped (::ffff:0:0/96), compatible (::/96) or 6to4 (2002::/16). */
function carriedIPv4(words: number[]): string | null {
  const quad = (high: number, low: number) => [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
  if (words.slice(0, 5).every((word) => word === 0) && (words[5] === 0xffff || words[5] === 0)) return quad(words[6]!, words[7]!);
  if (words[0] === 0x2002) return quad(words[1]!, words[2]!);
  return null;
}

/** Eight 16-bit words, from any textual form: compressed, with a dotted IPv4 tail, or in full. */
function ipv6Words(address: string): number[] | null {
  let text = address.toLowerCase();
  const last = text.slice(text.lastIndexOf(":") + 1);
  if (last.includes(".")) {
    if (isIP(last) !== 4) return null;
    const [a, b, c, d] = last.split(".").map(Number) as [number, number, number, number];
    text = `${text.slice(0, text.lastIndexOf(":") + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const split = (part: string) => (part ? part.split(":") : []);
  const head = split(halves[0]!);
  const tail = halves.length === 2 ? split(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const words = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail]
    .map((word) => (/^[0-9a-f]{1,4}$/.test(word) ? parseInt(word, 16) : Number.NaN));
  return words.length === 8 && words.every((word) => Number.isInteger(word)) ? words : null;
}
