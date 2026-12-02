// The flags each `prime fleets <subcommand>` accepts.

import { flag, type FlagSpec } from "./args.ts";

const FLEET_FLAGS: FlagSpec[] = [
  flag("gateway", "string", "Gateway origin", { placeholder: "<url>" }),
  flag("operator-token", "string", "The gateway's fleet operator credential (FLEET_OPERATOR_TOKEN), for running fleets as the operator; not the gateway token. A value on the command line is deprecated (it stays in the shell's history): use - to read it from stdin, or PRIME_FLEET_OPERATOR_TOKEN", { placeholder: "<token>" }),
  flag("gateway-token", "string", "Not used by fleet commands any more (the gateway token does not run fleets): see --operator-token", { placeholder: "<token>" }),
  flag("device", "string", "Device id this call speaks as", { placeholder: "<id>" }),
  flag("token", "string", "Device token (X-Device-Token)", { placeholder: "<token>" }),
  flag("space", "string", "Take the device credentials from this space", { placeholder: "<name>" }),
  flag("timeout", "number", "Per-request timeout in milliseconds", { placeholder: "<ms>" }),
  flag("sso", "boolean", "Speak as yourself: sign in through Cloudflare Access (cloudflared) instead of using the operator token (the default at a terminal for the operator's commands; PRIME_FLEET_SSO=1 does it always)"),
  flag("no-sso", "boolean", "Use the operator token of the environment (PRIME_FLEET_OPERATOR_TOKEN) at a terminal too, instead of signing in"),
];

const FLEET_LOG_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  flag("after", "number", "Entries after this number", { placeholder: "<n>" }),
  flag("limit", "number", "At most this many entries (the gateway's page is 500)", { placeholder: "<n>" }),
  flag("tail", "number", "The newest entries (default 50)", { placeholder: "<n>" }),
  flag("all", "boolean", "Every entry the gateway holds, page by page"),
];

const FLEET_PUSH_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  flag("delete", "boolean", "Mirror: remove the tracked files under <dest> that the source does not have (a directory source only)"),
  flag("dry-run", "boolean", "Show what would change and change nothing"),
  flag("exclude", "string", "Leave out the paths that match this glob (a glob without a slash matches at any depth)", { placeholder: "<glob>", repeatable: true }),
  flag("allow-secret", "string", "Send a file that looks like a secret, if its path matches this glob", { placeholder: "<glob>", repeatable: true }),
  flag("force", "boolean", "Overwrite files that changed on the fleet since the plan, and replace a directory with a file"),
  flag("resume", "string", "Carry on with a push that was cut short (its id is printed to stderr when a push starts, and again when one is cut short)", { placeholder: "<pushId>" }),
  flag("abort", "string", "Give up a push that was cut short, and forget what was sent for it", { placeholder: "<pushId>" }),
  flag("clear", "string", "On the host of a held member: run the held push's rollback again, with all its checks (no source or destination)", { placeholder: "<pushId>" }),
  flag("discard", "boolean", "With --clear: remove only the journal and keep the backups (their directory is printed)"),
];

/** The owner key of a fleet's signed roster: where this machine keeps it. */
const OWNER_KEY_FLAG = flag("owner-key", "string", "The file holding the fleet's owner key (default: PRIME_FLEET_OWNER_KEY, or ~/.prime/fleet-owner/)", { placeholder: "<file>" });

const WITNESS_FLAG = flag("witness", "string", "The witness's address, an https URL (or PRIME_FLEET_WITNESS): the owner key is registered there, and an invite names it for the joiner", { placeholder: "<url>" });

const FLEET_CREATE_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  OWNER_KEY_FLAG,
  WITNESS_FLAG,
  flag("no-caller", "boolean", "Do not put this machine's caller key into the roster"),
];

const FLEET_SECURE_FLAGS: FlagSpec[] = [
  ...FLEET_CREATE_FLAGS,
  flag("yes", "boolean", "Sign without asking (the table is still shown); needs --expect"),
  flag("compare", "boolean", "Show the table and the checks to make on each machine, and sign nothing"),
  flag("wait", "string", "How long to wait for the members' keys (a roll-call of a paused fleet): 3m by default; 0 does not wait", { placeholder: "<time>" }),
  flag("without", "string", "Leave these members out (comma separated); they join again later with an invite", { placeholder: "<id,...>", repeatable: true }),
  flag("expect", "string", "Refuse unless the fleet has exactly this many members (needed with --yes)", { placeholder: "<n>" }),
  flag("accept", "string", "For a member that offered two signing keys: sign the one the gateway kept, which you compared on its machine", { placeholder: "<device>=<fingerprint>", repeatable: true }),
];

