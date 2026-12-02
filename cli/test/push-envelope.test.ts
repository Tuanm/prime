import { describe, expect, test } from "bun:test";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";
import { keyIdOf } from "../src/fleet-crypto.ts";
import { DEV_ENVELOPE_TAG, DOC_OBJECT_MAX, EnvelopeError, ENVELOPE_TAG, inlineEnvelope, INLINE_ENVELOPE_MAX, MAX_WRAPS, maxEnvelopeBytes, openEnvelope, readEnvelope, sealEnvelope, type Recipient } from "../src/push/envelope.ts";
import { generateX25519Pair, openBase, x25519PublicOf } from "../src/push/hpke.ts";
import { LIMITS, type PushScope } from "../src/push/format.ts";

const fleet = "acme";
const incarnation = "inc1";
const pushId = "P".repeat(22);
const members = ["m3", "m1", "m2"].map((deviceId) => ({ deviceId, pair: generateX25519Pair() }));
const recipients: Recipient[] = members.map((m) => ({ deviceId: m.deviceId, xpub: m.pair.public.toString("base64") }));
const doc = Buffer.from(JSON.stringify(["a plan or manifest", "x".repeat(5000)]));

const open = (bytes: Uint8Array, who = members[1]!, over: Partial<{ kind: "plan" | "manifest"; fleet: string; incarnation: string; pushId: string; deviceId: string; secrets: Uint8Array[] }> = {}) =>
  openEnvelope(bytes, { kind: "plan", fleet, incarnation, pushId, deviceId: who.deviceId, secrets: [who.pair.secret], ...over });
const seal = (over: Partial<Parameters<typeof sealEnvelope>[0]> = {}) => sealEnvelope({ kind: "plan", fleet, incarnation, pushId, recipients, docBytes: doc, ...over });

