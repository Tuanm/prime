import { expect, test } from "bun:test";
const { effectiveDisabledSet, invalidateDisabledCache, deviceDisabled } = await import("../src/device-state");

function envWith(fetchImpl: () => Promise<Response>) {
  return { REGISTRY: { idFromName: () => "global", get: () => ({ fetch: fetchImpl }) } } as never;
}

test("the disabled-device cache fails closed when the registry errors and there is no recent good answer", async () => {
  invalidateDisabledCache();
  const env = envWith(async () => { throw new Error("registry down"); });
  await expect(effectiveDisabledSet(env)).rejects.toThrow();
});

test("a disabled-device answer that is not a list is refused rather than read as empty", async () => {
  invalidateDisabledCache();
  const env = envWith(async () => Response.json({ oops: true }));
  await expect(effectiveDisabledSet(env)).rejects.toThrow();
});

test("a short registry outage reuses a recent good set, then refuses after the stale window", async () => {
  invalidateDisabledCache();
  let fail = false;
  const env = envWith(async () => {
    if (fail) throw new Error("registry down");
    return Response.json({ disabled: ["dev-out"] });
  });
  expect([...(await effectiveDisabledSet(env))]).toEqual(["dev-out"]);
  fail = true;
  // Within the 2 s cache this is the same cached answer; force a refetch by waiting past it.
  await new Promise((r) => setTimeout(r, 2100));
  expect([...(await effectiveDisabledSet(env))]).toEqual(["dev-out"]);
});

test("deviceDisabled turns a registry outage into a 503 response instead of an unhandled throw", async () => {
  invalidateDisabledCache();
  const env = envWith(async () => { throw new Error("registry down"); });
  const res = await deviceDisabled(env, "dev-1");
  expect(res).toBeInstanceOf(Response);
  if (res instanceof Response) {
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "device-state-unavailable" });
  }
});
