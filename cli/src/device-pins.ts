// The device keys this machine has seen answer: the first reply signature from a device pins its key
// (trust on first use), and a different key later is refused. A device that signs its replies lets
// the caller tell that the device, and not the gateway relaying for it, produced the answer. The pinned
// key can be compared out of band with the one the device shows (`prime devices callers`).

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import { withDirLockSync } from "./dir-lock.ts";
import { keyIdOf } from "./caller-key.ts";
import { besideConfig } from "./config.ts";

/**
 * The pins file: PRIME_DEVICE_KEYS, else device-keys.json beside the config file (`--config`, PRIME_CONFIG), so a scratch config keeps its pins to itself.
 * The default config is ~/.prime/config.yaml, so there the file is ~/.prime/device-keys.json as it always was; pins that were kept there for a config
 * elsewhere are copied over once (see `besideConfig`), so no device is pinned afresh.
 */
export function devicePinsPath(): string {
  const override = process.env.PRIME_DEVICE_KEYS;
  if (override && override.trim().length > 0) return override.trim();
  return besideConfig("device-keys.json");
}

/** `unexpected`: a key was named for the device with `--expect-key` (`expectDeviceKey`), and this is not it: nothing is pinned. */
export type PinVerdict = "pinned" | "same" | "changed" | "unexpected";

/** The pins file cannot be read as pins. It is left as it is: replacing it would forget every other device's key. */
export class PinsFileError extends Error {}

function readPins(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new PinsFileError(`${path} is not valid JSON; fix or delete it (device keys are not pinned until then)`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PinsFileError(`${path} does not hold an object of pinned device keys; fix or delete it`);
  }
  const pins: Record<string, string> = {};
  for (const [name, key] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof key !== "string") throw new PinsFileError(`${path} has a pin for ${name} that is not a key; fix or delete it`);
    pins[name] = key;
  }
  return pins;
}

const pinName = (gateway: string, deviceId: string) => `${deviceId}@${gateway}`;
/** The key id a device is to answer with the first time, named by `connect --expect-key`. A device id never holds a `#`, so no pin has this name; an older build leaves the entry where it is. */
const expectName = (gateway: string, deviceId: string) => `${pinName(gateway, deviceId)}#expect`;

const REPLY_KEY_ID = /^[A-Za-z0-9_-]{22}$/;

/** The pinned key of a device (raw, base64), if there is one. Throws PinsFileError when the file is damaged. */
export function pinnedDeviceKey(gateway: string, deviceId: string, path: string = devicePinsPath()): string | undefined {
  return readPins(path)[pinName(gateway, deviceId)];
}

function updatePins<T>(path: string, change: (pins: Record<string, string>) => { pins?: Record<string, string>; result: T }): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Read again under the lock, so two prime processes keep each other's pins.
  return withDirLockSync(
    `${path}.lock`,
    () => {
      const { pins, result } = change(readPins(path));
      if (pins) writeFileAtomic(path, JSON.stringify(pins, null, 2) + "\n", 0o600, { durable: true });
      return result;
    },
    { waitMs: 10_000, staleMs: 60_000 },
  );
}

/**
 * Pin the key a device signed with if it has none yet; say whether it is the key already pinned. When a key id was named for the device
 * (`expectDeviceKey`) and none is pinned, only the key with that id is pinned (and the name is used up); another is refused, as `unexpected`.
 */
export function checkDeviceKey(gateway: string, deviceId: string, pub: Buffer, path: string = devicePinsPath()): PinVerdict {
  const name = pinName(gateway, deviceId);
  const expected = expectName(gateway, deviceId);
  const given = pub.toString("base64");
  return updatePins(path, (pins) => {
    const known = pins[name];
    if (known === undefined) {
      const want = pins[expected];
      if (want === undefined) return { pins: { ...pins, [name]: given }, result: "pinned" as PinVerdict };
      if (keyIdOf(pub) !== want) return { result: "unexpected" as PinVerdict };
      const { [expected]: _used, ...rest } = pins;
      return { pins: { ...rest, [name]: given }, result: "pinned" as PinVerdict };
    }
    return { result: (known === given ? "same" : "changed") as PinVerdict };
  });
}

export type ExpectVerdict =
  /** Named: the device's first reply is pinned only if its key has this id. */
  | { status: "set" }
  /** The key pinned already has this id: nothing to do. */
  | { status: "already-pinned" }
  /** Another key is pinned: nothing was written. */
  | { status: "key-mismatch"; pinnedKeyId: string };

/**
 * Name the reply key id (22 characters of base64url) the device must answer with, so that this machine pins it without trusting the first key it
 * sees. Decided and written under the pins lock, before anything else of `connect` is saved.
 */
export function expectDeviceKey(gateway: string, deviceId: string, keyId: string, path: string = devicePinsPath()): ExpectVerdict {
  if (!REPLY_KEY_ID.test(keyId)) throw new PinsFileError(`"${keyId}" is not a key id: it is 22 characters of letters, digits, - and _ (prime devices callers --space <name> shows it)`);
  const name = pinName(gateway, deviceId);
  const expected = expectName(gateway, deviceId);
  return updatePins(path, (pins) => {
    const known = pins[name];
    if (known !== undefined) {
      const have = keyIdOf(Buffer.from(known, "base64"));
      return { result: (have === keyId ? { status: "already-pinned" } : { status: "key-mismatch", pinnedKeyId: have }) as ExpectVerdict };
    }
    if (pins[expected] === keyId) return { result: { status: "set" } as ExpectVerdict };
    return { pins: { ...pins, [expected]: keyId }, result: { status: "set" } as ExpectVerdict };
  });
}

/** The key id named for a device that is not pinned yet. */
export function expectedDeviceKey(gateway: string, deviceId: string, path: string = devicePinsPath()): string | undefined {
  return readPins(path)[expectName(gateway, deviceId)];
}

/** Stop trusting what was pinned for a device (it will be pinned again at its next signed reply), and the key id named for it. */
export function forgetDeviceKey(gateway: string, deviceId: string, path: string = devicePinsPath()): boolean {
  const name = pinName(gateway, deviceId);
  const expected = expectName(gateway, deviceId);
  return updatePins(path, (pins) => {
    if (!(name in pins) && !(expected in pins)) return { result: false };
    const { [name]: _gone, [expected]: _named, ...rest } = pins;
    return { pins: rest, result: true };
  });
}

export function deviceKeyLabel(pub: Buffer): string {
  return keyIdOf(pub);
}