describe("document envelope", () => {
  test("every recipient opens it; wraps are sorted by device; the layout is the documented one", () => {
    const env = seal();
    const v = JSON.parse(env.toString());
    expect(v.length).toBe(8);
    expect(v.slice(0, 5)).toEqual([ENVELOPE_TAG, "plan", fleet, incarnation, pushId]);
    expect(v[5].map((w: string[]) => w[0])).toEqual(["m1", "m2", "m3"]);
    for (const w of v[5]) {
      expect(w[1]).toBe(keyIdOf(recipients.find((r) => r.deviceId === w[0])!.xpub));
      expect(Buffer.from(w[2], "base64url").length).toBe(32);
      expect(Buffer.from(w[3], "base64url").length).toBe(48);
    }
    expect(Buffer.from(v[6], "base64url").length).toBe(12);
    for (const m of members) {
      const opened = open(env, m);
      expect(opened.docBytes.equals(doc)).toBe(true);
      expect(opened.recipients).toEqual([{ deviceId: "m1", keyId: expect.any(String) }, { deviceId: "m2", keyId: expect.any(String) }, { deviceId: "m3", keyId: expect.any(String) }]);
    }
  });

  test("the associated data is the literal JSON of the envelope without its body, and the wrap's info and aad are as documented", () => {
    const env = seal();
    const v = JSON.parse(env.toString());
    const ad = Buffer.from(JSON.stringify([ENVELOPE_TAG, "plan", fleet, incarnation, pushId, v[5]]));
    // decrypt the body by hand: unwrap DK with the documented info and aad = "plan", then AES-GCM with that AD
    const m1 = members[1]!;
    const wrap = v[5][0];
    const info = Buffer.from(`prime-push-wrap-v1\n${fleet}\n${incarnation}\n${pushId}\nm1\n${wrap[1]}`);
    const dk = openBase(Buffer.from(wrap[2], "base64url"), m1.pair.secret, info, Buffer.from("plan"), Buffer.from(wrap[3], "base64url"));
    const body = Buffer.from(v[7], "base64url");
    const d = createDecipheriv("aes-256-gcm", dk, Buffer.from(v[6], "base64url"), { authTagLength: 16 });
    d.setAAD(ad);
    d.setAuthTag(body.subarray(body.length - 16));
    const packed = Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]);
    expect(packed.subarray(0, 4).toString("hex")).toBe("28b52ffd"); // a zstd frame
  });

  test("the previous key opens a document wrapped to it", () => {
    const old = generateX25519Pair();
    const env = seal({ recipients: [{ deviceId: "m1", xpub: old.public.toString("base64") }] });
    const fresh = generateX25519Pair();
    expect(open(env, { deviceId: "m1", pair: fresh }, { secrets: [fresh.secret, old.secret] }).docBytes.equals(doc)).toBe(true);
    expect(() => open(env, { deviceId: "m1", pair: fresh })).toThrow(/not wrapped/);
  });

  test("a device that is not a recipient, or whose key is not the wrapped one, gets not-wrapped-for-me", () => {
    const env = seal();
    const outsider = { deviceId: "m9", pair: generateX25519Pair() };
    expect(() => open(env, outsider)).toThrow(EnvelopeError);
    try {
      open(env, outsider);
    } catch (e) {
      expect((e as EnvelopeError).code).toBe("not-wrapped-for-me");
    }
    // the right device id with another key
    expect(() => open(env, { deviceId: "m1", pair: generateX25519Pair() })).toThrow(/not wrapped/);
    // another device's key under m1's name
    expect(() => open(env, { deviceId: "m1", pair: members[0]! .pair as never })).toThrow(EnvelopeError);
  });

  describe("tampering", () => {
    const edit = (f: (v: any[]) => void): Buffer => {
      const v = JSON.parse(seal().toString());
      f(v);
      return Buffer.from(JSON.stringify(v));
    };
    test("the body, the nonce, the tag", () => {
      for (const f of [
        (v: any[]) => (v[7] = (v[7][0] === "A" ? "B" : "A") + v[7].slice(1)),
        (v: any[]) => (v[7] = v[7].slice(0, -4) + (v[7].endsWith("AAAA") ? "BBBB" : "AAAA")),
        (v: any[]) => (v[6] = "A".repeat(16)),
      ]) expect(() => open(edit(f))).toThrow(EnvelopeError);
    });
    test("dropping, adding or reordering a wrap changes the associated data", () => {
      expect(() => open(edit((v) => v[5].pop()))).toThrow(EnvelopeError); // m3 dropped: m1 still has its wrap, but the AD differs
      expect(() => open(edit((v) => (v[5][2][0] = "m4")))).toThrow(EnvelopeError);
      expect(() => open(edit((v) => v[5].reverse()))).toThrow(EnvelopeError);
      expect(() => open(edit((v) => v[5].push(v[5][0])))).toThrow(EnvelopeError);
    });
    test("a wrap moved to another recipient or document", () => {
      // m2's wrap material under m1's name: the info (device id, key id) differs, so it does not open
      expect(() => open(edit((v) => { v[5][0][2] = v[5][1][2]; v[5][0][3] = v[5][1][3]; }))).toThrow(EnvelopeError);
    });
    test("the kind, fleet, incarnation or push id it is opened for", () => {
      const env = seal();
      expect(() => open(env, members[1]!, { kind: "manifest" })).toThrow(/another document/);
      expect(() => open(env, members[1]!, { fleet: "other" })).toThrow(/another document/);
      expect(() => open(env, members[1]!, { incarnation: "inc2" })).toThrow(/another document/);
      expect(() => open(env, members[1]!, { pushId: "Z".repeat(22) })).toThrow(/another document/);
      // the envelope's own header edited to match what is asked: the wrap info and AD no longer match
      const forged = edit((v) => (v[3] = "inc2"));
      expect(() => open(forged, members[1]!, { incarnation: "inc2" })).toThrow(EnvelopeError);
    });
    test("shape: not JSON, wrong tag, arity, junk wraps, unsorted wraps", () => {
      for (const bad of [Buffer.from("nope"), edit((v) => (v[0] = "x")), edit((v) => v.pop()), edit((v) => (v[5] = [])), edit((v) => (v[5][0] = [1, 2, 3, 4])), edit((v) => (v[5][0][1] = "short")), edit((v) => (v[5][0][2] = "short")), edit((v) => (v[6] = "x")), edit((v) => (v[7] = "")), edit((v) => (v[5] = [v[5][1], v[5][0], v[5][2]]))]) {
        expect(() => open(bad)).toThrow(EnvelopeError);
      }
      expect(() => readEnvelope(Buffer.from("[[[[[[[[[1]]]]]]]]]"), { kind: "plan", fleet, incarnation, pushId })).toThrow(EnvelopeError);
    });
  });

  describe("decompression is bounded by the kind's limit", () => {
    // a holder of the document key can make any body: seal one by hand around a zstd bomb
    function forge(packed: Buffer): Buffer {
      const base = seal();
      const v = JSON.parse(base.toString());
      const m1 = members[1]!;
      const wrap = v[5][0];
      const info = Buffer.from(`prime-push-wrap-v1\n${fleet}\n${incarnation}\n${pushId}\nm1\n${wrap[1]}`);
      const dk = openBase(Buffer.from(wrap[2], "base64url"), m1.pair.secret, info, Buffer.from("plan"), Buffer.from(wrap[3], "base64url"));
      const nonce = Buffer.alloc(12, 5);
      const c = createCipheriv("aes-256-gcm", dk, nonce, { authTagLength: 16 });
      c.setAAD(Buffer.from(JSON.stringify([ENVELOPE_TAG, "plan", fleet, incarnation, pushId, v[5]])));
      v[6] = nonce.toString("base64url");
      v[7] = Buffer.concat([c.update(packed), c.final(), c.getAuthTag()]).toString("base64url");
      return Buffer.from(JSON.stringify(v));
    }
    test("a frame that declares more than a plan may be", () => {
      const bomb = zstdCompressSync(Buffer.alloc(LIMITS.planBytes + 1), { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } });
      expect(bomb.length).toBeLessThan(2000);
      expect(() => open(forge(bomb))).toThrow(/more than the limit/);
    });
    test("a frame without a content size, and an honest one", () => {
      expect(() => open(forge(zstdCompressSync(Buffer.alloc(1000), { params: { [zlibConstants.ZSTD_c_contentSizeFlag]: 0 } })))).toThrow(/no content size/);
      const small = Buffer.from("tiny doc");
      expect(open(forge(zstdCompressSync(small))).docBytes.equals(small)).toBe(true);
    });
    test("a manifest may be larger than a plan, up to its own limit", () => {
      const big = Buffer.alloc(LIMITS.planBytes + 10, 0x61);
      const env = sealEnvelope({ kind: "manifest", fleet, incarnation, pushId, recipients, docBytes: big });
      expect(openEnvelope(env, { kind: "manifest", fleet, incarnation, pushId, deviceId: "m1", secrets: [members[1]!.pair.secret] }).docBytes.length).toBe(big.length);
      expect(() => seal({ docBytes: big })).toThrow(EnvelopeError);
    });
  });

  test("the caps are on the encoded envelope: 32 MiB stored, 512 KiB inline", () => {
    expect(maxEnvelopeBytes("manifest")).toBe(DOC_OBJECT_MAX);
    expect(maxEnvelopeBytes("plan")).toBe(DOC_OBJECT_MAX);
    expect(INLINE_ENVELOPE_MAX).toBe(512 * 1024);
    // 26 MiB that does not compress is within the manifest's plaintext limit, but as base64url it is more than a d- document may be
    expect(() => sealEnvelope({ kind: "manifest", fleet, incarnation, pushId, recipients, docBytes: randomBytes(26 * 1024 * 1024) })).toThrow(/too large/);
    // the plaintext limits still apply
    expect(() => seal({ docBytes: randomBytes(LIMITS.planBytes + 1) })).toThrow(EnvelopeError);
    // what fits is accepted by the reader too
    const ok = sealEnvelope({ kind: "manifest", fleet, incarnation, pushId, recipients, docBytes: randomBytes(20 * 1024 * 1024) });
    expect(ok.length).toBeLessThanOrEqual(DOC_OBJECT_MAX);
    expect(openEnvelope(ok, { kind: "manifest", fleet, incarnation, pushId, deviceId: "m1", secrets: [members[1]!.pair.secret] }).docBytes.length).toBe(20 * 1024 * 1024);
  });

  test("inline: the base64url string as sent is what is measured, not the plaintext or the stored bytes", () => {
    const small = seal();
    const text = inlineEnvelope(small);
    expect(text).toBeDefined();
    expect(Buffer.from(text!, "base64url").equals(small)).toBe(true);
    expect(text!.length).toBeLessThanOrEqual(INLINE_ENVELOPE_MAX);
    // stored bytes just under 512 KiB are over it once encoded (x4/3)
    const edge = Buffer.alloc(Math.floor((INLINE_ENVELOPE_MAX * 3) / 4) - 100, 1);
    expect(inlineEnvelope(edge)).toBeDefined();
    expect(inlineEnvelope(Buffer.alloc(Math.floor((INLINE_ENVELOPE_MAX * 3) / 4) + 10, 1))).toBeUndefined();
    expect(inlineEnvelope(Buffer.alloc(INLINE_ENVELOPE_MAX - 1, 1))).toBeUndefined();
    // a document of 400 KiB of noise: its envelope is under 512 KiB stored, over it as base64url
    const noisy = sealEnvelope({ kind: "plan", fleet, incarnation, pushId, recipients: [recipients[0]!], docBytes: randomBytes(380 * 1024) });
    expect(noisy.length).toBeLessThan(INLINE_ENVELOPE_MAX);
    expect(inlineEnvelope(noisy)).toBeUndefined();
  });

  test("sealing refuses no recipients, too many, duplicates, a bad xpub or device id, and an empty document", () => {
    expect(() => seal({ recipients: [] })).toThrow(EnvelopeError);
    expect(() => seal({ recipients: Array.from({ length: MAX_WRAPS + 1 }, (_, i) => ({ deviceId: `d${i}`, xpub: recipients[0]!.xpub })) })).toThrow(EnvelopeError);
    expect(sealEnvelope({ kind: "plan", fleet, incarnation, pushId, recipients: Array.from({ length: MAX_WRAPS }, (_, i) => ({ deviceId: `d${i}`, xpub: recipients[0]!.xpub })), docBytes: doc }).length).toBeGreaterThan(0);
    expect(() => seal({ recipients: [recipients[0]!, recipients[0]!] })).toThrow(/twice/);
    expect(() => seal({ recipients: [{ deviceId: "m1", xpub: "AAAA" }] })).toThrow(EnvelopeError);
    expect(() => seal({ recipients: [{ deviceId: "bad id", xpub: recipients[0]!.xpub }] })).toThrow(EnvelopeError);
    expect(() => seal({ docBytes: Buffer.alloc(0) })).toThrow(EnvelopeError);
  });

  test("two seals of the same document differ (fresh document key and nonce)", () => {
    expect(seal().equals(seal())).toBe(false);
    expect(createHash("sha256").update(seal()).digest("hex")).not.toBe(createHash("sha256").update(seal()).digest("hex"));
  });
});