const FLEET_ROSTER_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  OWNER_KEY_FLAG,
  flag("clear", "boolean", "With `trust pin`: forget the pinned owner key (a pin made before the roster was signed)"),
  flag("owner", "string", "The fingerprint of the owner key to pin", { placeholder: "<fingerprint>" }),
  flag("yes", "boolean", "Sign and send; without it `roster init` only shows what it would do"),
  flag("expect", "string", "With --yes: the digest `roster init` printed for the rows you compared", { placeholder: "<digest>" }),
  flag("witness", "string", "The witness's address, to tell it of a removal (or PRIME_FLEET_WITNESS)", { placeholder: "<url>" }),
  flag("register-owner", "boolean", "With `witness`: register the fleet's owner key at the witness (needs the witness admin token)"),
  flag("reprove", "string", "With `witness`: the owner signs a member's place again (same keys), to give the witness an owner's proof", { placeholder: "<device>" }),
  flag("key", "string", "With `add-caller` and `remove-caller`: the caller's public key, in full (43-44 characters of base64, as `prime devices callers` or a refused call prints it)", { placeholder: "<public-key>" }),
  flag("self", "boolean", "With `add-caller` and `remove-caller`: this machine's own caller key"),
  flag("label", "string", "With `add-caller`: a name for the caller, kept in the roster (at most 100 characters)", { placeholder: "<text>" }),
  flag("manifest", "string", "With `trust accept`: the hash of the manifest to take, as the refusal printed it (64 hexadecimal characters)", { placeholder: "<hash>" }),
];

const FLEET_SNAPSHOTS_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  flag("limit", "number", "At most this many snapshots (default 20)", { placeholder: "<n>" }),
];

const FLEET_INVITE_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  OWNER_KEY_FLAG,
  WITNESS_FLAG,
  flag("ttl", "string", "How long the invite stays valid: 90s, 10m, 600000ms or seconds (default 10m, at most 1h)", { placeholder: "<time>" }),
  flag("role", "string", "What the machine becomes: member or viewer (default member)", { placeholder: "<member|viewer>" }),
  flag("viewer", "boolean", "The machine becomes a viewer: it reads the fleet and never writes it"),
  flag("caller", "boolean", "For a machine that only calls the fleet's tools (it holds no work): it joins with `prime fleets join --code -`"),
  flag("label", "string", "A name for the invite, shown in --list and to the owner's machine", { placeholder: "<text>" }),
  flag("approve", "boolean", "Hold the invite: this machine shows each claim and asks y/N before it signs the machine in"),
  flag("wait", "boolean", "Wait for the claim of a held invite (the default at a terminal)"),
  flag("no-wait", "boolean", "Print the code and return; 'prime fleets approve' admits the claim later"),
  flag("list", "boolean", "List the invites this machine made, instead of making one"),
  flag("yes", "boolean", "Not allowed with --approve: a person answers each claim"),
];

const FLEET_JOIN_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  flag("code", "string", "Invite code from the operator", { placeholder: "<code>" }),
  flag("label", "string", "A name for this machine, shown to the operator", { placeholder: "<label>" }),
  flag("no-enrol", "boolean", "Do not let this machine's own caller key call the member's space (a callers file is left to the operator)"),
  flag("no-service", "boolean", "Do not install the fleet agent as a login service (PRIME_FLEET_AGENT_SERVICE=0 and defaults.fleet_agent_service: false say the same)"),
  flag("new-caller-key", "boolean", "A caller whose key the roster lists but no device of this machine holds: make a new caller key for this code (the old one is kept aside; fleets that list it need the new one added)"),
];

const FLEET_REVOKE_FLAGS: FlagSpec[] = [...FLEET_FLAGS, OWNER_KEY_FLAG];

const FLEET_APPROVE_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  flag("rotate", "boolean", "In a signed fleet: approve a member's new key (a plain approve never changes a key)"),
  OWNER_KEY_FLAG,
  flag("member", "string", "The member to approve", { placeholder: "<id>" }),
  flag("viewer", "boolean", "Admit it as a viewer: it reads the fleet and never writes it (a member that is one already is made one)"),
  flag("role", "string", "Admit it as, or change a member to: member or viewer (the owner is not changed)", { placeholder: "<member|viewer>" }),
  flag("signing-key", "string", "In a fleet whose roster is signed: the fingerprint of the signing key the member prints on its own machine, in full (approve takes it with --key)", { placeholder: "<fingerprint>" }),
  flag("key", "string", "For a member's request for a new key: the fingerprint of the key approved (the KEY of `prime fleets pending`)", { placeholder: "<fingerprint>" }),
  flag("yes", "boolean", "Not allowed for an invite made with --approve"),
];

