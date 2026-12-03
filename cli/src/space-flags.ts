// The flags `prime spaces create` accepts.

import { flag, type FlagSpec } from "./args.ts";

/** What `prime spaces create` is parsed with (its usage lines are checked against this by test/documented-flags.test.ts). */
/** Credentials are left out of --json output unless this is given. */
export const SHOW_SECRETS_FLAG: FlagSpec = flag("show-secrets", "boolean", "With --json, include tokens and the connect URL (redacted as *** by default)");

export const SPACE_CREATE_FLAGS: FlagSpec[] = [
  SHOW_SECRETS_FLAG,
  flag("name", "string", "Space name (default: a generated device id)", { placeholder: "<name>" }),
  flag("persistent", "boolean", "Keep the state across stop/start"),
  flag("ephemeral", "boolean", "Discard the state on stop (default)"),
  flag("image", "string", "Image: slim (no git, python3, bun), full (default: the space image published with this release, by digest) or an image reference", { placeholder: "<slim|full|image>" }),
  flag("wait-online", "boolean", "With --expose, wait (up to 8 s) for the tunnel to come up before returning, as 'online' in the output"),
  flag("cpus", "number", "CPUs for the container (default 2)", { placeholder: "<n>" }),
  flag("setup", "string", "Run this script inside the space once it is up", { placeholder: "<file>" }),
  flag("memory", "string", "Memory limit, e.g. 4g (default 4g)", { placeholder: "<size>" }),
  flag("offline", "boolean", "No network access (Apple internal network or podman internal)"),
  flag("vault", "string", "Company whose values/secrets/codes the run tool may use; repeatable", { placeholder: "<company>", repeatable: true }),
  flag("vault-all", "boolean", "Assign every vault company to the space"),
  flag("vault-kind", "string", "Limit --vault to values, secrets or codes (repeatable)", { placeholder: "<kind>", repeatable: true }),
  flag("trusted", "boolean", "Allow secrets/codes into this space (only for trusted clients)"),
  flag("expose", "boolean", "Publish the space through the gateway as an anonymous device"),
  flag("fleet", "string", "Put the space in this fleet; it joins and takes its place", { placeholder: "<fleet-id>" }),
  flag("code", "string", "Invite code, when joining a fleet that already exists (- reads it at a prompt that does not echo; a code names its fleet, so --fleet may be left out)", { placeholder: "<code>" }),
  flag("no-enrol", "boolean", "A space in a fleet: do not let this machine's own caller key call it (the callers file is left to the operator)"),
  flag("no-service", "boolean", "A space in a fleet: do not install the fleet agent as a login service (PRIME_FLEET_AGENT_SERVICE=0 and defaults.fleet_agent_service: false say the same)"),
  flag("sso", "boolean", "For a machine that holds the fleet's owner key and joins its own space: sign in through Cloudflare Access (the default at a terminal)"),
  flag("no-sso", "boolean", "Use the operator token of the environment instead of signing in"),
  flag("gateway", "string", "Gateway for --expose (default: saved default or the managed gateway)", { placeholder: "<url>" }),
  flag("gateway-token", "string", "Gateway credential for --expose, only if the gateway needs one", { placeholder: "<token>" }),
  flag("allow-no-limits", "boolean", "Start even if cpu/memory limits cannot be enforced"),
  flag("runtime", "string", "Runtime: apple|podman|docker", { placeholder: "<runtime>" }),
  flag("allow-rootful", "boolean", "Permit rootful docker (not recommended)"),
];
