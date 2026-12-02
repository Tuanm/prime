import { describe, expect, test } from "bun:test";
import { createHash, createPrivateKey, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { callSigMessage, rawPublicKey } from "../src/caller-key.ts";
import { keyIdOf as fleetKeyIdOf } from "../src/fleet-crypto.ts";
import { chunkIdentity, decodeChunk, encodeChunk, type EncodedChunk, type NamingContext } from "../src/push/chunk.ts";
import { answerSigMessage, sealAnswer } from "../src/push/answer.ts";
import {
  canonicalBytes,
  checkDevicePlanAnswer,
  checkPlanAnswer,
  computeRootHash,
  decodeManifest,
  decodePlan,
  encodeManifest,
  encodePlan,
  FormatError,
  LIMITS,
  manifestSigMessage,
  manifestSigMessageFor,
  openManifestDoc,
  parseBounded,
  PlanAnswerError,
  projectedWholeBytes,
  signManifest,
  wholeFits,
  type Manifest,
  type ManifestEntry,
  type Plan,
  type PlanAnswer,
  type PushScope,
  ZERO_ROSTER_HASH,
} from "../src/push/format.ts";

const ctx: NamingContext = { secret: Buffer.alloc(32, 3), fleet: "acme", incarnation: "inc1" };
const pushId = "Q".repeat(22);
const sha = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");
const caller = generateKeyPairSync("ed25519").privateKey;
const callerSpub = rawPublicKey(caller).toString("base64url");
const epk = Buffer.alloc(32, 9).toString("base64url");

interface Built {
  manifest: Manifest;
  chunks: EncodedChunk[];
  files: Map<string, Buffer>;
}

/** Two files in one chunk (a pack), one file over two chunks, a link, a delete. */
function build(overrides: Partial<Manifest> = {}): Built {
  const a = Buffer.from("alpha file contents\n".repeat(30));
  const b = Buffer.from("bravo file contents\n".repeat(40));
  const big1 = Buffer.from("x".repeat(70_000));
  const big2 = Buffer.from("y".repeat(50_000));
  const pack = encodeChunk(ctx, Buffer.concat([a, b]));
  const c1 = encodeChunk(ctx, big1);
  const c2 = encodeChunk(ctx, big2);
  const entries: ManifestEntry[] = [
    { path: "a.txt", kind: "f", mode: 420, size: a.length, sha256: sha(a), target: null, parts: [[0, 0, a.length]], ifMatch: "" },
    { path: "b.txt", kind: "f", mode: null, size: b.length, sha256: sha(b), target: null, parts: [[0, a.length, b.length]], ifMatch: sha("old b") },
    { path: "dir/big.bin", kind: "f", mode: 493, size: big1.length + big2.length, sha256: sha(Buffer.concat([big1, big2])), target: null, parts: [[1, 0, big1.length], [2, 0, big2.length]], ifMatch: "" },
    { path: "dir/link", kind: "l", mode: null, size: 5, sha256: sha("b.txt"), target: "b.txt", parts: null, ifMatch: "" },
  ];
  const deletes = [{ path: "old/gone.js", ifMatch: sha("gone") }];
  const base: Manifest = {
    fleet: "acme",
    incarnation: "inc1",
    pushId,
    nonce: "N".repeat(22),
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_000_000 + LIMITS.defaultExpirySpanMs,
    callerSpub,
    rosterN: 57,
    rosterHash: sha("roster"),
    dest: "app",
    delete: true,
    force: false,
    chunks: [pack, c1, c2].map((c) => ({ objectId: c.objectId, codec: c.codec, cipherSha256: c.cipherSha256, cipherLen: c.cipherLen, plainSha256: c.plainSha256, plainLen: c.plainLen, chunkKey: c.chunkKey.toString("base64url") })),
    entries,
    deletes,
    rootHash: "",
    ...overrides,
  };
  base.rootHash = computeRootHash(base);
  return { manifest: base, chunks: [pack, c1, c2], files: new Map([["a.txt", a], ["b.txt", b], ["dir/big.bin", Buffer.concat([big1, big2])]]) };
}

function resign(m: Manifest): Buffer {
  m.rootHash = computeRootHash(m);
  return signManifest(caller, m);
}

describe("plan", () => {
  const plan: Plan = {
    fleet: "acme",
    incarnation: "inc1",
    pushId,
    createdAt: 1_700_000_000_000,
    callerSpub,
    epk,
    dest: "app",
    srcKind: "dir",
    delete: true,
    force: false,
    entries: [
      { path: "z.txt", kind: "f", mode: 420, size: 3, sha256: sha("zzz") },
      { path: "a/exec.sh", kind: "f", mode: 493, size: 4, sha256: sha("echo") },
      { path: "a/link", kind: "l", mode: null, size: 1, sha256: sha("x") },
      { path: "empty", kind: "d", mode: null, size: 0, sha256: null },
      { path: "win.txt", kind: "f", mode: null, size: 1, sha256: sha("w") },
    ],
    excluded: 12,
  };

  test("canonical bytes: a fixed-position array, JSON-serialised", () => {
    const bytes = encodePlan(plan);
    expect(bytes.toString("utf8")).toBe(
      JSON.stringify(["prime-push-plan-v1", "acme", "inc1", pushId, 1700000000000, callerSpub, epk, "app", "dir", [1, 0], plan.entries.map((e) => [e.path, e.kind, e.mode, e.size, e.sha256]), 12]),
    );
    expect(decodePlan(bytes)).toEqual(plan);
    expect(encodePlan(decodePlan(bytes)).equals(bytes)).toBe(true);
  });

  const mutate = (f: (v: any[]) => void): Buffer => {
    const v = JSON.parse(encodePlan(plan).toString());
    f(v);
    return Buffer.from(JSON.stringify(v));
  };
  const refusals: Array<[string, (v: any[]) => void]> = [
    ["a wrong tag", (v) => (v[0] = "prime-push-plan-v2")],
    ["a bad fleet", (v) => (v[1] = "Acme!")],
    ["a bad push id", (v) => (v[3] = "short")],
    ["a bad epk", (v) => (v[6] = "x")],
    ["an unknown srcKind", (v) => (v[8] = "tree")],
    ["bad flags", (v) => (v[9] = [2, 0])],
    ["a traversing path", (v) => (v[10][0][0] = "../x")],
    ["a .git path", (v) => (v[10][0][0] = "a/.git/config")],
    ["an unknown kind", (v) => (v[10][0][1] = "x")],
    ["a bad mode", (v) => (v[10][0][2] = 511)],
    ["a file without a hash", (v) => (v[10][0][4] = null)],
    ["a link without a hash", (v) => (v[10][2][4] = null)],
    ["a link with a mode", (v) => (v[10][2][2] = 420)],
    ["a directory with a hash", (v) => (v[10][3][4] = sha("x"))],
    ["a .git alias", (v) => (v[10][0][0] = "a/.git./x")],
    ["a directory with a size", (v) => (v[10][3][3] = 5)],
    ["a duplicate path", (v) => (v[10][1][0] = "z.txt")],
    ["a huge file", (v) => (v[10][0][3] = LIMITS.fileBytes + 1)],
    ["a bad dest", (v) => (v[7] = "/abs")],
    ["an extra field", (v) => v.push(1)],
    ["a negative excluded", (v) => (v[11] = -1)],
  ];
  for (const [what, f] of refusals) test(`refuses ${what}`, () => expect(() => decodePlan(mutate(f))).toThrow(FormatError));

  test("refuses too many entries, a total over the limit, and non-JSON", () => {
    const many = { ...plan, entries: Array.from({ length: LIMITS.entries + 1 }, (_, i) => ({ path: `f${i}`, kind: "f" as const, mode: 420 as const, size: 1, sha256: sha("1") })) };
    expect(() => decodePlan(encodePlan(many))).toThrow(FormatError);
    const heavy = { ...plan, entries: Array.from({ length: 3 }, (_, i) => ({ path: `f${i}`, kind: "f" as const, mode: 420 as const, size: LIMITS.fileBytes, sha256: sha("1") })) };
    expect(() => decodePlan(encodePlan(heavy))).toThrow(/limit/);
    expect(() => decodePlan(Buffer.from("not json"))).toThrow(FormatError);
  });
});

describe("parseBounded", () => {
  test("refuses nesting past the limit before parsing, ignores brackets inside strings", () => {
    expect(() => parseBounded(Buffer.from("[".repeat(100_000)))).toThrow(FormatError);
    expect(parseBounded(Buffer.from('["[[[[[[[[[[[[[[", "\\"[[[[[[[[[[["]'))).toEqual(["[[[[[[[[[[[[[[", '"[[[[[[[[[[[']);
    expect(parseBounded(Buffer.from("[[[[[[[[1]]]]]]]]"))).toBeDefined();
    expect(() => parseBounded(Buffer.from("[[[[[[[[[1]]]]]]]]]"))).toThrow(FormatError);
  });
});

describe("manifest", () => {
  test("canonical bytes: the fixed positions, and a signed document that opens", () => {
    const { manifest } = build();
    const bytes = encodeManifest(manifest);
    const arr = JSON.parse(bytes.toString());
    expect(arr.length).toBe(15);
    expect(arr.slice(0, 11)).toEqual(["prime-push-v1", "acme", "inc1", pushId, "N".repeat(22), 1_700_000_000_000, 1_700_000_000_000 + LIMITS.defaultExpirySpanMs, callerSpub, [57, sha("roster")], "app", [1, 0]]);
    expect(arr[11][0].length).toBe(7);
    expect(arr[12][0]).toEqual(["a.txt", "f", 420, manifest.entries[0]!.size, sha(Buffer.from("alpha file contents\n".repeat(30))), null, [[0, 0, manifest.entries[0]!.size]], ""]);
    expect(arr[13]).toEqual([["old/gone.js", sha("gone")]]);
    expect(arr[14]).toBe(manifest.rootHash);
    expect(decodeManifest(bytes)).toEqual(manifest);
    const doc = signManifest(caller, manifest);
    const opened = openManifestDoc(doc);
    expect(opened.manifest).toEqual(manifest);
    expect(opened.manifestBytes.equals(bytes)).toBe(true);
    // the document is [manifest, b64u(sig)]
    const parsed = JSON.parse(doc.toString());
    expect(parsed.length).toBe(2);
    expect(parsed[1]).toMatch(/^[A-Za-z0-9_-]{86}$/);
  });

  test("the root hash is over dest, entries (path, kind, mode, size, sha256, target) and delete paths", () => {
    const { manifest } = build();
    const expected = sha(JSON.stringify(["app", manifest.entries.map((e) => [e.path, e.kind, e.mode, e.size, e.sha256, e.target]), ["old/gone.js"]]));
    expect(computeRootHash(manifest)).toBe(expected);
    // ifMatch and parts are not in it
    const other = build().manifest;
    other.entries[0]!.ifMatch = sha("else");
    expect(computeRootHash(other)).toBe(expected);
    other.entries[0]!.size++;
    expect(computeRootHash(other)).not.toBe(expected);
  });

  test("the signature message has its own domain, and binds fleet, incarnation and push id", () => {
    const { manifest } = build();
    const bytes = encodeManifest(manifest);
    const msg = manifestSigMessage("acme", "inc1", pushId, bytes);
    expect(msg.subarray(0, msg.length - 32).toString()).toBe(`prime-push-manifest-v1\nacme\ninc1\n${pushId}\n`);
    expect(msg.subarray(msg.length - 32).toString("hex")).toBe(sha(bytes));
    expect(msg.toString("latin1").startsWith("prime-call-v1")).toBe(false);
    // a manifest signature is no call signature and the reverse
    const sig = cryptoSign(null, msg, caller);
    const asCall = callSigMessage("fleet:acme@m1", "1", "n", sha(bytes));
    expect(msg.equals(asCall)).toBe(false);
    expect(sig.length).toBe(64);
  });

  describe("tampering is detected", () => {
    test("any change to the document after signing", () => {
      const { manifest } = build();
      const doc = JSON.parse(signManifest(caller, manifest).toString());
      const attempts: Array<(d: any) => void> = [
        (d) => (d[0][4] = "M".repeat(22)), // nonce
        (d) => (d[0][6] += 1), // expiry
        (d) => (d[0][9] = "elsewhere"), // dest (root hash too)
        (d) => (d[0][12][0][3] += 1),
        (d) => (d[0][12][0][7] = null), // ifMatch relaxed
        (d) => (d[0][13][0][1] = sha("other")),
        (d) => (d[0][11][0][6] = Buffer.alloc(32, 1).toString("base64url")), // a chunk key
        (d) => (d[0][11][1][2] = sha("other cipher")), // a ciphertext hash
        (d) => (d[0][3] = "R".repeat(22)), // push id
      ];
      for (const f of attempts) {
        const copy = JSON.parse(JSON.stringify(doc));
        f(copy);
        expect(() => openManifestDoc(Buffer.from(JSON.stringify(copy)))).toThrow(FormatError);
      }
      const flipped = JSON.parse(JSON.stringify(doc));
      flipped[1] = (flipped[1][0] === "A" ? "B" : "A") + flipped[1].slice(1);
      expect(() => openManifestDoc(Buffer.from(JSON.stringify(flipped)))).toThrow(/signature/);
    });

    test("a signature by a key other than the one the manifest names", () => {
      const { manifest } = build();
      const other = generateKeyPairSync("ed25519").privateKey;
      expect(() => openManifestDoc(signManifest(other, manifest))).toThrow(/signature/);
    });

    test("a signature moved to another push (same manifest bytes under another id is a different message)", () => {
      const { manifest } = build();
      const doc = JSON.parse(signManifest(caller, manifest).toString());
      doc[0][3] = "S".repeat(22);
      expect(() => openManifestDoc(Buffer.from(JSON.stringify(doc)))).toThrow(FormatError);
    });

    test("swapped and reordered chunks, parts and entries", () => {
      const swapChunks = build();
      [swapChunks.manifest.chunks[1], swapChunks.manifest.chunks[2]] = [swapChunks.manifest.chunks[2]!, swapChunks.manifest.chunks[1]!];
      expect(() => openManifestDoc(resign(swapChunks.manifest))).toThrow(FormatError);
      const reorderEntries = build();
      reorderEntries.manifest.entries.reverse();
      expect(() => openManifestDoc(resign(reorderEntries.manifest))).toThrow(FormatError);
      const reorderParts = build();
      reorderParts.manifest.entries[2]!.parts!.reverse();
      expect(() => openManifestDoc(resign(reorderParts.manifest))).toThrow(FormatError);
      const lengthsOff = build();
      lengthsOff.manifest.entries[2]!.parts![1]![2] -= 1;
      expect(() => openManifestDoc(resign(lengthsOff.manifest))).toThrow(/add up/);
    });

    test("a file reassembled from the manifest and the objects is the file; a swapped object is not accepted", () => {
      const { manifest, chunks, files } = build();
      const opened = openManifestDoc(signManifest(caller, manifest)).manifest;
      const plains = opened.chunks.map((row, i) => decodeChunk({ object: chunks[i]!.object, objectId: row.objectId, codec: row.codec, chunkKey: Buffer.from(row.chunkKey, "base64url"), plainLen: row.plainLen, plainSha256: row.plainSha256, cipherSha256: row.cipherSha256 }));
      for (const e of opened.entries.filter((x) => x.kind === "f")) {
        const content = Buffer.concat(e.parts!.map(([ci, off, len]) => plains[ci]!.subarray(off, off + len)));
        expect(sha(content)).toBe(e.sha256!);
        expect(content.equals(files.get(e.path)!)).toBe(true);
      }
      // the two big chunks exchanged on the wire: each row refuses the other's object
      const [r1, r2] = [opened.chunks[1]!, opened.chunks[2]!];
      expect(() => decodeChunk({ object: chunks[2]!.object, objectId: r1.objectId, codec: r1.codec, chunkKey: Buffer.from(r1.chunkKey, "base64url"), plainLen: r1.plainLen, plainSha256: r1.plainSha256, cipherSha256: r1.cipherSha256 })).toThrow();
      expect(() => decodeChunk({ object: chunks[1]!.object, objectId: r2.objectId, codec: r2.codec, chunkKey: Buffer.from(r2.chunkKey, "base64url"), plainLen: r2.plainLen, plainSha256: r2.plainSha256, cipherSha256: r2.cipherSha256 })).toThrow();
    });
  });

  describe("the shape is checked", () => {
    const check = (mutate: (m: Manifest) => void, message: RegExp | string, opts: { keepRoot?: boolean } = {}) => {
      const { manifest } = build();
      mutate(manifest);
      if (!opts.keepRoot) manifest.rootHash = computeRootHash(manifest);
      expect(() => decodeManifest(encodeManifest(manifest))).toThrow(message);
    };
    test("expiry", () => {
      check((m) => (m.expiresAt = m.createdAt), /expiresAt/);
      check((m) => (m.expiresAt = m.createdAt + LIMITS.maxExpirySpanMs + 1), /expiresAt/);
      const { manifest } = build({ expiresAt: 1_700_000_000_000 + LIMITS.maxExpirySpanMs });
      expect(decodeManifest(encodeManifest(manifest)).expiresAt).toBe(manifest.expiresAt);
    });
    test("ifMatch null needs force", () => {
      check((m) => (m.entries[0]!.ifMatch = null), /force/);
      check((m) => (m.deletes[0]!.ifMatch = null), /force/);
      const { manifest } = build({ force: true });
      manifest.entries[0]!.ifMatch = null;
      expect(decodeManifest(encodeManifest(manifest)).entries[0]!.ifMatch).toBeNull();
    });
    test("paths", () => {
      check((m) => (m.entries[0]!.path = "../x"), /segment/);
      check((m) => (m.entries[1]!.path = "a.txt"), /ascending/);
      check((m) => (m.dest = "/abs"), /dest/);
      check((m) => {
        m.entries.push({ path: "dir/big.bin/inner", kind: "f", mode: 420, size: 0, sha256: sha(""), target: null, parts: [], ifMatch: "" });
        m.entries.sort((x, y) => Buffer.compare(Buffer.from(x.path), Buffer.from(y.path)));
      }, /file and a directory/);
      check((m) => (m.deletes[0]!.path = "a.txt"), /same as or inside/);
      // entry a/b with delete a, and entry a with delete a/b: refused in both directions, by whole segments
      check((m) => (m.deletes[0]!.path = "dir"), /same as or inside/);
      check((m) => (m.deletes[0]!.path = "dir/big.bin/x"), /same as or inside/);
      check((m) => (m.deletes[0]!.path = "dir/big.bin/x"), /same as or inside/);
      {
        const { manifest } = build();
        manifest.deletes[0]!.path = "dir/big"; // a sibling name that merely starts with the same letters
        manifest.rootHash = computeRootHash(manifest);
        expect(decodeManifest(encodeManifest(manifest)).deletes[0]!.path).toBe("dir/big");
      }
      check((m) => (m.deletes[0]!.path = ".git/hooks/x"), /\.git/);
    });
    test("link rows are tied to their target", () => {
      check((m) => (m.entries[3]!.size = 6), /length of its target/);
      check((m) => (m.entries[3]!.sha256 = null), /hash of its target/);
      check((m) => (m.entries[3]!.sha256 = sha("other")), /hash of its target/);
      check((m) => (m.entries[3]!.mode = 420), /no mode/);
      // a multibyte target counts bytes
      const { manifest } = build();
      manifest.entries[3]!.target = "é.txt";
      manifest.entries[3]!.size = 6;
      manifest.entries[3]!.sha256 = sha("é.txt");
      manifest.rootHash = computeRootHash(manifest);
      expect(decodeManifest(encodeManifest(manifest)).entries[3]!.size).toBe(6);
    });
    test("links: the pair that walks out through another link, loops, and a set that stays inside", () => {
      const withLinks = (rows: Array<[string, string]>) => (m: Manifest) => {
        for (const [path, target] of rows) m.entries.push({ path, kind: "l", mode: null, size: Buffer.byteLength(target), sha256: sha(target), target, parts: null, ifMatch: "" });
        m.entries.sort((x, y) => Buffer.compare(Buffer.from(x.path), Buffer.from(y.path)));
      };
      // d/x -> ".." (one up from d: dest's top) and d/l -> "x/../..": on disk the second walks through the first to two levels above dest
      check(withLinks([["d/x", ".."], ["d/l", "x/../.."]]), /goes up after going down/);
      check(withLinks([["a/l1", "l2"], ["a/l2", "l1"]]), /loops/);
      const { manifest } = build();
      withLinks([["d/x", ".."], ["d/l", "x/dir"], ["e/f/g", "../../a.txt"]])(manifest);
      manifest.rootHash = computeRootHash(manifest);
      expect(decodeManifest(encodeManifest(manifest)).entries.filter((e) => e.kind === "l").length).toBe(4);
    });
    test("links", () => {
      check((m) => (m.entries[3]!.target = "../../escape"), /link/);
      check((m) => (m.entries[3]!.target = "/etc/passwd"), /link/);
      check((m) => (m.entries[3]!.parts = [[0, 0, 1]]), /parts/);
      check((m) => (m.entries[0]!.target = "x"), /link target/);
    });
    test("parts and chunks", () => {
      check((m) => (m.entries[0]!.parts = [[9, 0, 5]]), /part/);
      check((m) => (m.entries[0]!.parts = [[0, 0, m.entries[0]!.size + 100000]]), /past its chunk|add up/);
      check((m) => (m.chunks[1]!.plainLen = 0), /length/);
      check((m) => (m.chunks[0]!.codec = "gzip"), /codec/);
      check((m) => (m.chunks[0]!.chunkKey = "short"), /key/);
      check((m) => (m.chunks[0]!.objectId = "xyz"), /hex/);
      check((m) => m.chunks.push({ ...m.chunks[0]! }), /not used/);
      check((m) => (m.entries[1]!.parts = [[2, 0, m.entries[1]!.size]]), /first-use/);
    });
    test("flags, deletes, headers, root hash", () => {
      check((m) => (m.delete = false), /delete flag/);
      check((m) => (m.fleet = "Bad"), /fleet/);
      check((m) => (m.pushId = "x"), /push id/);
      check((m) => (m.nonce = "x"), /nonce/);
      check((m) => (m.callerSpub = "x"), /callerSpub/);
      check((m) => (m.rosterHash = "zz"), /roster/);
      check((m) => (m.entries[0]!.mode = 511 as 420), /mode/);
      check((m) => (m.entries[0]!.sha256 = null), /sha256/);
      check((m) => (m.entries[0]!.size = LIMITS.fileBytes + 1), /size/);
      check((m) => (m.rootHash = "0".repeat(64)), /root hash/, { keepRoot: true });
    });
    test("the whole push is capped at 512 MiB", () => {
      const { manifest } = build();
      const rows = manifest.chunks;
      const entries: ManifestEntry[] = Array.from({ length: 3 }, (_, i) => ({ path: `f${i}`, kind: "f", mode: 420, size: LIMITS.fileBytes, sha256: sha("x"), target: null, parts: [[0, 0, 1]], ifMatch: "" }));
      // parts must add up to size, so this fails earlier on arithmetic: the limit is also checked on declared sizes of honest manifests
      expect(() => decodeManifest(encodeManifest({ ...manifest, chunks: rows, entries, deletes: [], delete: false, rootHash: computeRootHash({ dest: manifest.dest, entries, deletes: [] }) }))).toThrow(FormatError);
    });
    test("not a manifest, the wrong arity, an oversize document", () => {
      expect(() => decodeManifest(Buffer.from("{}"))).toThrow(FormatError);
      expect(() => decodeManifest(Buffer.from('["prime-push-v1"]'))).toThrow(FormatError);
      expect(() => decodeManifest(Buffer.alloc(LIMITS.manifestBytes + 1))).toThrow(/large/);
      expect(() => openManifestDoc(Buffer.from('[1,2,3]'))).toThrow(FormatError);
    });
  });

  test("determinism: the same manifest gives the same bytes and the same signed document structure", () => {
    expect(encodeManifest(build().manifest).equals(encodeManifest(build().manifest))).toBe(true);
    // Ed25519 is deterministic: the whole document is identical
    expect(signManifest(caller, build().manifest).equals(signManifest(caller, build().manifest))).toBe(true);
    expect(canonicalBytes(["a", 1, null]).toString()).toBe('["a",1,null]');
  });
});

describe("plan answer checks", () => {
  const plan: Plan = {
    fleet: "acme",
    incarnation: "inc1",
    pushId,
    createdAt: 1,
    callerSpub,
    epk,
    dest: "app",
    srcKind: "dir",
    delete: true,
    force: false,
    entries: [
      { path: "a.txt", kind: "f", mode: 420, size: 1, sha256: sha("a") },
      { path: "b.txt", kind: "f", mode: 420, size: 1, sha256: sha("b") },
      { path: "c.txt", kind: "f", mode: 420, size: 1, sha256: sha("c") },
    ],
    excluded: 0,
  };
  const good = (): Record<string, unknown> => ({
    v: 1,
    pushId,
    member: "m1",
    rosterHead: { n: 57, hash: sha("roster") },
    headSeq: 411,
    dest: { kind: "dir" },
    verdicts: [[0, "new", null], [1, "same", sha("b")], [2, "changed", sha("old c")]],
    deletes: [["old/x.js", sha("x")]],
    projected: { wholeBytes: 1000, limit: 536870912, ok: true },
    limits: { files: 20000, bytes: 536870912, fileBytes: 268435456 },
  });
  const ctx2 = { plan, member: "m1", rosterHasHead: (n: number, h: string) => n === 57 && h === sha("roster") };
  const refused = (mutate: (a: Record<string, any>) => void, code = "bad-plan-answer"): void => {
    const a = good();
    mutate(a);
    const err = (() => {
      try {
        checkPlanAnswer(a, ctx2);
      } catch (e) {
        return e as PlanAnswerError;
      }
      return undefined;
    })();
    expect(err).toBeInstanceOf(PlanAnswerError);
    expect(err!.code as string).toBe(code);
  };

  test("a good answer passes and is typed", () => {
    const a: PlanAnswer = checkPlanAnswer(good(), ctx2);
    expect(a.verdicts.length).toBe(3);
    expect(a.deletes).toEqual([["old/x.js", sha("x")]]);
    expect(a.projected.ok).toBe(true);
  });

  test("the device-only limits verdict, and a delete with no sha, are refused in the fleet's scope", () => {
    refused((a) => (a.verdicts[1] = [1, "limits", null]));
    refused((a) => a.deletes.push(["old/huge.bin", null]));
  });

  test("verdict coverage: missing, duplicated, out of range, unknown", () => {
    refused((a) => a.verdicts.pop());
    refused((a) => (a.verdicts[2] = [1, "new", null]));
    refused((a) => (a.verdicts[2] = [3, "new", null]));
    refused((a) => (a.verdicts[2] = [-1, "new", null]));
    refused((a) => a.verdicts.push([0, "new", null]));
    refused((a) => (a.verdicts[0] = [0, "bogus", null]));
    refused((a) => (a.verdicts[0] = [0, "new", "nothex"]));
    refused((a) => (a.verdicts = "none"));
  });

  test("deletes: outside, an entry, duplicates, malformed", () => {
    refused((a) => (a.deletes = [["../escape", sha("x")]]));
    refused((a) => (a.deletes = [["/abs", sha("x")]]));
    refused((a) => (a.deletes = [["a.txt", sha("x")]])); // also an entry
    refused((a) => (a.deletes = [["a.txt/inner", sha("x")]])); // below an entry
    refused((a) => (a.deletes = [["d", sha("x")], ["d/x", sha("x")]])); // inside another delete
    refused((a) => (a.deletes = [["d/x", sha("x")], ["d/x", sha("x")]]));
    refused((a) => (a.deletes = [["d/x"]]));
    refused((a) => (a.deletes = [[".git/config", sha("x")]]));
    refused((a) => (a.deletes = "x"));
  });

  test("a delete above an entry is refused too, by whole segments", () => {
    const nested: Plan = { ...plan, entries: [{ path: "a/b", kind: "f", mode: 420, size: 1, sha256: sha("a") }] };
    const answer = { ...good(), verdicts: [[0, "new", null]], deletes: [["a", sha("x")]] };
    expect(() => checkPlanAnswer(answer, { ...ctx2, plan: nested })).toThrow(PlanAnswerError);
    expect(checkPlanAnswer({ ...answer, deletes: [["ab", sha("x")]] }, { ...ctx2, plan: nested }).deletes.length).toBe(1);
  });

  test("member, push, version, shape", () => {
    refused((a) => (a.member = "m2"));
    refused((a) => (a.pushId = "T".repeat(22)));
    refused((a) => (a.v = 2));
    refused((a) => delete a.projected);
    refused((a) => delete a.limits);
    refused((a) => (a.headSeq = -1));
    refused((a) => (a.dest = { kind: "socket" }));
    expect(() => checkPlanAnswer([], ctx2)).toThrow(PlanAnswerError);
    expect(() => checkPlanAnswer(null, ctx2)).toThrow(PlanAnswerError);
  });

  test("a roster head that is not in the caller's chain is roster-stale", () => {
    refused((a) => (a.rosterHead = { n: 99, hash: sha("future") }), "roster-stale");
    refused((a) => (a.rosterHead = { n: 57, hash: "bad" }));
  });
});

describe("projected size", () => {
  test("nothing is subtracted; the margin is 1.1", () => {
    expect(projectedWholeBytes(100, 50)).toBe(150);
    const limit = 512 * 1024 * 1024;
    expect(wholeFits(Math.floor(limit / 1.1), limit)).toBe(true);
    expect(wholeFits(Math.floor(limit / 1.1) + 10, limit)).toBe(false);
    expect(wholeFits(0, limit)).toBe(true);
    expect(wholeFits(limit, limit)).toBe(false);
  });
});

/** The id of a push key (fleet-crypto's key id of its public half). */
const pkId = (n: number): string => fleetKeyIdOf(Buffer.alloc(32, n).toString("base64"));

// ---- device scope -----------------------------------------------------------------------

/** The output of fleet code, made by the code of main before the scope existed, for the same fixed inputs: it must never change. */
describe("fleet output is byte-identical to what it was before the scope", () => {
  const seedKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 5)]), format: "der", type: "pkcs8" });
  const gctx: NamingContext = { secret: Buffer.alloc(32, 7), fleet: "acme", incarnation: "inc1" };
  const gPush = "Q".repeat(22);
  const gEpk = Buffer.alloc(32, 9).toString("base64url");

  test("chunk name, key and object", () => {
    const id = chunkIdentity(gctx, "raw", createHash("sha256").update("golden").digest());
    expect(id.objectId).toBe("2b4de1a3d553ce588427e3348f15aff9f8959f0625645e0244e145223add6845");
    expect(id.chunkKey.toString("hex")).toBe("2a0e3c21f0db85f3605ac3ea086468ecf2f87811330c4d8aafa40b97148cfdcb");
    expect(sha(encodeChunk(gctx, Buffer.from("golden chunk\n".repeat(20)), { compress: false }).object)).toBe("f94451bc68841edcf754af6dd087875cca71641bd21bbe90c5b30bda83adc2ee");
  });

  test("plan bytes, manifest signature message, signed manifest, answer signature message and signature", () => {
    const plan: Plan = { fleet: "acme", incarnation: "inc1", pushId: gPush, createdAt: 1_700_000_000_000, callerSpub: Buffer.alloc(32, 1).toString("base64url"), epk: gEpk, dest: "app", srcKind: "dir", delete: true, force: false, entries: [{ path: "a.txt", kind: "f", mode: 420, size: 3, sha256: sha("aaa") }], excluded: 2 };
    expect(sha(encodePlan(plan))).toBe("e25752534c1c0e08dabb678db481549dae52e3eb2c9fb5c073f1134d1a158342");
    expect(sha(manifestSigMessage("acme", "inc1", gPush, Buffer.from("m")))).toBe("1b1c27b56fcdd445e1d08c13f0cb1f3390b5c637fe1b3ca179386521bec18973");
    const chunk = encodeChunk(gctx, Buffer.from("golden chunk\n".repeat(20)), { compress: false });
    const plain = Buffer.from("golden chunk\n".repeat(20));
    const m: Manifest = {
      fleet: "acme",
      incarnation: "inc1",
      pushId: gPush,
      nonce: "N".repeat(22),
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_000_000_000 + 3_600_000,
      callerSpub: rawPublicKey(seedKey).toString("base64url"),
      rosterN: 57,
      rosterHash: sha("roster"),
      dest: "app",
      delete: false,
      force: false,
      chunks: [{ objectId: chunk.objectId, codec: chunk.codec, cipherSha256: chunk.cipherSha256, cipherLen: chunk.cipherLen, plainSha256: chunk.plainSha256, plainLen: chunk.plainLen, chunkKey: chunk.chunkKey.toString("base64url") }],
      entries: [{ path: "a.txt", kind: "f", mode: 420, size: plain.length, sha256: sha(plain), target: null, parts: [[0, 0, plain.length]], ifMatch: "" }],
      deletes: [],
      rootHash: "",
    };
    m.rootHash = computeRootHash(m);
    expect(sha(signManifest(seedKey, m))).toBe("85493d68acdfbffe63018057cecea13a9a3a69134ba8f63dc59c5d5dc5d9b664");
    // and the same with the fleet scope given whole
    const fleetScope: PushScope = { kind: "fleet", fleet: "acme", incarnation: "inc1" };
    expect(sha(signManifest(seedKey, m, fleetScope))).toBe("85493d68acdfbffe63018057cecea13a9a3a69134ba8f63dc59c5d5dc5d9b664");
    expect(openManifestDoc(signManifest(seedKey, m, fleetScope), fleetScope).manifest).toEqual(m);
    const binding = { fleet: "acme", incarnation: "inc1", pushId: gPush, op: "apply" as const, member: "m1", callNonce: "N".repeat(22) };
    expect(sha(answerSigMessage(binding, "published", 412, "{}"))).toBe("0a8455e39140b1ef9bec42b970410bdfec0d66cac5656d48bb411b661c4ff468");
    expect(sealAnswer(binding, gEpk, { v: 1, status: "published", seq: 412, code: null }, seedKey).agentSig).toBe("ye6bNRMvk_IDC6YJPqVjaidapX4tOpCTxe3cu1Sd_TEsclD2qu4KfgXkf4-soQbMrc614Cfc6oI_lw-LaHRHCw");
  });
});

