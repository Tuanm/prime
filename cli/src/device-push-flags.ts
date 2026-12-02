// The flags of the commands that device push and `prime spaces upgrade` add. They are kept here, apart from index.ts (which runs the CLI when it is
// loaded), so that test/documented-flags.test.ts can parse with them and check the values that the commands read.

import { flag, type FlagSpec } from "./args.ts";

/** `prime devices connect --expect-key`: read by `devicesConnect`. */
export const EXPECT_KEY_FLAG: FlagSpec = flag("expect-key", "string", "Pin only the reply key with this id (22 characters: the id the device shows); a device that answers with another key is refused", { placeholder: "<keyId>" });

/** `prime serve --push-root`: read by `devicePushSetup` (<device>__push) and by the fleet push tool. */
export const SERVE_PUSH_ROOT_FLAG: FlagSpec = flag("push-root", "string", "A directory the push tools may READ from on this machine (repeatable): the fleet push tool uses the directory prime serve was started in when it is not given, and nothing when that is too broad; <device>__push (for the devices named on the command line) is offered only when it is given; needed with --port", { placeholder: "<dir>", repeatable: true });

/** What `prime devices push` reads, besides the gateway flags that pick the device (`--gateway`, `--gateway-token`, `--token`, `--timeout`). `--exclude` and `--allow-secret` must stay repeatable: a flag that is not keeps only its last value, and a dropped `--exclude` is a protected file that `--delete` can remove. */
export const DEVICE_PUSH_FLAGS: FlagSpec[] = [
  flag("delete", "boolean", "Mirror: remove the files under <dest> that the source does not have (a directory source only); this cannot be undone on the device"),
  flag("dry-run", "boolean", "Show what would change and change nothing"),
  flag("exclude", "string", "Leave out the paths that match this glob (a glob without a slash matches at any depth)", { placeholder: "<glob>", repeatable: true }),
  flag("allow-secret", "string", "Send a file that looks like a secret, if its path matches this glob", { placeholder: "<glob>", repeatable: true }),
  flag("force", "boolean", "Overwrite files that changed on the device since the plan, replace a directory with a file, and allow a mass delete or a file too large to check"),
  flag("resume", "string", "Carry on with a push that was cut short (its id is printed to stderr when a push starts, and again when one is cut short)", { placeholder: "<pushId>" }),
  flag("abort", "string", "Give up a push that was cut short; the device rolls back what it had written", { placeholder: "<pushId>" }),
  flag("expect-key", "string", "A device whose reply key is not pinned yet is pushed to only with this: the id of its reply key (22 characters), which is pinned before anything is sent", { placeholder: "<keyId>" }),
];

/** What `prime spaces upgrade` reads. */
export const SPACE_UPGRADE_FLAGS: FlagSpec[] = [
  flag("yes", "boolean", "Recreate the container without asking (needed when there is no terminal; --json implies it)"),
  flag("discard-work", "boolean", "For an ephemeral space whose container still exists: discard its /root/work too"),
  flag("allow-rootful", "boolean", "Permit rootful docker (not recommended); added to the consent the space has"),
  flag("allow-no-limits", "boolean", "Start even if cpu/memory limits cannot be enforced; added to the consent the space has"),
  flag("gateway-token", "string", "Gateway credential, only if the gateway needs one", { placeholder: "<token>" }),
];
