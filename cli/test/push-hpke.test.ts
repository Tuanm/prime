import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AEAD_AES_256_GCM,
  deriveKeyPair,
  generateX25519Pair,
  HpkeError,
  keySchedule,
  hpkeSuite,
  labeledExpand,
  labeledExtract,
  openBase,
  sealBase,
  setupBaseReceiver,
  setupBaseSender,
  x25519PublicOf,
  type AeadId,
} from "../src/push/hpke.ts";

interface Vector {
  mode: number;
  kem_id: number;
  kdf_id: number;
  aead_id: number;
  info: string;
  ikmR: string;
  ikmE: string;
  skRm: string;
  skEm: string;
  pkRm: string;
  pkEm: string;
  enc: string;
  shared_secret: string;
  key_schedule_context: string;
  secret: string;
  key: string;
  base_nonce: string;
  exporter_secret: string;
  encryptions: Array<{ aad: string; ct: string; nonce: string; pt: string }>;
  exports: Array<{ exporter_context: string; L: number; exported_value: string }>;
}

// The base-mode entries of the CFRG test vectors for X25519/HKDF-SHA256 with AES-128-GCM (this is RFC 9180 appendix A.1) and with
// AES-256-GCM (the suite push uses), trimmed to the first encryptions and exports.
const vectors: Vector[] = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "push", "hpke-vectors.json"), "utf8"));
const hex = (s: string): Buffer => Buffer.from(s, "hex");

describe("HPKE vectors", () => {
  test("the fixture holds A.1 (AEAD 1) and the AES-256-GCM entry (AEAD 2)", () => {
    expect(vectors.map((v) => v.aead_id).sort()).toEqual([1, 2]);
    expect(vectors.every((v) => v.mode === 0 && v.kem_id === 0x20 && v.kdf_id === 1)).toBe(true);
    // RFC 9180 A.1.1 spot values
    const a1 = vectors.find((v) => v.aead_id === 1)!;
    expect(a1.key).toBe("4531685d41d65f03dc48f6b8302c05b0");
    expect(a1.pkRm).toBe("3948cfe0ad1ddb695d780e59077195da6c56506b027329794ab02bca80815c4d");
  });

  for (const aeadId of [1, 2]) {
    describe(`aead_id = ${aeadId}`, () => {
      const v = () => vectors.find((x) => x.aead_id === aeadId)!;

      test("DeriveKeyPair reproduces both key pairs from the ikm", () => {
        const e = deriveKeyPair(hex(v().ikmE));
        expect(e.secret.toString("hex")).toBe(v().skEm);
        expect(e.public.toString("hex")).toBe(v().pkEm);
        const r = deriveKeyPair(hex(v().ikmR));
        expect(r.secret.toString("hex")).toBe(v().skRm);
        expect(r.public.toString("hex")).toBe(v().pkRm);
        expect(x25519PublicOf(hex(v().skRm)).toString("hex")).toBe(v().pkRm);
      });

      test("the sender's KEM, key schedule and encryptions match", () => {
        const s = setupBaseSender(aeadId as AeadId, hex(v().pkRm), hex(v().info), hex(v().skEm));
        expect(s.enc.toString("hex")).toBe(v().enc);
        expect(s.sharedSecret.toString("hex")).toBe(v().shared_secret);
        expect(s.secrets.keyScheduleContext.toString("hex")).toBe(v().key_schedule_context);
        expect(s.secrets.secret.toString("hex")).toBe(v().secret);
        expect(s.secrets.key.toString("hex")).toBe(v().key);
        expect(s.secrets.baseNonce.toString("hex")).toBe(v().base_nonce);
        expect(s.secrets.exporterSecret.toString("hex")).toBe(v().exporter_secret);
        for (const e of v().encryptions) {
          expect(s.context.seal(hex(e.aad), hex(e.pt)).toString("hex")).toBe(e.ct);
        }
        for (const x of v().exports) {
          expect(s.context.export(hex(x.exporter_context), x.L).toString("hex")).toBe(x.exported_value);
        }
      });

      test("the receiver opens the sequence of messages, in order", () => {
        const r = setupBaseReceiver(aeadId as AeadId, hex(v().enc), hex(v().skRm), hex(v().info));
        for (const e of v().encryptions) {
          expect(r.open(hex(e.aad), hex(e.ct)).toString("hex")).toBe(e.pt);
        }
      });

      test("a different info, aad, key or tampered ciphertext does not open", () => {
        const e = v().encryptions[0]!;
        const wrongInfo = setupBaseReceiver(aeadId as AeadId, hex(v().enc), hex(v().skRm), Buffer.from("other"));
        expect(() => wrongInfo.open(hex(e.aad), hex(e.ct))).toThrow(HpkeError);
        const wrongAad = setupBaseReceiver(aeadId as AeadId, hex(v().enc), hex(v().skRm), hex(v().info));
        expect(() => wrongAad.open(Buffer.from("other"), hex(e.ct))).toThrow(HpkeError);
        const wrongKey = setupBaseReceiver(aeadId as AeadId, hex(v().enc), generateX25519Pair().secret, hex(v().info));
        expect(() => wrongKey.open(hex(e.aad), hex(e.ct))).toThrow(HpkeError);
        const flipped = hex(e.ct);
        flipped[0] = flipped[0]! ^ 1;
        const tampered = setupBaseReceiver(aeadId as AeadId, hex(v().enc), hex(v().skRm), hex(v().info));
        expect(() => tampered.open(hex(e.aad), flipped)).toThrow(HpkeError);
      });
    });
  }

  test("LabeledExpand works on an existing PRK (a standalone Expand, not Extract-then-Expand)", () => {
    const v = vectors.find((x) => x.aead_id === 2)!;
    const suite = hpkeSuite(AEAD_AES_256_GCM);
    // key and base_nonce are two expansions of the same `secret` with the same context: recompute them from the PRK in the vector.
    const key = labeledExpand(suite, hex(v.secret), "key", hex(v.key_schedule_context), 32);
    expect(key.toString("hex")).toBe(v.key);
    const nonce = labeledExpand(suite, hex(v.secret), "base_nonce", hex(v.key_schedule_context), 12);
    expect(nonce.toString("hex")).toBe(v.base_nonce);
    // a longer output (more than one HMAC block) is a prefix-consistent expansion
    const long = labeledExpand(suite, hex(v.secret), "key", hex(v.key_schedule_context), 80);
    expect(long.length).toBe(80);
    expect(labeledExtract(suite, Buffer.alloc(0), "x", Buffer.from("y")).length).toBe(32);
  });

  test("keySchedule in base mode recomputes the vector from the shared secret", () => {
    const v = vectors.find((x) => x.aead_id === 2)!;
    const s = keySchedule(2, hex(v.shared_secret), hex(v.info));
    expect(s.key.toString("hex")).toBe(v.key);
  });
});

