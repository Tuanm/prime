// The flags of "prime mails ...". Kept apart from index.ts (which runs the CLI when it is loaded) so that tests can read the tables.

import { flag, type FlagSpec } from "./args.ts";

/** Which device's mailbox, and how to reach it; the same device as "prime files" (the service's, unless a flag says otherwise). */
const MAIL_TARGET: FlagSpec[] = [
  flag("device", "string", "Registered device whose mailbox to use (default: the code-mcp section's id)", { placeholder: "<id>" }),
  flag("gateway", "string", "Gateway origin", { placeholder: "<url>" }),
  flag("token", "string", "Device token", { placeholder: "<token>" }),
];

/** Per-request timeout: milliseconds like the other commands, or a duration with a unit (30s, 2m). */
const MAIL_TIMEOUT = flag("timeout", "string", "Per-request timeout in milliseconds, or with a unit: 30000, 30s (default 30s, at most 10m)", { placeholder: "<ms|30s>" });

/** The filters that list and wait share. */
const MAIL_FILTERS: FlagSpec[] = [
  flag("from", "string", "Sender: an address, the start of one, or @domain (the From header, which anyone can forge: see AUTH)", { placeholder: "<addr|@domain>" }),
  flag("subject", "string", "Subject contains this text", { placeholder: "<text>" }),
  flag("tag", "string", "Only mail sent to the +tag address", { placeholder: "<tag>" }),
  flag("since", "string", "Only mail newer than this: 30m, 2h, 1d or an ISO date and time", { placeholder: "<30m|2h|1d|ISO>" }),
];

export const MAIL_ADDRESS_FLAGS: FlagSpec[] = [...MAIL_TARGET, MAIL_TIMEOUT, flag("tag", "string", "Address for this +tag: alias+tag@domain", { placeholder: "<tag>" })];

export const MAIL_LIST_FLAGS: FlagSpec[] = [
  ...MAIL_TARGET,
  MAIL_TIMEOUT,
  ...MAIL_FILTERS,
  flag("unseen", "boolean", "Only messages not read yet"),
  flag("sent", "boolean", "List the mail this device sent (kept 7 days, no body)"),
  flag("limit", "number", "Messages to show (1-100, default 20)", { placeholder: "<n>" }),
  flag("before", "number", "Page back: only messages with an id below this", { placeholder: "<id>" }),
];

export const MAIL_VIEW_FLAGS: FlagSpec[] = [
  ...MAIL_TARGET,
  MAIL_TIMEOUT,
  flag("text", "boolean", "Show the text of the message (the default)"),
  flag("raw", "boolean", "Write the message exactly as received (RFC 822) to stdout; nothing is made safe"),
  flag("headers", "boolean", "Show the header block only"),
];

export const MAIL_SEND_FLAGS: FlagSpec[] = [
  ...MAIL_TARGET,
  MAIL_TIMEOUT,
  flag("to", "string", "Recipient; repeatable, or comma separated", { placeholder: "<addr>", repeatable: true }),
  flag("cc", "string", "Copy recipient; repeatable, or comma separated", { placeholder: "<addr>", repeatable: true }),
  flag("subject", "string", "Subject (one line, at most 200 characters)", { placeholder: "<text>" }),
  flag("body", "string", "Plain text body", { placeholder: "<text>" }),
  flag("body-file", "string", "Read the body from a file (- is stdin)", { placeholder: "<path>" }),
  flag("tag", "string", "Send from alias+tag@domain", { placeholder: "<tag>" }),
  flag("reply", "number", "Reply to this message id: sets In-Reply-To and References", { placeholder: "<id>" }),
];

export const MAIL_RM_FLAGS: FlagSpec[] = [
  ...MAIL_TARGET,
  MAIL_TIMEOUT,
  flag("all", "boolean", "Delete every received message (needs --yes)"),
  flag("yes", "boolean", "Confirm --all"),
  flag("older-than", "string", "Delete messages older than this: 2h, 2d", { placeholder: "<dur>" }),
  flag("sent", "boolean", "With --all or --older-than: act on the sent record instead of received mail"),
];

export const MAIL_WAIT_FLAGS: FlagSpec[] = [
  ...MAIL_TARGET,
  // Not the per-request timeout of the other commands: how long to wait for the message.
  flag("timeout", "string", "Give up after this long, in milliseconds or with a unit: 120000, 2m (default 2m, at most 1h; exit code 5)", { placeholder: "<ms|2m>" }),
  ...MAIL_FILTERS,
  flag("interval", "string", "Pause between polls, in milliseconds or with a unit: 3000, 3s (default 3s, slowing to 10s)", { placeholder: "<ms|3s>" }),
  flag("allow-unauthenticated", "boolean", "With --from: also take mail that failed the sender checks (AUTH is not ok)"),
  flag("otp", "boolean", "Print the first 4-8 digit code of the subject or text, alone"),
  flag("extract", "string", "Print the first match (its first group) of this pattern, alone", { placeholder: "<regex>" }),
];

/** `prime mails e2ee [enable|disable|status|rotate]`. */
export const MAIL_E2EE_FLAGS: FlagSpec[] = [...MAIL_TARGET, MAIL_TIMEOUT];

export function mailFlagsFor(sub: string | undefined): FlagSpec[] {
  switch (sub) {
    case "address":
      return MAIL_ADDRESS_FLAGS;
    case "list":
      return MAIL_LIST_FLAGS;
    case "view":
      return MAIL_VIEW_FLAGS;
    case "send":
      return MAIL_SEND_FLAGS;
    case "rm":
      return MAIL_RM_FLAGS;
    case "wait":
      return MAIL_WAIT_FLAGS;
    case "e2ee":
      return MAIL_E2EE_FLAGS;
    default:
      return [];
  }
}
