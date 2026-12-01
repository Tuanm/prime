// What the fleet's object says of the key that signed a push request: who it is, whether the device that used it may, who cannot push.
import { describe, expect, test } from "bun:test";
import { callObject, rosterFleet, PUSH_CAPS, type Roster } from "./push-world";

const ask = (r: Roster, keyId: string, device: string, via: "device" | "fleet" = "device") => callObject(r.w, "/push-auth", device, "device", { keyId, via });

describe("the object's word on a push key", () => {
  test("a member's signing key is a member's, for the device that holds the place", async () => {
    const r = await rosterFleet();
    const got = await ask(r, r.keys.m2!.keyId, "m2");
    expect(got.status).toBe(200);
    expect(got.json).toMatchObject({ found: true, kind: "member", member: "m2", spub: r.keys.m2!.pub, viewer: false, deviceOk: true, paused: false, lacking: [] });
  });

  test("a member's key used by another device is found, and the device is not let", async () => {
    const r = await rosterFleet();
    expect((await ask(r, r.keys.m2!.keyId, "laptop")).json).toMatchObject({ found: true, kind: "member", deviceOk: false });
    // The fleet's own token names no device: it speaks for the fleet.
    expect((await ask(r, r.keys.m2!.keyId, "", "fleet")).json).toMatchObject({ found: true, deviceOk: true });
  });

  test("a caller key is a caller's, for the device that presented its claim and no other", async () => {
    const r = await rosterFleet();
    expect((await ask(r, r.keys.laptop!.keyId, "laptop")).json).toMatchObject({ found: true, kind: "caller", spub: r.keys.laptop!.pub, viewer: false, deviceOk: true });
    expect((await ask(r, r.keys.laptop!.keyId, "stranger")).json).toMatchObject({ found: true, kind: "caller", deviceOk: false });
  });

  test("a viewer's key is found as a viewer's", async () => {
    const r = await rosterFleet();
    expect((await ask(r, r.keys.v1!.keyId, "v1")).json).toMatchObject({ found: true, kind: "member", viewer: true });
  });

  test("a key the roster does not list is not found, and neither is one taken out of it", async () => {
    const r = await rosterFleet();
    expect((await ask(r, r.keys.rogue!.keyId, "laptop")).json.found).toBe(false);
    expect((await r.post(r.entry("caller-remove", { spub: r.keys.laptop!.pub }))) as number).toBe(200);
    expect((await ask(r, r.keys.laptop!.keyId, "laptop")).json.found).toBe(false);
  });

  test("a key that is no key's id is refused, and the operator's calls are not let in", async () => {
    const r = await rosterFleet();
    expect((await ask(r, "short", "laptop")).status).toBe(400);
    expect((await callObject(r.w, "/push-auth", "", "admin", { keyId: r.keys.m1!.keyId })).status).toBe(403);
  });

  test("the members that do not say push1 are named, a viewer's silence is not counted, and a pause is reported", async () => {
    const r = await rosterFleet();
    r.setCaps("m2", ["inline"]);
    r.setCaps("v1", []);
    expect((await ask(r, r.keys.m1!.keyId, "m1")).json.lacking).toEqual(["m2"]);
    r.setCaps("m2", PUSH_CAPS);
    expect((await ask(r, r.keys.m1!.keyId, "m1")).json.lacking).toEqual([]);
    expect((await callObject(r.w, "/meta", "operator", "admin", { disabled: true })).status).toBe(200);
    expect((await ask(r, r.keys.m1!.keyId, "m1")).json.paused).toBe(true);
  });

  test("a fleet with no signed roster knows no key", async () => {
    const r = await rosterFleet();
    r.w.data.delete("roster");
    expect((await ask(r, r.keys.m1!.keyId, "m1")).json.found).toBe(false);
  });
});