describe("single-shot seal and open", () => {
  test("round trip, fresh enc each time", () => {
    const r = generateX25519Pair();
    const info = Buffer.from("prime-push-wrap-v1\nacme");
    const a = sealBase(r.public, info, Buffer.from("plan"), Buffer.from("secret doc key"));
    const b = sealBase(r.public, info, Buffer.from("plan"), Buffer.from("secret doc key"));
    expect(a.enc.equals(b.enc)).toBe(false);
    expect(openBase(a.enc, r.secret, info, Buffer.from("plan"), a.ct).toString()).toBe("secret doc key");
  });

  test("wrong aad, info, recipient, truncation and a bad enc are refused", () => {
    const r = generateX25519Pair();
    const info = Buffer.from("i");
    const s = sealBase(r.public, info, Buffer.from("a"), Buffer.from("m"));
    expect(() => openBase(s.enc, r.secret, info, Buffer.from("b"), s.ct)).toThrow(HpkeError);
    expect(() => openBase(s.enc, r.secret, Buffer.from("j"), Buffer.from("a"), s.ct)).toThrow(HpkeError);
    expect(() => openBase(s.enc, generateX25519Pair().secret, info, Buffer.from("a"), s.ct)).toThrow(HpkeError);
    expect(() => openBase(s.enc, r.secret, info, Buffer.from("a"), s.ct.subarray(0, 5))).toThrow(HpkeError);
    expect(() => openBase(s.enc.subarray(0, 31), r.secret, info, Buffer.from("a"), s.ct)).toThrow(HpkeError);
    // a low-order point as enc gives the all-zero shared value and is refused
    expect(() => openBase(Buffer.alloc(32), r.secret, info, Buffer.from("a"), s.ct)).toThrow(HpkeError);
  });

  test("an empty plaintext and an empty aad work", () => {
    const r = generateX25519Pair();
    const s = sealBase(r.public, Buffer.alloc(0), Buffer.alloc(0), Buffer.alloc(0));
    expect(openBase(s.enc, r.secret, Buffer.alloc(0), Buffer.alloc(0), s.ct).length).toBe(0);
  });
});
