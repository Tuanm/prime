// Mail addresses: what a recipient means, how an alias is derived and picked, which addresses a device may send to.
import { describe, expect, test } from "bun:test";
import {
  aliasKey,
  base32lower,
  deriveAlias,
  formatAddress,
  MAIL_RESERVED_ALIASES,
  parseRecipient,
  pickAlias,
  validSendAddress,
} from "../src/mail-address";

const DOMAIN = "mail.example.com";
const ALIAS = "ab3k7q2mzx";

describe("parseRecipient", () => {
  test("a bare alias", () => {
    expect(parseRecipient(`${ALIAS}@${DOMAIN}`, DOMAIN)).toEqual({ ok: true, alias: ALIAS, tag: "" });
  });
  test("case is folded and spaces are trimmed", () => {
    expect(parseRecipient(`  ${ALIAS.toUpperCase()}+GitHub@Mail.Example.COM `, DOMAIN)).toEqual({ ok: true, alias: ALIAS, tag: "github" });
  });
  test("the tag starts at the first plus and may hold another", () => {
    expect(parseRecipient(`${ALIAS}+a+b@${DOMAIN}`, DOMAIN)).toEqual({ ok: true, alias: ALIAS, tag: "a+b" });
  });
  test("a dotted tag", () => {
    expect(parseRecipient(`${ALIAS}+shop.receipts@${DOMAIN}`, DOMAIN)).toEqual({ ok: true, alias: ALIAS, tag: "shop.receipts" });
  });
  test("another domain is refused as the domain", () => {
    expect(parseRecipient(`${ALIAS}@other.example.com`, DOMAIN)).toEqual({ ok: false, reason: "domain" });
    // a subdomain is not the domain
    expect(parseRecipient(`${ALIAS}@x.${DOMAIN}`, DOMAIN)).toEqual({ ok: false, reason: "domain" });
  });
  test("a local part that is not an alias", () => {
    for (const bad of ["short", "abcdefghij1", "ab3k7q2mz!", "ab3k7q2mz", "ab3k7q2mzx0", ""]) {
      expect(parseRecipient(`${bad}@${DOMAIN}`, DOMAIN).ok).toBe(false);
    }
    // 0, 1, 8 and 9 are not base32
    expect(parseRecipient(`ab3k7q2mz1@${DOMAIN}`, DOMAIN).ok).toBe(false);
  });
  test("quoted local parts and long ones", () => {
    expect(parseRecipient(`"${ALIAS}"@${DOMAIN}`, DOMAIN).ok).toBe(false);
    expect(parseRecipient(`${ALIAS}+${"a".repeat(60)}@${DOMAIN}`, DOMAIN).ok).toBe(false);
    // 10 + 1 + 53 = 64 is the longest
    expect(parseRecipient(`${ALIAS}+${"a".repeat(53)}@${DOMAIN}`, DOMAIN).ok).toBe(true);
    expect(parseRecipient(`${ALIAS}+${"a".repeat(54)}@${DOMAIN}`, DOMAIN).ok).toBe(false);
  });
  test("a tag with characters outside atext, or an empty one", () => {
    expect(parseRecipient(`${ALIAS}+a b@${DOMAIN}`, DOMAIN).ok).toBe(false);
    expect(parseRecipient(`${ALIAS}+a,b@${DOMAIN}`, DOMAIN).ok).toBe(false);
    expect(parseRecipient(`${ALIAS}+@${DOMAIN}`, DOMAIN).ok).toBe(false);
  });
  test("no @, or nothing around it", () => {
    for (const bad of ["", "nobody", "@" + DOMAIN, ALIAS + "@"]) expect(parseRecipient(bad, DOMAIN).ok).toBe(false);
  });
  test("the last @ separates the domain", () => {
    expect(parseRecipient(`${ALIAS}@x@${DOMAIN}`, DOMAIN).ok).toBe(false);
  });
});

describe("formatAddress", () => {
  test("with and without a tag, in lowercase", () => {
    expect(formatAddress(ALIAS, "Mail.Example.com")).toBe(`${ALIAS}@mail.example.com`);
    expect(formatAddress(ALIAS, DOMAIN, "ci")).toBe(`${ALIAS}+ci@${DOMAIN}`);
  });
});

describe("base32lower", () => {
  test("RFC 4648 vectors, lowercase and unpadded", () => {
    const enc = (s: string) => base32lower(new TextEncoder().encode(s));
    expect(enc("")).toBe("");
    expect(enc("f")).toBe("my");
    expect(enc("fo")).toBe("mzxq");
    expect(enc("foo")).toBe("mzxw6");
    expect(enc("foob")).toBe("mzxw6yq");
    expect(enc("fooba")).toBe("mzxw6ytb");
    expect(enc("foobar")).toBe("mzxw6ytboi");
  });
});