describe("device scope: a fixed vector", () => {
  test("the signed device manifest for a fixed push key, caller key and chunk is byte-for-byte the same", () => {
    const seedKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 5)]), format: "der", type: "pkcs8" });
    const scope: PushScope = { kind: "device", deviceId: "anon-0123456789ab", keyId: "RMmU/hIkdXk=" };
    const dctx: NamingContext = { secret: Buffer.alloc(32, 7), scope };
    const plain = Buffer.from("golden chunk\n".repeat(20));
    const chunk = encodeChunk(dctx, plain, { compress: false });
    expect(chunk.objectId).toBe("cd95e8b26b69979fa3d38411a1e877025c0f8e66c588219c744c9e744c3b7e99");
    expect(sha(chunk.object)).toBe("e3d9867136103ec20ea9c2144777d1ce9e14a109b8a13873e99eeb979eae0ba8");
    const m: Manifest = {
      fleet: "anon-0123456789ab",
      incarnation: "RMmU/hIkdXk=",
      pushId: "Q".repeat(22),
      nonce: "N".repeat(22),
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_000_000_000 + 3_600_000,
      callerSpub: rawPublicKey(seedKey).toString("base64url"),
      rosterN: 0,
      rosterHash: ZERO_ROSTER_HASH,
      dest: "app",
      delete: false,
      force: false,
      chunks: [{ objectId: chunk.objectId, codec: chunk.codec, cipherSha256: chunk.cipherSha256, cipherLen: chunk.cipherLen, plainSha256: chunk.plainSha256, plainLen: chunk.plainLen, chunkKey: chunk.chunkKey.toString("base64url") }],
      entries: [{ path: "a.txt", kind: "f", mode: 420, size: plain.length, sha256: sha(plain), target: null, parts: [[0, 0, plain.length]], ifMatch: "" }],
      deletes: [],
      rootHash: "",
    };
    m.rootHash = computeRootHash(m);
    expect(sha(encodeManifest(m, scope))).toBe("651e7269455f25c3e7478d16accae9ac871b8020fb281b360286be3ce49f7da2");
    const doc = signManifest(seedKey, m, scope);
    expect(sha(doc)).toBe("92345b5fa83e251cb8718c60dddd885d1f0f09c2824dc049350dd6a184e9a31b");
    expect(openManifestDoc(doc, scope).manifest).toEqual(m);
  });
});

