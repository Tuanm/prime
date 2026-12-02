// End to end, against a real local worker: the operator's roll-call on a paused fleet.
//
// The unit tests drive the fleet object, the registry and the Worker's routes with stand-ins for each other. What they cannot
// show is the wiring the runtime owns: the real entry (index.ts), the real registry object and the real fleet object talking to
// each other. This runs a roll-call through all three, and checks that a member's keys are noted while it is open.

import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { port } from "./ports";
import { openTunnel } from "./tunnel";

const ROOT = import.meta.dir + "/..";
const WRANGLER = ROOT + "/node_modules/.bin/wrangler";
const PORT = port(8846);
const OPERATOR = "e2e-operator-token-0123456789abcdef";
const BASE = "http://127.0.0.1:" + PORT;
const PUBKEY = "A".repeat(43) + "=";
const SPUB = "s".repeat(43);

let pass = 0;
let fail = 0;
const failures: string[] = [];
function check(name: string, cond: unknown, detail = ""): void {
  if (cond) {
    pass++;
    console.log("PASS " + name);
  } else {
    fail++;
    failures.push(name + (detail ? ": " + detail : ""));
    console.log("FAIL " + name + (detail ? ": " + detail : ""));
  }
}

async function startWorker(): Promise<{ stop: () => void; log: () => string }> {
  rmSync(ROOT + "/.wrangler/state-" + PORT, { recursive: true, force: true });
  const proc = spawn(
    "node",
    [WRANGLER, "dev", "--local", "-c", ROOT + "/wrangler.dev.toml", "--port", String(PORT), "--ip", "127.0.0.1",
      "--persist-to", ROOT + "/.wrangler/state-" + PORT, "--var", "RATE_LIMIT_MAX:100000", "--var", "FLEET_OPERATOR_TOKEN:" + OPERATOR],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  const log: string[] = [];
  const keep = (c: Buffer) => {
    log.push(c.toString());
    while (log.length > 200) log.shift();
  };
  proc.stdout?.on("data", keep);
  proc.stderr?.on("data", keep);
  for (let i = 0; i < 1200; i++) {
    try {
      const r = await fetch(BASE + "/admin/api/devices");
      if (r.status < 500) return { stop: () => proc.kill(), log: () => log.join("") };
    } catch {}
    await Bun.sleep(250);
  }
  proc.kill();
  throw new Error("wrangler did not become ready\n" + log.join("").slice(-1200));
}

const JSON_HEADERS = { "content-type": "application/json" };
const operator = async (path: string, body: unknown = {}, method = "POST"): Promise<{ status: number; json: any }> => {
  const r = await fetch(BASE + path, { method, headers: { ...JSON_HEADERS, authorization: "Bearer " + OPERATOR }, body: method === "GET" ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const member = async (path: string, device: string, token: string, body: unknown = {}) => {
  const r = await fetch(BASE + path, { method: "POST", headers: { ...JSON_HEADERS, "x-prime-device": device, "x-device-token": token }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as any, headers: r.headers };
};

const worker = await startWorker();
try {
  for (const [id, token] of [["dev-a", "token-a-1234"], ["dev-b", "token-b-1234"]]) await operator("/admin/api/devices", { deviceId: id, token });
  // The members hold the tunnels their spaces would: the lease is only for a member that is connected.
  await openTunnel(BASE, "dev-a", "token-a-1234");
  await openTunnel(BASE, "dev-b", "token-b-1234");
  check("the fleet is made", (await operator("/admin/api/fleets/rc")).status === 200);
  for (const [id, token] of [["dev-a", "token-a-1234"], ["dev-b", "token-b-1234"]]) {
    const inv = await operator("/admin/api/fleets/rc/invite");
    await member("/fleets/rc/join", id, token, { code: inv.json.code, label: id, pubkey: PUBKEY });
    await operator("/admin/api/fleets/rc/approve", { deviceId: id });
  }
  const keyOf = async (id: string) => ((await operator("/fleets/rc/members", undefined, "GET")).json.members as any[]).find((m) => m.deviceId === id);
  // The members listen, as a running agent does: the roll-call hangs up on them.
  const sockets = ["dev-a", "dev-b"].map((id) => {
    const token = id === "dev-a" ? "token-a-1234" : "token-b-1234";
    const sock = new WebSocket(BASE.replace(/^http/i, "ws") + "/fleets/rc/events", { headers: { "x-prime-device": id, "x-device-token": token } } as never);
    const seen = { texts: [] as string[], closed: false };
    sock.addEventListener("message", (e) => seen.texts.push(String(e.data)));
    sock.addEventListener("close", () => (seen.closed = true));
    return seen;
  });
  await Bun.sleep(1500);
  check("no member has a signing key yet", (await keyOf("dev-b")).spub === undefined);

  // Not paused: no roll-call.
  const early = await operator("/fleets/rc/roll-call");
  check("a roll-call on a fleet that is not paused is a 409", early.status === 409, early.status + " " + JSON.stringify(early.json));

  check("the operator pauses the fleet", (await operator("/admin/api/fleets/rc/meta", { disabled: true })).status === 200);
  const outside = await member("/fleets/rc/bootstrap", "dev-b", "token-b-1234", { pubkey: PUBKEY, spub: SPUB, caps: ["chunks"] });
  check("outside a window a member is told the fleet is paused, and its key is not noted", outside.status === 409 && outside.json.paused === true && (await keyOf("dev-b")).spub === undefined, JSON.stringify(outside.json));

  const opened = await operator("/fleets/rc/roll-call");
  check("the operator opens a roll-call", opened.status === 200 && typeof opened.json.until === "number" && opened.json.until > Date.now(), opened.status + " " + JSON.stringify(opened.json));
  await Bun.sleep(500);
  check("the sockets were hung up on, with a bye and not a resumed", sockets.every((x) => x.texts.some((t) => t.includes('"bye"')) && !x.texts.some((t) => t.includes("resumed"))), JSON.stringify(sockets));
  const again = await operator("/fleets/rc/roll-call");
  check("a second one within a minute is a 429", again.status === 429 && again.json.code === "roll-call-too-soon", again.status + " " + JSON.stringify(again.json));

  const inside = await member("/fleets/rc/bootstrap", "dev-b", "token-b-1234", { pubkey: PUBKEY, spub: SPUB, caps: ["chunks"] });
  check("inside the window the member is still told the fleet is paused", inside.status === 409 && inside.json.paused === true, inside.status + " " + JSON.stringify(inside.json));
  const noted = await keyOf("dev-b");
  check("...and its key and caps are noted", noted.spub === SPUB && typeof noted.spubAt === "number" && JSON.stringify(noted.caps) === JSON.stringify(["chunks"]), JSON.stringify(noted));

  const resumed = await operator("/admin/api/fleets/rc/meta", { disabled: false });
  check("the operator resumes the fleet", resumed.status === 200);
  await operator("/admin/api/fleets/rc/meta", { disabled: true });
  const afterPause = await member("/fleets/rc/bootstrap", "dev-a", "token-a-1234", { pubkey: PUBKEY, spub: SPUB.replace("s", "u"), caps: ["chunks"] });
  check("a window does not outlive the pause it was opened in", afterPause.status === 409 && (await keyOf("dev-a")).spub === undefined, JSON.stringify(await keyOf("dev-a")));
  await operator("/admin/api/fleets/rc", {}, "DELETE");
} catch (e) {
  fail++;
  failures.push("the run threw: " + String(e));
  console.log("FAIL the run threw: " + String(e));
} finally {
  if (fail > 0) console.log("--- worker log ---\n" + worker.log().slice(-3000));
  worker.stop();
}

console.log("\n" + pass + " passed, " + fail + " failed");
if (fail > 0) {
  for (const f of failures) console.log("  " + f);
  process.exit(1);
}
process.exit(0);
