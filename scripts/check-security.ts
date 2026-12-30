#!/usr/bin/env bun
// Static guardrails for the recurring security/performance mistakes in this
// repository. It is intentionally small and source-based: it catches the
// classes of bug that reviews kept finding late (unbounded public request
// bodies, outbound fetches without a timeout, raw client IPs as limiter keys)
// before a test or production does.
//
// Rules:
//  1. A Worker/route source file outside the Durable Objects must not call
//     request.json()/text()/arrayBuffer()/blob()/formData() directly. Use
//     readBounded/readBoundedText from src/body.ts (or a bounded helper).
//  2. Every server-side `fetch(...)` in api/src must carry AbortSignal.timeout.
//     Durable Object stub.fetch(...) is a binding call, not an outbound HTTP
//     request, and is ignored.
//  3. Every client-side `fetch(...)` in cli/src must pass a `signal` option
//     (AbortSignal.timeout or a request-scoped controller signal).
//  4. Per-address rate limiters use clientKey(request), never raw clientIp(),
//     so IPv6 /64 rotation cannot create a fresh bucket.
//
// Run: bun scripts/check-security.ts

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** Durable Object / internal files whose request body is already bounded by the Worker entry. */
const INTERNAL_BODY_READERS = new Set([
  "api/src/device-do.ts",
  "api/src/files-do.ts",
  "api/src/fleet-do.ts",
  "api/src/mail-do.ts",
  "api/src/mail-temp-do.ts",
  "api/src/registry-do.ts",
  // Internal helper used only by Durable Object routes (their bodies are bounded at the Worker).
  "api/src/do-body.ts",
  // The public witness Worker uses readCapped; only its internal DO-to-DO calls use req.text().
  "api/witness/src/witness.ts",
]);

export interface Problem {
  file: string;
  line: number;
  rule: string;
  message: string;
}

/**
 * Replace comments and string/template contents with spaces, preserving
 * newlines and positions, so the rules only inspect executable code.
 */
export function maskSource(text: string): string {
  const out = new Array<string>(text.length);
  let i = 0;
  let state: "code" | "line" | "block" | "single" | "double" | "template" = "code";
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (state === "line") {
      if (ch === "\n") state = "code";
      out[i] = ch === "\n" ? "\n" : " ";
      i++;
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        out[i] = " ";
        out[i + 1] = " ";
        state = "code";
        i += 2;
        continue;
      }
      out[i] = ch === "\n" ? "\n" : " ";
      i++;
      continue;
    }
    if (state === "single" || state === "double" || state === "template") {
      if (ch === "\\") {
        out[i] = " ";
        if (i + 1 < text.length) out[i + 1] = text[i + 1] === "\n" ? "\n" : " ";
        i += 2;
        continue;
      }
      const closing = state === "single" ? "'" : state === "double" ? '"' : "`";
      if (ch === closing) state = "code";
      out[i] = ch === "\n" ? "\n" : " ";
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      out[i] = " ";
      out[i + 1] = " ";
      state = "line";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      out[i] = " ";
      out[i + 1] = " ";
      state = "block";
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "single";
      out[i] = " ";
      i++;
      continue;
    }
    if (ch === '"') {
      state = "double";
      out[i] = " ";
      i++;
      continue;
    }
    if (ch === "`") {
      state = "template";
      out[i] = " ";
      i++;
      continue;
    }
    out[i] = ch;
    i++;
  }
  return out.join("");
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === "\n") line++;
  return line;
}

function previousWord(masked: string, at: number): { word: string; ch: string } {
  let i = at - 1;
  while (i >= 0 && /\s/.test(masked[i]!)) i--;
  const ch = i >= 0 ? masked[i]! : "";
  let end = i + 1;
  while (i >= 0 && /[A-Za-z0-9_$]/.test(masked[i]!)) i--;
  return { word: masked.slice(i + 1, end), ch };
}