describe("alias derivation", () => {
  const key = new TextEncoder().encode("fixed-test-key-0123456789abcdef");

  test("ten characters of the alphabet, the same every time", async () => {
    const a = await deriveAlias(key, "acme-box", 0);
    expect(a).toMatch(/^[a-z2-7]{10}$/);
    expect(await deriveAlias(key, "acme-box", 0)).toBe(a);
  });
  test("a fixed vector", async () => {
    // Pinned (checked against an independent HMAC-SHA256 and base32): a change here would change every alias a deployment derives from now on.
    expect(await deriveAlias(key, "acme-box", 0)).toBe("jur5yeo5vh");
  });
  test("the device, the counter and the key each change it", async () => {
    const a = await deriveAlias(key, "acme-box", 0);
    expect(await deriveAlias(key, "acme-box", 1)).not.toBe(a);
    expect(await deriveAlias(key, "acme-other", 0)).not.toBe(a);
    expect(await deriveAlias(new TextEncoder().encode("another-key-0123456789abcdef"), "acme-box", 0)).not.toBe(a);
  });
  test("the id does not appear in the alias", async () => {
    expect(await deriveAlias(key, "anon-0123456789abcdef", 0)).not.toContain("0123");
  });
  test("pickAlias takes the first free candidate", async () => {
    const first = await deriveAlias(key, "acme-box", 0);
    const second = await deriveAlias(key, "acme-box", 1);
    const third = await deriveAlias(key, "acme-box", 2);
    expect(await pickAlias(key, "acme-box", () => false)).toBe(first);
    expect(await pickAlias(key, "acme-box", (a) => a === first)).toBe(second);
    expect(await pickAlias(key, "acme-box", (a) => a === first || a === second)).toBe(third);
  });
  test("pickAlias gives up rather than loop for ever", async () => {
    await expect(pickAlias(key, "acme-box", () => true)).rejects.toThrow("no free mail alias");
  });
  test("reserved names are never picked", async () => {
    // postmaster is ten characters of the alphabet: a derivation that landed on it must move on
    expect(MAIL_RESERVED_ALIASES.has("postmaster")).toBe(true);
    const picked = await pickAlias(key, "acme-box", () => false);
    expect(MAIL_RESERVED_ALIASES.has(picked)).toBe(false);
  });
});

describe("aliasKey", () => {
  test("MAIL_ALIAS_KEY when set", async () => {
    const own = await aliasKey({ MAIL_ALIAS_KEY: "an-own-alias-key-0123456789", TOKEN_PEPPER: "p".repeat(40) });
    expect(own).toEqual(new TextEncoder().encode("an-own-alias-key-0123456789"));
  });
  test("derived from the pepper otherwise, and differing with it", async () => {
    const a = await aliasKey({ TOKEN_PEPPER: "a".repeat(40) });
    const b = await aliasKey({ TOKEN_PEPPER: "b".repeat(40) });
    expect(a).not.toBeNull();
    expect(a).not.toEqual(b);
    // not the pepper itself
    expect(a).not.toEqual(new TextEncoder().encode("a".repeat(40)));
  });
  test("neither: null; a short key or pepper does not count", async () => {
    expect(await aliasKey({})).toBeNull();
    expect(await aliasKey({ MAIL_ALIAS_KEY: "short", TOKEN_PEPPER: "short" })).toBeNull();
  });
});

describe("validSendAddress", () => {
  test("plain addresses, lowercased", () => {
    expect(validSendAddress("Someone@Example.COM")).toBe("someone@example.com");
    expect(validSendAddress("a.b+tag@sub.example.co.uk")).toBe("a.b+tag@sub.example.co.uk");
  });
  test("anything that could add a header or a recipient is refused", () => {
    for (const bad of [
      "a@example.com\r\nBcc: x@example.com",
      "a@example.com\nx",
      "a b@example.com",
      "Name <a@example.com>",
      "a@example.com, b@example.com",
      "a@example.com;b@example.com",
      '"quoted"@example.com',
      "a(comment)@example.com",
      "a@exa mple.com",
      "a@[127.0.0.1]",
      "a@localhost",
      "a@example..com",
      "a@-example.com",
      "a@example.123",
      ".a@example.com",
      "a.@example.com",
      "a..b@example.com",
      "@example.com",
      "a@",
      "",
      "a@" + "x".repeat(300) + ".com",
    ]) {
      expect(validSendAddress(bad)).toBeNull();
    }
  });
  test("not a string", () => {
    for (const bad of [null, undefined, 3, {}, ["a@example.com"]]) expect(validSendAddress(bad)).toBeNull();
  });
});
