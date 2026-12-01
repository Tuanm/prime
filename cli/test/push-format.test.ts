import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { callSigMessage, rawPublicKey } from "../src/caller-key.ts";
import { decodeChunk, encodeChunk, type EncodedChunk, type NamingContext } from "../src/push/chunk.ts";
import {
  canonicalBytes,
  checkPlanAnswer,
  computeRootHash,
  decodeManifest,
  decodePlan,
  encodeManifest,
  encodePlan,
  FormatError,
  LIMITS,
  manifestSigMessage,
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