const FLEET_REMOVE_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  flag("witness", "string", "In a signed fleet: the witness's address, to tell it of the removal (or PRIME_FLEET_WITNESS)", { placeholder: "<url>" }),
  OWNER_KEY_FLAG,
  flag("member", "string", "The member to remove", { placeholder: "<id>" }),
  flag("key-change", "boolean", "Decline the member's request for a new key, and keep the member"),
  flag("revoke", "boolean", "Also revoke the member's device at the gateway, so that its token stops working (an anonymous device that joined by invite, in no other fleet)"),
];

const FLEET_DELETE_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  OWNER_KEY_FLAG,
  flag("revoke-members", "boolean", "Also revoke the devices of every member (but the owner's own) at the gateway, so that their tokens stop working"),
];

const FLEET_REVOKE_DEVICE_FLAGS: FlagSpec[] = [...FLEET_FLAGS, OWNER_KEY_FLAG, flag("list", "boolean", "Say what was revoked of the fleet's devices, when and by whom (and, of a deleted fleet, which still hold tokens)")];

const FLEET_SYNC_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  flag("space", "string", "The space that belongs to the fleet", { placeholder: "<name>" }),
  flag("watch", "boolean", "Keep going: publish when primary, pull when replica"),
  flag("interval", "number", "Seconds between rounds when watching", { placeholder: "<s>" }),
  flag("force", "boolean", "Publish even when the workspace has not changed"),
  flag("full", "boolean", "Publish the whole tree, not the change since the last snapshot, so members that cannot follow the chain of snapshots start from it (primary only; once)"),
  flag("allow-empty", "boolean", "Publish an empty work dir over a fleet that holds files, which deletes them on every member (primary only; once). Without it an empty work dir is refused: it is usually a mount that is missing"),
  flag("allow-mass-delete", "boolean", "Publish a snapshot that deletes most of the fleet's files (more than half of them, and more than 200), which deletes them on every member (primary only; once). Without it such a snapshot is refused: it is usually a bad mount or a wrong directory"),
];

const FLEET_SET_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  flag("lease", "string", "How long a place in the fleet lasts without being renewed: 30s to 180s (90s, 2m, or seconds), or \"default\" for the gateway's own", { placeholder: "<time>" }),
];

const FLEET_WITNESS_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  flag("witness", "string", "With `set`: the witness's address, an https URL", { placeholder: "<url>" }),
  flag("clear", "boolean", "With `set`: use no witness (a fork proof is cleared with `witness clear`)"),
  flag("check", "boolean", "With `status`: look at the witness now"),
];

/** `prime fleets agent ...`: the common flags, and `--force` for `uninstall`. */
const FLEET_AGENT_FLAGS: FlagSpec[] = [
  ...FLEET_FLAGS,
  flag("force", "boolean", "With `uninstall`: remove the service although it runs another configuration"),
];

/** The flags that `prime fleets <sub>` is parsed with. */
export function fleetFlagsFor(sub: string | undefined): FlagSpec[] {
  if (sub === "create") return FLEET_CREATE_FLAGS;
  if (sub === "secure") return FLEET_SECURE_FLAGS;
  if (sub === "revoke") return FLEET_REVOKE_FLAGS;
  if (sub === "invite") return FLEET_INVITE_FLAGS;
  if (sub === "join") return FLEET_JOIN_FLAGS;
  if (sub === "approve") return FLEET_APPROVE_FLAGS;
  if (sub === "remove") return FLEET_REMOVE_FLAGS;
  if (sub === "delete") return FLEET_DELETE_FLAGS;
  if (sub === "revoke-device") return FLEET_REVOKE_DEVICE_FLAGS;
  if (sub === "sync") return FLEET_SYNC_FLAGS;
  if (sub === "log") return FLEET_LOG_FLAGS;
  if (sub === "push") return FLEET_PUSH_FLAGS;
  if (sub === "snapshots") return FLEET_SNAPSHOTS_FLAGS;
  if (sub === "agent") return FLEET_AGENT_FLAGS;
  if (sub === "set") return FLEET_SET_FLAGS;
  if (sub === "witness") return FLEET_WITNESS_FLAGS;
  if (sub === "roster" || sub === "trust") return FLEET_ROSTER_FLAGS;
  return FLEET_FLAGS;
}
