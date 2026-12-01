import { describe, expect, test } from "bun:test";
import { allowedHeaders, assertPushUrl, checkPushUrl, R2_HOST_RE, sha256HexToBase64, UrlRefused, type UrlPolicy } from "../src/push/urls.ts";

const id = "ab".repeat(32);
const cName = `c-${id}`;
const dName = `d-${id}`;
const acct = "0123456789abcdef0123456789abcdef";
const policy: UrlPolicy = { gatewayOrigin: "https://gw.example.dev", fleet: "acme" };
const r2 = (host: string, path = `/prime-push/c/acme/${id}`, q = "?X-Amz-Signature=1") => `https://${host}${path}${q}`;

describe("URL allowlist", () => {
  test("an R2 URL for exactly the requested object", () => {
    const v = checkPushUrl(r2(`${acct}.r2.cloudflarestorage.com`), cName, policy);
    expect(v.ok && v.kind).toBe("r2");
    expect(checkPushUrl(r2(`${acct}.r2.cloudflarestorage.com`, `/prime-push/d/acme/${id}`), dName, policy).ok).toBe(true);
  });

  test("the eu and fedramp jurisdiction endpoints", () => {
    expect(checkPushUrl(r2(`${acct}.eu.r2.cloudflarestorage.com`), cName, policy).ok).toBe(true);
    expect(checkPushUrl(r2(`${acct}.fedramp.r2.cloudflarestorage.com`), cName, policy).ok).toBe(true);
    expect(R2_HOST_RE.test(`${acct}.us.r2.cloudflarestorage.com`)).toBe(false);
  });

  test("no host pinning: another account's R2 host is accepted", () => {
    expect(checkPushUrl(r2("ffffffffffffffffffffffffffffffff.r2.cloudflarestorage.com"), cName, policy).ok).toBe(true);
  });

  test("a custom bucket name", () => {
    expect(checkPushUrl(r2(`${acct}.r2.cloudflarestorage.com`, `/other/c/acme/${id}`), cName, { ...policy, bucket: "other" }).ok).toBe(true);
    expect(checkPushUrl(r2(`${acct}.r2.cloudflarestorage.com`, `/other/c/acme/${id}`), cName, policy).ok).toBe(false);
  });

  test("the gateway's own push-obj path, and nothing else on its origin", () => {
    const own = `https://gw.example.dev/fleets/acme/push-obj/${cName}`;
    const v = checkPushUrl(own, cName, policy);
    expect(v.ok && v.kind).toBe("gateway");
    for (const bad of [
      `https://gw.example.dev/fleets/acme/push-obj/${dName}`,
      `https://gw.example.dev/fleets/other/push-obj/${cName}`,
      `https://gw.example.dev/fleets/acme/push-urls`,
      `https://gw.example.dev/fleets/acme/push-obj/${cName}?x=1`,
      `https://gw.example.dev/fleets/acme/push-obj/${cName}/extra`,
      `https://gw.example.dev/api/fleets/acme/push-obj/${cName}`,
      `https://gw.example.dev:8443/fleets/acme/push-obj/${cName}`,
      `http://gw.example.dev/fleets/acme/push-obj/${cName}`,
    ]) {
      expect(checkPushUrl(bad, cName, policy).ok).toBe(false);
    }
  });

  const refused: Array<[string, string, string]> = [
    ["http", `http://${acct}.r2.cloudflarestorage.com/prime-push/c/acme/${id}`, "https"],
    ["IPv4 literal", `https://127.0.0.1/prime-push/c/acme/${id}`, "IP"],
    ["IPv4 literal in another spelling", `https://2130706433/prime-push/c/acme/${id}`, "IP"],
    ["IPv4 hex", `https://0x7f000001/prime-push/c/acme/${id}`, "IP"],
    ["IPv6 literal", `https://[::1]/prime-push/c/acme/${id}`, "IP"],
    ["private address", `https://192.168.1.10/prime-push/c/acme/${id}`, "IP"],
    ["another host", `https://evil.example.com/prime-push/c/acme/${id}`, "R2"],
    ["a suffix trick", `https://${acct}.r2.cloudflarestorage.com.evil.example/prime-push/c/acme/${id}`, "R2"],
    ["a prefix trick", `https://evil-${acct}.r2.cloudflarestorage.com/prime-push/c/acme/${id}`, "R2"],
    ["a short account id", `https://abc.r2.cloudflarestorage.com/prime-push/c/acme/${id}`, "R2"],
    ["a trailing dot", `https://${acct}.r2.cloudflarestorage.com./prime-push/c/acme/${id}`, "R2"],
    ["userinfo", `https://user:pw@${acct}.r2.cloudflarestorage.com/prime-push/c/acme/${id}`, "userinfo"],
    ["userinfo naming the host", `https://${acct}.r2.cloudflarestorage.com@evil.example/prime-push/c/acme/${id}`, "userinfo"],
    ["a port", `https://${acct}.r2.cloudflarestorage.com:8443/prime-push/c/acme/${id}`, "port"],
    ["another object", `https://${acct}.r2.cloudflarestorage.com/prime-push/c/acme/${"cd".repeat(32)}`, "path"],
    ["another fleet", `https://${acct}.r2.cloudflarestorage.com/prime-push/c/other/${id}`, "path"],
    ["another kind", `https://${acct}.r2.cloudflarestorage.com/prime-push/d/acme/${id}`, "path"],
    ["a traversal", `https://${acct}.r2.cloudflarestorage.com/prime-push/c/acme/../other/${id}`, "path"],
    ["an encoded traversal", `https://${acct}.r2.cloudflarestorage.com/prime-push/c/acme/%2e%2e/x/${id}`, "path"],
    ["a fragment", `https://${acct}.r2.cloudflarestorage.com/prime-push/c/acme/${id}#x`, "fragment"],
    ["no URL scheme", "//evil.example/x", "not a URL"],
    ["file:", `file:///etc/passwd`, "https"],
    ["empty", "", "no URL"],
  ];
  for (const [what, url, why] of refused) {
    test(`refuses ${what}`, () => {
      const v = checkPushUrl(url, cName, policy);
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.reason).toContain(why);
      expect(() => assertPushUrl(url, cName, policy)).toThrow(UrlRefused);
    });
  }

  test("a bad name or non-string", () => {
    expect(checkPushUrl(r2(`${acct}.r2.cloudflarestorage.com`), "c-xyz", policy).ok).toBe(false);
    expect(checkPushUrl(42, cName, policy).ok).toBe(false);
    expect(checkPushUrl(r2(`${acct}.r2.cloudflarestorage.com`), cName, { ...policy, fleet: "Bad Fleet" }).ok).toBe(false);
  });

  test("test hosts stand in for R2 only when a test says so", () => {
    const local = `http://127.0.0.1:9999/prime-push/c/acme/${id}`;
    expect(checkPushUrl(local, cName, policy).ok).toBe(false);
    expect(checkPushUrl(local, cName, { ...policy, testHosts: ["127.0.0.1:9999"] }).ok).toBe(true);
    expect(checkPushUrl(`http://127.0.0.1:9999/elsewhere`, cName, { ...policy, testHosts: ["127.0.0.1:9999"] }).ok).toBe(false);
  });
});

