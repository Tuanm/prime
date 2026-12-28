// Mirror of api/src/mail-mime.ts (kept in the CLI so an encrypted message can be parsed locally).
// Reading mail: the header block when a message arrives, and the body when it is viewed.
//
// Everything here treats its input as hostile. No function throws on malformed input (it returns what it could read), every loop is
// bounded (bytes, parts, depth, output), and nothing is rendered: HTML is reduced to text by a linear scan, never evaluated.
// Strings of "bytes" are binary strings (one character per byte, as `latin1`), so that positions in them are positions in the message.

const decoderCache = new Map<string, TextDecoder>();

/** A decoder for a charset label, falling back to UTF-8 for a label the runtime does not know. Never fatal. */
function decoderFor(label: string): TextDecoder {
  const key = label.trim().toLowerCase().replace(/^"|"$/g, "");
  let d = decoderCache.get(key);
  if (!d) {
    try {
      d = new TextDecoder((key || "utf-8") as ConstructorParameters<typeof TextDecoder>[0]);
    } catch {
      d = new TextDecoder("utf-8");
    }
    if (decoderCache.size < 32) decoderCache.set(key, d);
  }
  return d;
}

/** Bytes to a binary string, in slices so that a large message does not overflow the argument limit. */
export function toBinaryString(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, Math.min(i + 8192, bytes.length)));
  return out;
}