describe("device scope: plan and manifest", () => {
  const dev: PushScope = { kind: "device", deviceId: "anon-0123456789ab", keyId: pkId(4) };
  const fleetScope: PushScope = { kind: "fleet", fleet: "acme", incarnation: "inc1" };
  const devPlan: Plan = {
    fleet: "anon-0123456789ab",
    incarnation: dev.kind === "device" ? dev.keyId : "",
    pushId,
    createdAt: 1_700_000_000_000,
    callerSpub,
    epk,
    dest: "app",
    srcKind: "dir",
    delete: false,
    force: false,
    entries: [{ path: "a.txt", kind: "f", mode: 420, size: 1, sha256: sha("a") }],
    excluded: 0,
  };
  const fleetPlan: Plan = { ...devPlan, fleet: "acme", incarnation: "inc1" };
  const devBuild = (): Manifest => {
    const m = build({ fleet: devPlan.fleet, incarnation: devPlan.incarnation, rosterN: 0, rosterHash: ZERO_ROSTER_HASH }).manifest;
    m.rootHash = computeRootHash(m);
    return m;
  };
  const refusedDoc = (f: () => unknown, code: "bad-doc" | "bad-signature" = "bad-doc"): void => {
    try {
      f();
    } catch (e) {
      expect(e).toBeInstanceOf(FormatError);
      expect((e as FormatError).code).toBe(code);
      return;
    }
    throw new Error("expected a FormatError");
  };

  test("a device plan has its own tag and the device id and key id in slots 1 and 2, and round trips", () => {
    const bytes = encodePlan(devPlan, dev);
    const v = JSON.parse(bytes.toString());
    expect(v.slice(0, 4)).toEqual(["prime-push-dev-plan-v1", "anon-0123456789ab", devPlan.incarnation, pushId]);
    expect(v.length).toBe(12);
    expect(decodePlan(bytes, dev)).toEqual(devPlan);
    expect(encodePlan(decodePlan(bytes, dev), dev).equals(bytes)).toBe(true);
  });

  test("a device plan is bad-doc for the fleet decoder, and a fleet plan for the device decoder", () => {
    refusedDoc(() => decodePlan(encodePlan(devPlan, dev)));
    refusedDoc(() => decodePlan(encodePlan(devPlan, dev), fleetScope));
    refusedDoc(() => decodePlan(encodePlan(fleetPlan), dev));
    refusedDoc(() => decodePlan(encodePlan(fleetPlan, fleetScope), dev));
  });

  test("a plan for another device or key is refused when a scope is given", () => {
    const bytes = encodePlan(devPlan, dev);
    refusedDoc(() => decodePlan(bytes, { kind: "device", deviceId: "dev-2", keyId: devPlan.incarnation }));
    refusedDoc(() => decodePlan(bytes, { kind: "device", deviceId: "anon-0123456789ab", keyId: pkId(5) }));
  });

  test("a device plan's slots are a device id and a key id; the encoder writes only the scope's", () => {
    const mutate = (f: (v: any[]) => void): Buffer => {
      const v = JSON.parse(encodePlan(devPlan, dev).toString());
      f(v);
      return Buffer.from(JSON.stringify(v));
    };
    refusedDoc(() => decodePlan(mutate((v) => (v[1] = "bad id")), { kind: "device", deviceId: "bad id", keyId: devPlan.incarnation }));
    refusedDoc(() => decodePlan(mutate((v) => (v[2] = "short")), { kind: "device", deviceId: "anon-0123456789ab", keyId: "short" }));
    refusedDoc(() => encodePlan({ ...devPlan, fleet: "other" }, dev));
    refusedDoc(() => encodePlan(devPlan, { kind: "device", deviceId: "anon-0123456789ab", keyId: "A".repeat(22) }));
  });

  test("a device manifest: its own tag, a fixed roster slot, and a signed document that opens", () => {
    const m = devBuild();
    const bytes = encodeManifest(m, dev);
    const arr = JSON.parse(bytes.toString());
    expect(arr.slice(0, 4)).toEqual(["prime-push-dev-v1", "anon-0123456789ab", devPlan.incarnation, pushId]);
    expect(arr[8]).toEqual([0, "0".repeat(64)]);
    expect(decodeManifest(bytes, dev)).toEqual(m);
    const doc = signManifest(caller, m, dev);
    const opened = openManifestDoc(doc, dev);
    expect(opened.manifest).toEqual(m);
    expect(opened.manifestBytes.equals(bytes)).toBe(true);
  });

  test("the signature message is the device domain over device id, key id, push id and the manifest hash", () => {
    const bytes = encodeManifest(devBuild(), dev);
    const msg = manifestSigMessageFor(dev, pushId, bytes);
    expect(msg.subarray(0, msg.length - 32).toString()).toBe(`prime-push-dev-manifest-v1\nanon-0123456789ab\n${devPlan.incarnation}\n${pushId}\n`);
    expect(msg.subarray(msg.length - 32).toString("hex")).toBe(sha(bytes));
    expect(msg.equals(manifestSigMessage("anon-0123456789ab", devPlan.incarnation, pushId, bytes))).toBe(false);
  });

  test("a device manifest never opens as a fleet manifest, and the reverse", () => {
    const deviceDoc = signManifest(caller, devBuild(), dev);
    refusedDoc(() => openManifestDoc(deviceDoc));
    refusedDoc(() => openManifestDoc(deviceDoc, fleetScope));
    const fleetDoc = signManifest(caller, build().manifest);
    refusedDoc(() => openManifestDoc(fleetDoc, dev));
    refusedDoc(() => decodeManifest(encodeManifest(devBuild(), dev)));
    refusedDoc(() => decodeManifest(encodeManifest(build().manifest), dev));
  });

  test("a manifest signed for device X is refused for device Y and for key Z", () => {
    const doc = signManifest(caller, devBuild(), dev);
    refusedDoc(() => openManifestDoc(doc, { kind: "device", deviceId: "dev-2", keyId: devPlan.incarnation }));
    refusedDoc(() => openManifestDoc(doc, { kind: "device", deviceId: "anon-0123456789ab", keyId: pkId(5) }));
    // and a signature that is made for X, kept while the document is turned into one for Y, does not verify
    const turned = JSON.parse(doc.toString());
    turned[0][1] = "dev-2";
    refusedDoc(() => openManifestDoc(Buffer.from(JSON.stringify(turned)), { kind: "device", deviceId: "dev-2", keyId: devPlan.incarnation }), "bad-signature");
    const rekeyed = JSON.parse(doc.toString());
    rekeyed[0][2] = pkId(5);
    refusedDoc(() => openManifestDoc(Buffer.from(JSON.stringify(rekeyed)), { kind: "device", deviceId: "anon-0123456789ab", keyId: rekeyed[0][2] }), "bad-signature");
  });

  test("a device manifest signed in the fleet's signature domain does not verify", () => {
    const m = devBuild();
    const bytes = encodeManifest(m, dev);
    const sig = cryptoSign(null, manifestSigMessage(m.fleet, m.incarnation, m.pushId, bytes), caller);
    const doc = canonicalBytes([JSON.parse(bytes.toString()), sig.toString("base64url")]);
    refusedDoc(() => openManifestDoc(doc, dev), "bad-signature");
  });

  test("a fleet manifest signed in the device's signature domain does not verify", () => {
    const m = build().manifest;
    const bytes = encodeManifest(m);
    const sig = cryptoSign(null, manifestSigMessageFor({ kind: "device", deviceId: m.fleet, keyId: devPlan.incarnation }, m.pushId, bytes), caller);
    refusedDoc(() => openManifestDoc(canonicalBytes([JSON.parse(bytes.toString()), sig.toString("base64url")])), "bad-signature");
  });

  test("a device manifest has no roster: only [0, zeros] is accepted, by the encoder and by the decoder", () => {
    for (const bad of [{ rosterN: 1 }, { rosterHash: sha("roster") }]) {
      const m = { ...devBuild(), ...bad };
      refusedDoc(() => encodeManifest(m, dev));
      refusedDoc(() => signManifest(caller, m, dev));
    }
    for (const roster of [[57, sha("roster")], [0, sha("roster")], [1, ZERO_ROSTER_HASH], [0, "0".repeat(63)], [0, null], ["0", ZERO_ROSTER_HASH]]) {
      const v = JSON.parse(encodeManifest(devBuild(), dev).toString());
      v[8] = roster;
      refusedDoc(() => decodeManifest(Buffer.from(JSON.stringify(v)), dev));
    }
  });
});

