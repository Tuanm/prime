import { describe, expect, test } from "bun:test";
import { isLoopbackAddress, isNonPublicAddress } from "../src/private-address.ts";
import { HOSTED_READ_ONLY_TOOLS } from "../src/caller-auth.ts";

describe("address classification for local-network guards", () => {
  test("rejects private, metadata, CGNAT and mapped forms; allows public unicast", () => {
    for (const addr of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "::",
      "fc00::1",
      "fd12::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
      "2001:db8::1",
      "2002:a00:1::1",
      "203.0.113.9",
      "not-an-address",
    ]) {
      expect(isNonPublicAddress(addr), addr).toBe(true);
    }
    for (const addr of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8"]) {
      expect(isNonPublicAddress(addr), addr).toBe(false);
    }
  });

  test("loopback is recognized separately so preview may still reach a local dev server", () => {
    for (const addr of ["127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1"]) expect(isLoopbackAddress(addr), addr).toBe(true);
    for (const addr of ["10.0.0.1", "169.254.169.254", "8.8.8.8", "::ffff:169.254.169.254"]) expect(isLoopbackAddress(addr), addr).toBe(false);
  });

  test("hosted read-only clients cannot start preview tunnels", () => {
    expect(HOSTED_READ_ONLY_TOOLS.has("preview")).toBe(false);
    expect(HOSTED_READ_ONLY_TOOLS.has("read")).toBe(true);
  });
});
