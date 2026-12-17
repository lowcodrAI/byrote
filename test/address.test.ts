import { describe, expect, it } from "vitest";
import { isPrivate } from "../src/mcp/address.js";

describe("the private-address guard", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "0.1.2.3",
    "192.0.0.8", "198.18.0.1", "198.19.255.255", "224.0.0.1", "239.1.1.1", "240.0.0.1", "255.255.255.255",
    "::", "::1", "[::1]", "fc00::1", "fd12::1", "fe80::1", "fe80::1%eth0", "febf::1", "fec0::1", "ff02::1",
    // IPv4 inside IPv6, in every form Node or a person may write it
    "::ffff:127.0.0.1", "::ffff:7f00:1", "[::ffff:7f00:1]", "0:0:0:0:0:ffff:7f00:1", "::ffff:a9fe:a9fe", "::ffff:169.254.169.254", "::ffff:10.0.0.1",
    "::127.0.0.1", "::7f00:1", "::ffff:0:808:808", "::ffff:0:8.8.8.8", "::ffff:0:7f00:1", "2002:7f00:1::1", "2002:a9fe:a9fe::",
    "64:ff9b::7f00:1", "64:ff9b::808:808", "64:ff9b:1::1", "2001:db8::1", "2001:0:4136:e378::1",
    "not-an-address", "1::2::3", "::ffff:999.1.1.1",
  ])("refuses %s", (address) => expect(isPrivate(address)).toBe(true));

  it.each(["1.1.1.1", "8.8.8.8", "93.184.216.34", "::ffff:8.8.8.8", "::ffff:808:808", "2606:4700:4700::1111", "2a00:1450:4007::64", "2002:808:808::1"])(
    "allows %s",
    (address) => expect(isPrivate(address)).toBe(false),
  );
});
