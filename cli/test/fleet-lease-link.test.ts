// The agent when the fleet says its link to the gateway is down: it holds no lease, publishes nothing, and asks again soon.
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyTestTimeout } from "./setup";
import { finish, world, baseline } from "./helpers/fleet-replica-world";

applyTestTimeout();

describe("a primary whose link to the gateway goes down", () => {
  test("loses the place, publishes nothing, asks again soon, and is primary again once the link is back", async () => {
    const w = await world();
    try {
      const s = await baseline(w, "r1");
      w.gateway.primary = "";
      s.loop.claim = true;
      await s.round();
      expect(s.loop.primary).toBe(true);
      const head = w.gateway.head!.seq;

      // The fleet says the link is down (the agent still reaches the gateway by HTTP; the space's own tunnel is what is gone).
      w.gateway.linkDown.add("r1");
      s.loop.lastBootstrap = 0;
      s.loop.dirty = true;
      writeFileSync(join(s.paths.work, "late.txt"), "written while the place was lost\n");
      await s.round();
      expect(s.loop.primary).toBe(false);
      expect(s.loop.linkDown).toBe(true);
      expect(s.loop.claim).toBe(true);
      expect(s.loop.claimAt).toBeGreaterThan(Date.now());
      expect(s.loop.claimAt).toBeLessThanOrEqual(Date.now() + 6_000);
      expect(w.gateway.head!.seq).toBe(head);
      // Rounds that follow, while it is still down, publish nothing either.
      s.loop.claimAt = Date.now() - 1;
      await s.round();
      expect(s.loop.primary).toBe(false);
      expect(w.gateway.head!.seq).toBe(head);

      // The link is back: the next ask is given the place.
      w.gateway.linkDown.delete("r1");
      s.loop.claimAt = Date.now() - 1;
      await s.round();
      expect(s.loop.primary).toBe(true);
      expect(s.loop.linkDown).toBe(false);
    } finally {
      finish(w);
    }
  });

  test("a member that never had the place and whose link is down is not primary and keeps asking", async () => {
    const w = await world();
    try {
      const s = await baseline(w, "r2");
      w.gateway.primary = "";
      w.gateway.linkDown.add("r2");
      s.loop.claim = true;
      s.loop.claimAt = Date.now() - 1;
      await s.round();
      expect(s.loop.primary).toBe(false);
      expect(s.loop.linkDown).toBe(true);
      expect(s.loop.claim).toBe(true);
      expect(w.gateway.primary).toBe("");
    } finally {
      finish(w);
    }
  });
});
