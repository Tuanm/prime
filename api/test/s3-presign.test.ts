// The SigV4 signer against the vectors AWS publishes (its signing-key example, its test suite, and the S3 documentation's examples),
// then the URLs it makes for the store.
import { describe, expect, test } from "bun:test";
import { amzDateOf, canonicalQuery, presignUrl, sha256Hex, signRequest, signingKey, uriEncode, EMPTY_PAYLOAD_SHA256 } from "../src/s3-presign";

const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

// The S3 documentation's example account (not a real one).
const S3_KEY = "AKIAIOSFODNN7EXAMPLE";
const S3_SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const S3_NOW = new Date("2013-05-24T00:00:00Z");
const s3 = (over: Record<string, unknown>) => ({
  accessKeyId: S3_KEY,
  secretAccessKey: S3_SECRET,
  region: "us-east-1",
  service: "s3",
  now: S3_NOW,
  host: "examplebucket.s3.amazonaws.com",
  ...over,
});

describe("SigV4 against the published vectors", () => {
  test("the signing key of AWS's own example", async () => {
    const key = await signingKey("wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "20150830", "us-east-1", "iam");
    expect(hex(key)).toBe("c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9");
  });

  test("the test suite's get-vanilla: canonical request, string to sign and signature", async () => {
    const signed = await signRequest({
      method: "GET",
      host: "example.amazonaws.com",
      path: "/",
      headers: { "X-Amz-Date": "20150830T123600Z" },
      payloadHash: EMPTY_PAYLOAD_SHA256,
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      service: "service",
      now: new Date("2015-08-30T12:36:00Z"),
    });
    expect(signed.canonicalRequest).toBe(
      "GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(signed.stringToSign).toBe(
      "AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\nbb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63",
    );
    expect(signed.signature).toBe("5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
    expect(signed.signedHeaders).toBe("host;x-amz-date");
  });

  test("S3: GET Object with a Range header", async () => {
    const signed = await signRequest(
      s3({ method: "GET", path: "/test.txt", headers: { Range: "bytes=0-9", "x-amz-content-sha256": EMPTY_PAYLOAD_SHA256, "x-amz-date": "20130524T000000Z" }, payloadHash: EMPTY_PAYLOAD_SHA256 }) as never,
    );
    expect(signed.signedHeaders).toBe("host;range;x-amz-content-sha256;x-amz-date");
    expect(signed.signature).toBe("f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  });

  test("S3: PUT Object, with a path that needs encoding and a body hash", async () => {
    const body = await sha256Hex("Welcome to Amazon S3.");
    expect(body).toBe("44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072");
    const signed = await signRequest(
      s3({
        method: "PUT",
        path: "/test$file.text",
        headers: { Date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-date": "20130524T000000Z", "x-amz-storage-class": "REDUCED_REDUNDANCY", "x-amz-content-sha256": body },
        payloadHash: body,
      }) as never,
    );
    expect(signed.canonicalRequest.split("\n")[1]).toBe("/test%24file.text");
    expect(signed.signature).toBe("98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
  });

  test("S3: GET Bucket (List Objects), whose query is sorted and encoded", async () => {
    const signed = await signRequest(
      s3({
        method: "GET",
        path: "/",
        query: [
          ["prefix", "J"],
          ["max-keys", "2"],
        ],
        headers: { "x-amz-content-sha256": EMPTY_PAYLOAD_SHA256, "x-amz-date": "20130524T000000Z" },
        payloadHash: EMPTY_PAYLOAD_SHA256,
      }) as never,
    );
    expect(signed.canonicalRequest.split("\n")[2]).toBe("max-keys=2&prefix=J");
    expect(signed.signature).toBe("34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
  });

  test("S3: the presigned URL of the documentation, to the character", async () => {
    const url = await presignUrl({ ...(s3({ method: "GET", path: "/test.txt" }) as never), expiresS: 86400 });
    expect(url).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });
});

describe("the pieces", () => {
  test("encoding keeps the unreserved characters and the slash of a path, and nothing else", () => {
    expect(uriEncode("a b/c~d-e_f.g$é")).toBe("a%20b%2Fc~d-e_f.g%24%C3%A9");
    expect(uriEncode("/p a/th", true)).toBe("/p%20a/th");
  });

  test("the query is sorted by encoded name, then value", () => {
    expect(
      canonicalQuery([
        ["b", "2"],
        ["a", "z"],
        ["a", "y"],
        ["c d", "x/y"],
      ]),
    ).toBe("a=y&a=z&b=2&c%20d=x%2Fy");
  });

  test("the date is the signer's format", () => {
    expect(amzDateOf(new Date("2026-12-01T10:02:03.456Z"))).toBe("20261201T100203Z");
  });
});

describe("the URLs for R2", () => {
  const base = {
    accessKeyId: "AKID",
    secretAccessKey: "SECRET",
    region: "auto",
    service: "s3",
    host: "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
    now: new Date("2026-12-01T10:00:00Z"),
    expiresS: 900,
  };

  test("a PUT signs host, content-length and the checksum, so that whoever uses it must send exactly those", async () => {
    const url = new URL(await presignUrl({ ...base, method: "PUT", path: "/prime-push/c/acme/" + "a".repeat(64), headers: { "content-length": "2101333", "x-amz-checksum-sha256": "abc=" } }));
    expect(url.host).toBe(base.host);
    expect(url.pathname).toBe("/prime-push/c/acme/" + "a".repeat(64));
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;host;x-amz-checksum-sha256");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(url.searchParams.get("X-Amz-Credential")).toBe("AKID/20261201/auto/s3/aws4_request");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });

  test("another header value, another path or another expiry is another signature", async () => {
    const make = (over: Record<string, unknown>) =>
      presignUrl({ ...base, method: "PUT", path: "/prime-push/c/acme/x", headers: { "content-length": "10", "x-amz-checksum-sha256": "abc=" }, ...over } as never).then((u) => new URL(u).searchParams.get("X-Amz-Signature"));
    const first = await make({});
    expect(await make({})).toBe(first);
    expect(await make({ headers: { "content-length": "11", "x-amz-checksum-sha256": "abc=" } })).not.toBe(first);
    expect(await make({ headers: { "content-length": "10", "x-amz-checksum-sha256": "abd=" } })).not.toBe(first);
    expect(await make({ path: "/prime-push/c/acme/y" })).not.toBe(first);
    expect(await make({ expiresS: 901 })).not.toBe(first);
    expect(await make({ method: "GET" })).not.toBe(first);
  });

  test("an expiry S3 does not allow is refused", async () => {
    await expect(presignUrl({ ...base, method: "GET", path: "/b/k", expiresS: 0 })).rejects.toThrow(RangeError);
    await expect(presignUrl({ ...base, method: "GET", path: "/b/k", expiresS: 604_801 })).rejects.toThrow(RangeError);
    await expect(presignUrl({ ...base, method: "GET", path: "/b/k", expiresS: 1.5 })).rejects.toThrow(RangeError);
  });
});