function fromBinaryString(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

/** Base64 to bytes, ignoring anything that is not in the alphabet; a dangling character is dropped. Null if it cannot be read. */
function base64ToBytes(input: string): Uint8Array | null {
  let compact = input.replace(/[^A-Za-z0-9+/]/g, "");
  if (compact.length % 4 === 1) compact = compact.slice(0, -1);
  try {
    return fromBinaryString(atob(compact.padEnd(Math.ceil(compact.length / 4) * 4, "=")));
  } catch {
    return null;
  }
}

function decodeBytes(bytes: Uint8Array, charset: string): string {
  try {
    return decoderFor(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

// ---- headers ----------------------------------------------------------------

export interface HeaderField {
  name: string; // lowercased
  value: string; // unfolded, not decoded
}

/**
 * Split a header block into fields: continuation lines are joined to their field (RFC 5322 unfolding). Reading stops at the
 * first empty line. A line with no colon that is not a continuation is skipped.
 */
export function parseHeaders(block: string, maxFields = 400): { fields: HeaderField[]; bodyStart: number } {
  const fields: HeaderField[] = [];
  let pos = 0;
  let current: HeaderField | null = null;
  while (pos <= block.length) {
    let eol = block.indexOf("\n", pos);
    if (eol === -1) eol = block.length;
    let line = block.slice(pos, eol);
    const next = eol + 1;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line === "") {
      return { fields, bodyStart: Math.min(next, block.length) };
    }
    if ((line[0] === " " || line[0] === "\t") && current) {
      current.value += " " + line.trim();
    } else {
      const colon = line.indexOf(":");
      if (colon > 0 && !/[\s\x00-\x1f]/.test(line.slice(0, colon))) {
        if (fields.length >= maxFields) return { fields, bodyStart: block.length };
        current = { name: line.slice(0, colon).toLowerCase(), value: line.slice(colon + 1).trim() };
        fields.push(current);
      } else {
        current = null;
      }
    }
    if (eol >= block.length) break;
    pos = next;
  }
  return { fields, bodyStart: block.length };
}

/** The first field of that name. */
function first(fields: HeaderField[], name: string): string {
  return fields.find((f) => f.name === name)?.value ?? "";
}

const ENCODED_WORD = /=\?([^?\s]{1,60})\?([bBqQ])\?([^?\s]{0,200})\?=/g;

/** Decode RFC 2047 encoded words (B and Q) in a header value. Malformed words are left as they are. */
export function decodeEncodedWords(value: string): string {
  // Whitespace between two encoded words is not part of the text.
  const joined = value.replace(/(\?=)[ \t]+(?==\?)/g, "$1");
  return joined.replace(ENCODED_WORD, (whole, charsetRaw: string, enc: string, text: string) => {
    try {
      const charset = charsetRaw.split("*")[0]!;
      let bytes: Uint8Array;
      if (enc.toLowerCase() === "b") {
        const decoded = base64ToBytes(text);
        if (!decoded) return whole;
        bytes = decoded;
      } else {
        bytes = decodeQuotedPrintable(text.replace(/_/g, " "), true);
      }
      return decodeBytes(bytes, charset);
    } catch {
      return whole;
    }
  });
}

/** Quoted-printable to bytes. `header` mode is the stricter form used in encoded words (no soft line breaks). */
export function decodeQuotedPrintable(input: string, header = false): Uint8Array {
  // Never longer than the input: an escape of three characters is one byte, anything else is itself.
  const out = new Uint8Array(input.length);
  let n = 0;
  const isHex = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c !== 61) {
      out[n++] = c & 0xff;
      continue;
    }
    const h1 = input.charCodeAt(i + 1);
    const h2 = input.charCodeAt(i + 2);
    if (isHex(h1) && isHex(h2)) {
      out[n++] = parseInt(input.slice(i + 1, i + 3), 16);
      i += 2;
      continue;
    }
    if (!header) {
      // A soft line break: "=" at the end of a line (blanks may stand between). Only a blank or a line end can start one.
      let j = i + 1;
      while (input.charCodeAt(j) === 32 || input.charCodeAt(j) === 9) j++;
      if (input.charCodeAt(j) === 13 && input.charCodeAt(j + 1) === 10) {
        i = j + 1;
        continue;
      }
      if (input.charCodeAt(j) === 10) {
        i = j;
        continue;
      }
    }
    out[n++] = 61;
  }
  return out.slice(0, n);
}

/** One line of text: no control characters, not longer than max. For fields a list shows. */
export function oneLine(value: string, max = 998): string {
  // eslint-disable-next-line no-control-regex
  const cut = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
  // Not in the middle of a character: a cut emoji would leave half of a surrogate pair.
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** The addr-spec of the first address in a From-style header, lowercased, or "". */
export function firstAddress(value: string): string {
  const angle = /<([^<>]{1,320})>/.exec(value);
  const candidate = angle ? angle[1]! : value;
  const m = /([A-Za-z0-9._%+'!#$&*/=?^`{|}~-]{1,64}@[A-Za-z0-9.-]{1,255})/.exec(candidate);
  return m ? m[1]!.toLowerCase().slice(0, 320) : "";
}

/** Split a header value at its `;` clauses, leaving out comments in parentheses and not splitting inside quotes. */
function resultClauses(value: string): string[] {
  const clauses: string[] = [];
  let current = "";
  let quoted = false;
  let comment = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (quoted) {
      current += c;
      if (c === "\\" && i + 1 < value.length) current += value[++i]!;
      else if (c === '"') quoted = false;
    } else if (comment > 0) {
      if (c === "\\") i++;
      else if (c === "(") comment++;
      else if (c === ")") comment--;
    } else if (c === "(") {
      comment = 1;
    } else if (c === '"') {
      quoted = true;
      current += c;
    } else if (c === ";") {
      clauses.push(current.trim());
      current = "";
    } else {
      current += c;
    }
  }
  clauses.push(current.trim());
  return clauses;
}

/** The authserv-id of an Authentication-Results value: its first clause, without a version number. */
function authservId(value: string): string {
  return (resultClauses(value)[0] ?? "").split(/\s+/)[0]!.toLowerCase();
}

/**
 * The verdicts Cloudflare recorded for a message: "spf=pass dkim=pass dmarc=fail", or "" when they cannot be trusted.
 *
 * Cloudflare puts its own `Authentication-Results` field (authserv-id mx.cloudflare.net) at the top of the message, above anything the
 * sender wrote. So only the TOPMOST such field is read, and only when it names Cloudflare's server. A sender can add Authentication-Results
 * fields of its own, and if more than one field claims to be Cloudflare's one of them is not: the answer is then "unknown" (empty) rather
 * than a guess at which. Each result is read from its own `;` clause, at the start of the clause, so a method name inside a quoted
 * value or a comment (`smtp.mailfrom="x dmarc=pass"`) is never a verdict.
 */
export function cloudflareAuth(fields: HeaderField[]): string {
  const all = fields.filter((f) => f.name === "authentication-results");
  const top = all[0];
  if (!top || authservId(top.value) !== "mx.cloudflare.net") return "";
  if (all.some((f, i) => i > 0 && authservId(f.value) === "mx.cloudflare.net")) return "";
  const seen = new Map<string, string>();
  for (const clause of resultClauses(top.value).slice(1)) {
    const m = /^(spf|dkim|dmarc)\s*=\s*([a-z]+)(?![A-Za-z0-9_-])/i.exec(clause);
    if (m && !seen.has(m[1]!.toLowerCase())) seen.set(m[1]!.toLowerCase(), m[2]!.toLowerCase());
  }
  return ["spf", "dkim", "dmarc"].filter((k) => seen.has(k)).map((k) => k + "=" + seen.get(k)).join(" ");
}

export interface MessageSummary {
  hdrFrom: string;
  fromAddr: string;
  subject: string;
  date: string;
  messageId: string;
  inReplyTo: string;
  auth: string;
}

/** What the list shows of a message, from the first bytes of it (the header block). */
export function summarizeHeaders(head: Uint8Array): MessageSummary {
  const { fields } = parseHeaders(toBinaryString(head));
  // 8-bit header text is read as UTF-8 (SMTPUTF8), which is also right for ASCII.
  const text = (name: string): string => oneLine(decodeEncodedWords(decodeBytes(fromBinaryString(first(fields, name)), "utf-8")));
  const fromRaw = decodeBytes(fromBinaryString(first(fields, "from")), "utf-8");
  return {
    hdrFrom: oneLine(decodeEncodedWords(fromRaw)),
    fromAddr: firstAddress(fromRaw),
    subject: text("subject"),
    date: oneLine(first(fields, "date"), 100),
    messageId: oneLine(first(fields, "message-id")),
    inReplyTo: oneLine(first(fields, "in-reply-to")),
    auth: cloudflareAuth(fields),
  };
}

// ---- bodies -----------------------------------------------------------------

export interface Attachment {
  name: string;
  type: string;
  size: number;
}

export interface ParsedBody {
  text: string;
  /** The text was made from HTML (no plain part existed). */
  html_stripped?: true;
  attachments: Attachment[];
  /** Output, parts or input were cut short. */
  truncated: boolean;
}

export interface ParseBudget {
  maxText: number;
  maxDepth: number;
  maxParts: number;
  /** The message was longer than the bytes given. */
  inputTruncated?: boolean;
}

export const DEFAULT_PARSE_BUDGET: ParseBudget = { maxText: 256 * 1024, maxDepth: 8, maxParts: 100 };

interface ParamHeader {
  value: string;
  params: Map<string, string>;
}

/** A structured header such as Content-Type: the value, then its parameters (RFC 2231 continuations and encodings included). */
function parseParams(raw: string): ParamHeader {
  const semi = raw.indexOf(";");
  const value = (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
  const params = new Map<string, string>();
  const pieces = new Map<string, Map<number, { v: string; enc: boolean }>>();
  let pos = semi === -1 ? raw.length : semi + 1;
  let guard = 0;
  while (pos < raw.length && guard++ < 40) {
    const eq = raw.indexOf("=", pos);
    if (eq === -1) break;
    const key = raw.slice(pos, eq).trim().toLowerCase().replace(/^;+/, "").trim();
    let i = eq + 1;
    while (raw[i] === " " || raw[i] === "\t") i++;
    let val = "";
    if (raw[i] === '"') {
      i++;
      while (i < raw.length && raw[i] !== '"') {
        if (raw[i] === "\\" && i + 1 < raw.length) i++;
        val += raw[i++];
      }
      i++;
    } else {
      const end = raw.indexOf(";", i);
      val = raw.slice(i, end === -1 ? raw.length : end).trim();
      i = end === -1 ? raw.length : end;
    }
    pos = raw.indexOf(";", i) === -1 ? raw.length : raw.indexOf(";", i) + 1;
    const m = /^([^*]+)(?:\*(\d+))?(\*)?$/.exec(key);
    if (m && (m[2] !== undefined || m[3])) {
      const name = m[1]!;
      const map = pieces.get(name) ?? new Map();
      map.set(m[2] === undefined ? 0 : Number(m[2]), { v: val, enc: Boolean(m[3]) });
      pieces.set(name, map);
    } else if (key && !params.has(key)) {
      params.set(key, val);
    }
  }
  for (const [name, map] of pieces) {
    let charset = "utf-8";
    let out = "";
    for (const idx of [...map.keys()].sort((a, b) => a - b)) {
      const piece = map.get(idx)!;
      let v = piece.v;
      if (piece.enc) {
        if (idx === 0) {
          const m = /^([^']*)'[^']*'(.*)$/s.exec(v);
          if (m) {
            charset = m[1] || "utf-8";
            v = m[2]!;
          }
        }
        out += decodeBytes(Uint8Array.from(Array.from(v.replace(/%([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))), (c) => c.charCodeAt(0) & 0xff)), charset);
      } else {
        out += v;
      }
    }
    if (!params.has(name)) params.set(name, out);
  }
  return { value, params };
}

/** A decoded size for an attachment without decoding it. */
function decodedSize(body: string, encoding: string): number {
  if (encoding === "base64") {
    const compact = body.replace(/[^A-Za-z0-9+/]/g, "").length;
    return Math.floor((compact * 3) / 4);
  }
  return body.length;
}

function decodeBody(body: string, encoding: string, charset: string): string {
  let bytes: Uint8Array;
  if (encoding === "base64") {
    bytes = base64ToBytes(body) ?? new Uint8Array(0);
  } else if (encoding === "quoted-printable") {
    bytes = decodeQuotedPrintable(body);
  } else {
    bytes = fromBinaryString(body);
  }
  return decodeBytes(bytes, charset);
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "(c)", reg: "(R)", hellip: "...", mdash: "-", ndash: "-",
  lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', bull: "*", middot: "-",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,8});/g, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) return String.fromCodePoint(code);
      return "";
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

const BLOCK_TAGS = new Set(["br", "p", "div", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6", "table", "ul", "ol", "blockquote", "hr", "pre", "section", "article", "header", "footer"]);
const DROP_TAGS = new Set(["script", "style", "head", "title", "template", "noscript"]);

/**
 * HTML to text, by one linear scan. Tags are dropped (a block-level one leaves a line break), script/style/head content is
 * dropped, comments are dropped, entities are decoded. Nothing is fetched or evaluated.
 */
export function htmlToText(html: string): string {
  let out = "";
  let i = 0;
  const n = html.length;
  let dropUntil = ""; // a closing tag name to skip to
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      if (!dropUntil) out += html.slice(i);
      break;
    }
    if (!dropUntil) out += html.slice(i, lt);
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) {
      // A "<" with no ">" is text.
      if (!dropUntil) out += html.slice(lt);
      break;
    }
    const inner = html.slice(lt + 1, gt);
    const m = /^(\/?)([a-zA-Z][a-zA-Z0-9]*)/.exec(inner);
    i = gt + 1;
    if (!m) {
      if (!dropUntil) out += "<" + inner + ">";
      continue;
    }
    const closing = m[1] === "/";
    const tag = m[2]!.toLowerCase();
    if (dropUntil) {
      if (closing && tag === dropUntil) dropUntil = "";
      continue;
    }
    if (!closing && DROP_TAGS.has(tag) && !inner.endsWith("/")) {
      dropUntil = tag;
      continue;
    }
    if (BLOCK_TAGS.has(tag)) out += "\n";
  }
  return decodeEntities(out)
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Where an attachment's body is in the message, so that it can be decoded on request. */
interface AttachmentRef {
  start: number;
  end: number;
  encoding: string;
}

interface WalkState {
  budget: ParseBudget;
  parts: number;
  plain: string[];
  html: string[];
  attachments: Attachment[];
  refs: AttachmentRef[];
  truncated: boolean;
  textBytes: number;
}

const MAX_ATTACHMENTS = 50;

function sanitizeName(s: string): string {
  return oneLine(decodeEncodedWords(s), 200);
}

function walk(str: string, start: number, end: number, depth: number, st: WalkState): void {
  if (st.parts >= st.budget.maxParts) {
    st.truncated = true;
    return;
  }
  st.parts++;
  const block = str.slice(start, Math.min(end, start + 65536));
  const { fields, bodyStart } = parseHeaders(block);
  const bodyOffset = start + bodyStart;
  const ctype = parseParams(first(fields, "content-type") || "text/plain");
  const disp = parseParams(first(fields, "content-disposition"));
  const encoding = first(fields, "content-transfer-encoding").trim().toLowerCase();
  const type = ctype.value || "text/plain";

  if (type.startsWith("multipart/")) {
    const boundary = ctype.params.get("boundary");
    if (!boundary || depth >= st.budget.maxDepth) {
      if (depth >= st.budget.maxDepth) st.truncated = true;
      return;
    }
    const delimiter = "--" + boundary;
    // Part starts are lines that begin with the delimiter.
    let cursor = bodyOffset;
    let partStart = -1;
    let guard = 0;
    while (cursor < end && guard++ < st.budget.maxParts * 4 + 8) {
      const at = str.indexOf(delimiter, cursor);
      if (at === -1 || at >= end) break;
      const lineStart = at === bodyOffset || str[at - 1] === "\n";
      if (!lineStart) {
        cursor = at + delimiter.length;
        continue;
      }
      let after = at + delimiter.length;
      const closing = str.startsWith("--", after);
      // A delimiter line is the delimiter and then nothing but blanks (a boundary "b1" is not the start of "--b10").
      const tail = str.slice(after + (closing ? 2 : 0), after + (closing ? 2 : 0) + 80);
      if (!/^[ \t]*(\r?\n|$)/.test(tail)) {
        cursor = at + delimiter.length;
        continue;
      }
      // Finish the part that was open: it ends before the line break that precedes this delimiter.
      if (partStart !== -1) {
        let partEnd = at;
        if (str[partEnd - 1] === "\n") partEnd--;
        if (str[partEnd - 1] === "\r") partEnd--;
        walk(str, partStart, partEnd, depth + 1, st);
      }
      if (closing) {
        partStart = -1;
        break;
      }
      const nl = str.indexOf("\n", after);
      after = nl === -1 ? end : nl + 1;
      partStart = after;
      cursor = after;
      if (st.parts >= st.budget.maxParts) {
        st.truncated = true;
        partStart = -1;
        break;
      }
    }
    if (partStart !== -1 && partStart < end) walk(str, partStart, end, depth + 1, st);
    return;
  }

  const body = str.slice(bodyOffset, end);
  const name = disp.params.get("filename") ?? ctype.params.get("name") ?? "";
  // Only plain text and HTML are ever shown as text; any other part is listed, not read.
  const isText = type === "text/plain" || type === "text/html";
  if (disp.value === "attachment" || !isText) {
    if (st.attachments.length < MAX_ATTACHMENTS) {
      st.attachments.push({ name: sanitizeName(name), type: oneLine(type, 100), size: decodedSize(body, encoding) });
      st.refs.push({ start: bodyOffset, end, encoding });
    } else {
      st.truncated = true;
    }
    return;
  }
  if (st.textBytes >= st.budget.maxText) {
    st.truncated = true;
    return;
  }
  const charset = ctype.params.get("charset") || "utf-8";
  // Only as much of a part as can still be shown is decoded.
  const text = decodeBody(body.length > st.budget.maxText * 4 ? body.slice(0, st.budget.maxText * 4) : body, encoding, charset);
  if (body.length > st.budget.maxText * 4) st.truncated = true;
  if (type === "text/html") st.html.push(text);
  else st.plain.push(text);
  st.textBytes += text.length;
}

/** One header field as the page shows it: the name as written (lower case), the value unfolded, decoded, on one line. */
export interface HeaderView {
  name: string;
  value: string;
}

export interface ParsedMessage {
  body: ParsedBody;
  /** The text/html parts, decoded and joined; empty when there is none. Markup, so never to be put in a page unguarded. */
  html: string;
  /** The top-level header fields, at most 200. */
  headers: HeaderView[];
  /** The decoded bytes of the n-th attachment of `body.attachments`, or null when there is none or it cannot be read. */
  attachment(index: number): Uint8Array | null;
}

/** Decode a part body by its transfer encoding. */
function decodeBytesOf(body: string, encoding: string): Uint8Array | null {
  if (encoding === "base64") return base64ToBytes(body);
  if (encoding === "quoted-printable") return decodeQuotedPrintable(body);
  return fromBinaryString(body);
}

/**
 * Read a message: its text, attachments, header fields and HTML part. Never throws; what cannot be read is left out.
 */
export function parseMessage(bytes: Uint8Array, budget: ParseBudget = DEFAULT_PARSE_BUDGET): ParsedMessage {
  const st: WalkState = { budget, parts: 0, plain: [], html: [], attachments: [], refs: [], truncated: budget.inputTruncated === true, textBytes: 0 };
  let str = "";
  let headers: HeaderView[] = [];
  try {
    str = toBinaryString(bytes);
    walk(str, 0, str.length, 0, st);
    headers = parseHeaders(str.slice(0, 65536), 200).fields.map((f) => ({
      name: f.name.slice(0, 100),
      // Header text is read as UTF-8, as in the list (SMTPUTF8, and right for ASCII).
      value: oneLine(decodeEncodedWords(decodeBytes(fromBinaryString(f.value), "utf-8")), 1000),
    }));
  } catch {
    st.truncated = true;
  }
  const fromHtml = st.plain.every((p) => p.trim() === "") && st.html.length > 0;
  let text = fromHtml ? st.html.map(htmlToText).join("\n\n") : st.plain.join("\n\n");
  text = text.replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
  if (text.length > budget.maxText) {
    text = text.slice(0, budget.maxText);
    st.truncated = true;
  }
  const body: ParsedBody = { text, ...(fromHtml ? { html_stripped: true as const } : {}), attachments: st.attachments, truncated: st.truncated };
  return {
    body,
    html: st.html.join("\n"),
    headers,
    attachment(index) {
      const ref = st.refs[index];
      if (!ref) return null;
      try {
        return decodeBytesOf(str.slice(ref.start, ref.end), ref.encoding);
      } catch {
        return null;
      }
    },
  };
}

/**
 * The readable text of a message, its attachments, and whether anything was cut off. Prefers text/plain parts; with none, the
 * text/html parts reduced to text. Never throws.
 */
export function parseBody(bytes: Uint8Array, budget: ParseBudget = DEFAULT_PARSE_BUDGET): ParsedBody {
  return parseMessage(bytes, budget).body;
}