describe("device scope: the plan answer", () => {
  const devId = "anon-0123456789ab";
  const plan: Plan = {
    fleet: devId,
    incarnation: pkId(4),
    pushId,
    createdAt: 1,
    callerSpub,
    epk,
    dest: "app",
    srcKind: "dir",
    delete: true,
    force: false,
    entries: [
      { path: "a.txt", kind: "f", mode: 420, size: 1, sha256: sha("a") },
      { path: "b.txt", kind: "f", mode: 420, size: 1, sha256: sha("b") },
      { path: "c.txt", kind: "f", mode: 420, size: 1, sha256: sha("c") },
    ],
    excluded: 0,
  };
  const good = (): Record<string, any> => ({
    v: 1,
    pushId,
    member: devId,
    status: "planned",
    code: null,
    seq: null,
    dest: { kind: "dir" },
    verdicts: [[0, "new", null], [1, "same", sha("b")], [2, "changed", sha("old c")]],
    deletes: [["old/x.js", sha("x")], ["old/y/z.js", sha("z")]],
    keptSecret: 2,
    held: 40,
    have: [["c-" + "a".repeat(64), 1000], ["d-" + "b".repeat(64), 20]],
    limits: { files: 20000, bytes: 536870912, fileBytes: 268435456, putBytes: 655360 },
    free: 5_000_000_000,
  });
  const check = (a: unknown) => checkDevicePlanAnswer(a, { plan, deviceId: devId });
  const refused = (mutate: (a: Record<string, any>) => void, why?: RegExp): void => {
    const a = good();
    mutate(a);
    try {
      check(a);
    } catch (e) {
      expect(e).toBeInstanceOf(PlanAnswerError);
      expect((e as PlanAnswerError).code).toBe("bad-plan-answer");
      if (why) expect((e as Error).message).toMatch(why);
      return;
    }
    throw new Error("expected the answer to be refused");
  };

  test("a good answer passes and is typed; free may be null and putBytes is optional", () => {
    const a = check(good());
    expect(a.held).toBe(40);
    expect(a.keptSecret).toBe(2);
    expect(a.have).toEqual([["c-" + "a".repeat(64), 1000], ["d-" + "b".repeat(64), 20]]);
    expect(a.deletes.length).toBe(2);
    expect(a.limits.putBytes).toBe(655360);
    const noFree = good();
    noFree.free = null;
    delete noFree.limits.putBytes;
    expect(check(noFree).free).toBeNull();
    expect("putBytes" in check(noFree).limits).toBe(false);
  });

  test("the device-only limits verdict, and a delete with no sha (too large to hash), are accepted", () => {
    const a = good();
    a.verdicts[1] = [1, "limits", null];
    a.deletes.push(["old/huge.bin", null]);
    const checked = check(a);
    expect(checked.verdicts[1]).toEqual([1, "limits", null]);
    expect(checked.deletes[2]).toEqual(["old/huge.bin", null]);
  });

  test("the verdicts a device never sends are refused: ignored and secret", () => {
    refused((a) => (a.verdicts[0] = [0, "ignored", null]), /unknown verdict/);
    refused((a) => (a.verdicts[0] = [0, "secret", null]), /unknown verdict/);
  });

  test("keptSecret is an integer and is always there", () => {
    refused((a) => delete a.keptSecret, /keptSecret/);
    refused((a) => (a.keptSecret = -1), /keptSecret/);
    refused((a) => (a.keptSecret = "2"), /keptSecret/);
  });

  test("a missing, extra, repeated or out-of-range verdict", () => {
    refused((a) => a.verdicts.pop(), /every entry/);
    refused((a) => a.verdicts.push([2, "new", null]), /every entry/);
    refused((a) => (a.verdicts[1][0] = 0), /repeated/);
    refused((a) => (a.verdicts[1][0] = 3), /out of range/);
    refused((a) => (a.verdicts[0][1] = "bogus"), /unknown verdict/);
  });

  test("a nested or repeated delete, and a delete that is, or is above or below, an entry", () => {
    refused((a) => (a.deletes = [["old", sha("o")], ["old/x.js", sha("x")]]), /inside another delete/);
    refused((a) => (a.deletes = [["old/x.js", sha("x")], ["old/x.js", sha("x")]]), /twice/);
    refused((a) => (a.deletes = [["a.txt", sha("a")]]), /pushed entries/);
    refused((a) => (a.deletes = [["a.txt/deeper", sha("a")]]), /pushed entries/);
    refused((a) => (a.deletes = [["../escape", sha("a")]]), /outside/);
    refused((a) => (a.deletes = [["/abs", sha("a")]]), /outside/);
    refused((a) => (a.deletes = [["x", "nothex"]]), /\[path, sha256\]/);
  });

  test("have holds at most one object per chunk and the two documents", () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => ["c-" + i.toString(16).padStart(64, "0"), 1]);
    const atLimit = good();
    atLimit.have = names(LIMITS.chunks + 2);
    expect(check(atLimit).have.length).toBe(LIMITS.chunks + 2);
    refused((a) => (a.have = names(LIMITS.chunks + 3)), /have/);
  });

  test("member, push, version, shape of held, have, limits and free", () => {
    refused((a) => (a.member = "dev-2"), /another device/);
    refused((a) => (a.pushId = "R".repeat(22)), /another push/);
    refused((a) => (a.v = 2));
    refused((a) => delete a.held);
    refused((a) => (a.held = -1));
    refused((a) => (a.have = [["x-" + "a".repeat(64), 1]]), /\[name, bytes\]/);
    refused((a) => (a.have = [["c-" + "a".repeat(64), 1], ["c-" + "a".repeat(64), 1]]), /twice/);
    refused((a) => (a.have = "none"));
    refused((a) => delete a.limits.fileBytes, /limits/);
    refused((a) => (a.limits.putBytes = "big"), /limits/);
    refused((a) => delete a.free, /free/);
    refused((a) => (a.free = 1.5), /free/);
    refused((a) => (a.dest = { kind: "link" }), /dest/);
    expect(() => check([])).toThrow(PlanAnswerError);
    expect(() => check(null)).toThrow(PlanAnswerError);
  });
});