describe("device scope envelope", () => {
  const dev = { deviceId: "anon-0123456789ab", pair: generateX25519Pair() };
  const keyId = keyIdOf(dev.pair.public.toString("base64"));
  const scope: PushScope = { kind: "device", deviceId: dev.deviceId, keyId };
  const one: Recipient[] = [{ deviceId: dev.deviceId, xpub: dev.pair.public.toString("base64") }];
  const sealD = (over: Partial<Parameters<typeof sealEnvelope>[0]> = {}) => sealEnvelope({ kind: "plan", scope, pushId, recipients: one, docBytes: doc, ...over } as Parameters<typeof sealEnvelope>[0]);
  const openD = (bytes: Uint8Array, over: Partial<Parameters<typeof openEnvelope>[1]> = {}) =>
    openEnvelope(bytes, { kind: "plan", scope, pushId, secrets: [dev.pair.secret], ...over } as Parameters<typeof openEnvelope>[1]);
  const code = (f: () => unknown): string => {
    try {
      f();
    } catch (e) {
      expect(e).toBeInstanceOf(EnvelopeError);
      return (e as EnvelopeError).code;
    }
    throw new Error("expected an EnvelopeError");
  };

  test("the layout: the device tag, the device id and key id in slots 1 and 2, exactly one wrap [deviceId, keyId, enc, wct]", () => {
    const env = sealD();
    const v = JSON.parse(env.toString());
    expect(v.length).toBe(8);
    expect(v.slice(0, 5)).toEqual([DEV_ENVELOPE_TAG, "plan", dev.deviceId, keyId, pushId]);
    expect(DEV_ENVELOPE_TAG).toBe("prime-push-dev-env-v1");
    expect(v[5].length).toBe(1);
    expect(v[5][0].slice(0, 2)).toEqual([dev.deviceId, keyId]);
    expect(keyId).toMatch(/^[A-Za-z0-9+/]{11}=$/);
    expect(Buffer.from(v[5][0][2], "base64url").length).toBe(32);
    expect(Buffer.from(v[5][0][3], "base64url").length).toBe(48);
    const opened = openD(env);
    expect(opened.docBytes.equals(doc)).toBe(true);
    expect(opened.recipients).toEqual([{ deviceId: dev.deviceId, keyId }]);
    for (const kind of ["plan", "manifest"] as const) expect(openD(sealD({ kind }), { kind }).docBytes.equals(doc)).toBe(true);
  });

  test("the associated data and the wrap's info are the documented device ones", () => {
    const v = JSON.parse(sealD().toString());
    const ad = Buffer.from(JSON.stringify(["prime-push-dev-env-v1", "plan", dev.deviceId, keyId, pushId, v[5]]));
    const info = Buffer.from(`prime-push-dev-wrap-v1\n${dev.deviceId}\n${keyId}\n${pushId}\n${dev.deviceId}\n${keyId}`);
    const dk = openBase(Buffer.from(v[5][0][2], "base64url"), dev.pair.secret, info, Buffer.from("plan"), Buffer.from(v[5][0][3], "base64url"));
    const body = Buffer.from(v[7], "base64url");
    const d = createDecipheriv("aes-256-gcm", dk, Buffer.from(v[6], "base64url"), { authTagLength: 16 });
    d.setAAD(ad);
    d.setAuthTag(body.subarray(body.length - 16));
    expect(Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]).subarray(0, 4).toString("hex")).toBe("28b52ffd");
    // the fleet's info does not open the device's wrap
    const fleetInfo = Buffer.from(`prime-push-wrap-v1\n${dev.deviceId}\n${keyId}\n${pushId}\n${dev.deviceId}\n${keyId}`);
    expect(() => openBase(Buffer.from(v[5][0][2], "base64url"), dev.pair.secret, fleetInfo, Buffer.from("plan"), Buffer.from(v[5][0][3], "base64url"))).toThrow();
  });

  test("a device envelope is bad-doc for a fleet reader and opener, and a fleet envelope for a device one", () => {
    const device = sealD();
    expect(code(() => readEnvelope(device, { kind: "plan", fleet: dev.deviceId, incarnation: keyId, pushId }))).toBe("bad-doc");
    expect(code(() => openEnvelope(device, { kind: "plan", fleet: dev.deviceId, incarnation: keyId, pushId, deviceId: dev.deviceId, secrets: [dev.pair.secret] }))).toBe("bad-doc");
    const fleetEnv = seal();
    expect(code(() => readEnvelope(fleetEnv, { kind: "plan", scope, pushId }))).toBe("bad-doc");
    expect(code(() => openD(fleetEnv))).toBe("bad-doc");
  });

  test("another device, another key, another push or kind is refused", () => {
    const env = sealD();
    expect(code(() => openD(env, { scope: { kind: "device", deviceId: "dev-2", keyId } }))).toBe("bad-doc");
    expect(code(() => openD(env, { scope: { kind: "device", deviceId: dev.deviceId, keyId: "L".repeat(11) + "=" } }))).toBe("bad-doc");
    expect(code(() => openD(env, { pushId: "Q".repeat(22) }))).toBe("bad-doc");
    expect(code(() => openD(env, { kind: "manifest" }))).toBe("bad-doc");
  });

  test("the wrong key does not open it, even under the right device id", () => {
    expect(code(() => openD(sealD(), { secrets: [generateX25519Pair().secret] }))).toBe("not-wrapped-for-me");
  });

  test("sealing needs exactly one recipient, and it must be the scope's device and key", () => {
    const other = generateX25519Pair();
    expect(code(() => sealD({ recipients: [] }))).toBe("bad-doc");
    expect(code(() => sealD({ recipients: [...one, { deviceId: "dev-2", xpub: other.public.toString("base64") }] }))).toBe("bad-doc");
    expect(code(() => sealD({ recipients: [{ deviceId: "dev-2", xpub: dev.pair.public.toString("base64") }] }))).toBe("bad-doc");
    expect(code(() => sealD({ recipients: [{ deviceId: dev.deviceId, xpub: other.public.toString("base64") }] }))).toBe("bad-doc");
    expect(code(() => sealD({ scope: { kind: "device", deviceId: "bad id", keyId } }))).toBe("bad-doc");
    expect(code(() => sealD({ scope: { kind: "device", deviceId: dev.deviceId, keyId: "short" } }))).toBe("bad-doc");
  });

  test("a device envelope with two wraps, or a wrap for another device or key, is refused", () => {
    const edit = (f: (v: any[]) => void): Buffer => {
      const v = JSON.parse(sealD().toString());
      f(v);
      return Buffer.from(JSON.stringify(v));
    };
    expect(code(() => openD(edit((v) => v[5].push(["dev-2", keyId, v[5][0][2], v[5][0][3]]))))).toBe("bad-doc");
    expect(code(() => openD(edit((v) => (v[5][0][0] = "dev-2"))))).toBe("bad-doc");
    expect(code(() => openD(edit((v) => (v[5][0][1] = "L".repeat(11) + "="))))).toBe("bad-doc");
    expect(code(() => openD(edit((v) => (v[5][0][1] = "AAAAAAAAAAA="))))).toBe("bad-doc");
    expect(code(() => openD(edit((v) => (v[5] = []))))).toBe("bad-doc");
    expect(code(() => openD(edit((v) => (v[7] = (v[7][0] === "A" ? "B" : "A") + v[7].slice(1)))))).toBe("bad-doc");
  });

  test("a fixed envelope, made once for a fixed push key, still opens: the device format does not drift", () => {
    const fixed = '["prime-push-dev-env-v1","plan","anon-0123456789ab","RMmU/hIkdXk=","QQQQQQQQQQQQQQQQQQQQQQ",[["anon-0123456789ab","RMmU/hIkdXk=","Wlb7Wx4SwuSMnLKTCEzkx1g8sP55XNjCrHqhen2tk34","9XhTlYHBsu4ezkq56bHKvx2DWA89aMEM2mSUVkSq4pO2nvX2X-34xWMivne4aT3l"]],"jl49TbEENTrUqe4t","Gmnxq1ZZs-mexJ_1ABm2N8EsRQ7_ZuuGXaey9KXxYGG5gc4beMEapMZz"]';
    const secret = Buffer.alloc(32, 6);
    const fixedScope: PushScope = { kind: "device", deviceId: "anon-0123456789ab", keyId: "RMmU/hIkdXk=" };
    expect(keyIdOf(Buffer.from(x25519PublicOf(secret)).toString("base64"))).toBe("RMmU/hIkdXk=");
    const opened = openEnvelope(Buffer.from(fixed), { kind: "plan", scope: fixedScope, pushId: "Q".repeat(22), secrets: [secret] });
    expect(opened.docBytes.toString()).toBe('["a device plan"]');
    expect(code(() => readEnvelope(Buffer.from(fixed), { kind: "plan", fleet: "anon-0123456789ab", incarnation: "RMmU/hIkdXk=", pushId: "Q".repeat(22) }))).toBe("bad-doc");
  });

  test("a fleet wrap does not open under the device's info, and a device wrap does not open under the fleet's", () => {
    const fleetEnv = JSON.parse(seal().toString());
    const w = fleetEnv[5].find((x: string[]) => x[0] === "m1");
    const deviceInfo = Buffer.from(`prime-push-dev-wrap-v1\n${fleet}\n${incarnation}\n${pushId}\nm1\n${w[1]}`);
    expect(() => openBase(Buffer.from(w[2], "base64url"), members[1]!.pair.secret, deviceInfo, Buffer.from("plan"), Buffer.from(w[3], "base64url"))).toThrow();
    const ok = Buffer.from(`prime-push-wrap-v1\n${fleet}\n${incarnation}\n${pushId}\nm1\n${w[1]}`);
    expect(openBase(Buffer.from(w[2], "base64url"), members[1]!.pair.secret, ok, Buffer.from("plan"), Buffer.from(w[3], "base64url")).length).toBe(32);
  });
});