function matchingParen(masked: string, open: number): number {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === "(") depth++;
    else if (masked[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return masked.length - 1;
}

export function scanSource(path: string, source: string): Problem[] {
  const normalized = path.replace(/\\/g, "/");
  const masked = maskSource(source);
  const problems: Problem[] = [];

  if (normalized.startsWith("api/src/") && !INTERNAL_BODY_READERS.has(normalized)) {
    const re = /\b(?:request|req)\s*\.\s*(json|text|arrayBuffer|blob|formData)\s*\(/g;
    for (const match of masked.matchAll(re)) {
      problems.push({
        file: normalized,
        line: lineAt(masked, match.index ?? 0),
        rule: "bounded-body",
        message: `direct ${match[0]} on a request in a public route; use readBounded/readBoundedText`,
      });
    }
  }

  const fetchRe = /\bfetch\s*\(/g;
  for (const match of masked.matchAll(fetchRe)) {
    const start = match.index ?? 0;
    const before = previousWord(masked, start);
    if (before.ch === ".") continue;
    if (before.word === "async" || before.word === "function") continue;
    const open = start + match[0].length - 1;
    const close = matchingParen(masked, open);
    const after = masked.slice(close + 1).match(/^\s*([^\s])/)?.[1] ?? "";
    if (after === "{" || after === ":") continue; // method/function declaration, not a call
    const args = masked.slice(open + 1, close);
    if (normalized.startsWith("api/src/")) {
      if (!/AbortSignal\s*\.\s*timeout\s*\(/.test(args)) {
        problems.push({
          file: normalized,
          line: lineAt(masked, start),
          rule: "fetch-timeout",
          message: "outbound fetch has no AbortSignal.timeout(...) (or pass it explicitly in the options object)",
        });
      }
    } else if (normalized.startsWith("cli/src/")) {
      if (!/\bsignal\b/.test(args)) {
        problems.push({
          file: normalized,
          line: lineAt(masked, start),
          rule: "fetch-timeout",
          message: "fetch has no signal option (AbortSignal.timeout or a request-scoped signal)",
        });
      }
    }
  }

  if (normalized.startsWith("api/src/") || normalized.startsWith("cli/src/")) {
    const re = /\b(?:request|req)\s*\.\s*json\s*\(\s*\)\s*\.\s*catch\s*\(/g;
    for (const match of masked.matchAll(re)) {
      problems.push({
        file: normalized,
        line: lineAt(masked, match.index ?? 0),
        rule: "json-null-body",
        message: "request.json().catch(() => ({})) still accepts a literal null body; parse and require a plain object (readJsonObject in a DO)",
      });
    }
  }

  if (normalized.startsWith("api/src/")) {
    const re = /\.\s*(?:allow|check)\s*\(\s*clientIp\s*\(/g;
    for (const match of masked.matchAll(re)) {
      problems.push({
        file: normalized,
        line: lineAt(masked, match.index ?? 0),
        rule: "ipv6-rate-key",
        message: "rate limiter keyed by raw clientIp(); use clientKey(request) so IPv6 /64 shares one bucket",
      });
    }
  }

  return problems;
}

function walk(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === "dist" || name === "ui-dist" || name === ".wrangler" || name === ".git") continue;
    const full = join(dir, name);
    let info;
    try {
      info = statSync(full);
    } catch {
      continue;
    }
    if (info.isDirectory()) walk(full, out);
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function main(): void {
  const files = [...walk(join(ROOT, "api", "src")), ...walk(join(ROOT, "api", "witness", "src")), ...walk(join(ROOT, "cli", "src"))];
  const problems: Problem[] = [];
  for (const file of files) {
    const rel = relative(ROOT, file);
    problems.push(...scanSource(rel, readFileSync(file, "utf8")));
  }
  if (problems.length > 0) {
    for (const p of problems) console.error(`${p.file}:${p.line}: [${p.rule}] ${p.message}`);
    console.error(`${problems.length} security guardrail problem(s)`);
    process.exit(1);
  }
  console.log(`security guardrails: ${files.length} source file(s) checked, no problems`);
}

if (import.meta.main) main();