describe("header allowlist", () => {
  test("only the allowed names, lowercased, with plain values", () => {
    const offered = {
      "Content-Length": "123",
      "X-Amz-Checksum-Sha256": "abc=",
      "content-md5": "xyz==",
      authorization: "Bearer stolen",
      "x-evil": "1",
      cookie: "a=b",
      host: "evil.example",
      "x-prime-sha256": "ff",
    };
    expect(allowedHeaders("r2", offered)).toEqual({ "content-length": "123", "x-amz-checksum-sha256": "abc=", "content-md5": "xyz==" });
    expect(allowedHeaders("gateway", offered)).toEqual({ "content-length": "123", "x-prime-sha256": "ff" });
  });
  test("a value with a control character, or a non-string, is dropped; junk offers give nothing", () => {
    expect(allowedHeaders("r2", { "content-length": "1\r\nx-evil: 1", "x-amz-checksum-sha256": 5 })).toEqual({});
    expect(allowedHeaders("r2", null)).toEqual({});
    expect(allowedHeaders("r2", ["content-length"])).toEqual({});
    expect(allowedHeaders("r2", "content-length")).toEqual({});
  });
  test("checksum encoding", () => {
    expect(sha256HexToBase64("00".repeat(32))).toBe(Buffer.alloc(32).toString("base64"));
  });
});
