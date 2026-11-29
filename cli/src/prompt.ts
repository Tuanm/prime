// Asking the person at the terminal: a yes or no, a code that must not be echoed, and what is piped in.
//
// The commands of a fleet ask before they sign something that cannot be taken back (`invite --approve`, `secure`), and take a
// code without showing it (`--code -`), so that it stays out of the shell's history and of `ps`. Tests replace the terminal with
// `usePrompts`.

import { createInterface } from "node:readline";

export interface Prompts {
  /** Whether a person is there to ask: both input and output are a terminal. */
  interactive(): boolean;
  /** Ask a question that is answered with y or n; anything but y or yes is no. */
  yesNo(question: string): Promise<boolean>;
  /** Read one line the person types, without showing it (a terminal), or the first line of what is piped in. */
  secret(prompt: string): Promise<string>;
  /** Everything that is piped in. */
  stdin(): Promise<string>;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
}

function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    process.stderr.write(prompt);
    let text = "";
    const wasRaw = input.isRaw;
    const finish = (err?: Error): void => {
      input.removeListener("data", onData);
      input.setRawMode?.(wasRaw === true);
      input.pause();
      process.stderr.write("\n");
      if (err) reject(err);
      else resolve(text);
    };
    const onData = (chunk: Buffer): void => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\u0003") return finish(new Error("interrupted"));
        if (ch === "\u007f" || ch === "\b") text = text.slice(0, -1);
        else if (ch >= " ") text += ch;
      }
    };
    input.setRawMode?.(true);
    input.resume();
    input.on("data", onData);
  });
}

const defaults: Prompts = {
  interactive: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
  async yesNo(question) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const answer = await new Promise<string>((resolve) => rl.question(question + " [y/N] ", resolve));
      return /^y(es)?$/i.test(answer.trim());
    } finally {
      rl.close();
    }
  },
  async secret(prompt) {
    if (process.stdin.isTTY) return (await readHidden(prompt)).trim();
    return ((await readAllStdin()).split(/\r?\n/)[0] ?? "").trim();
  },
  stdin: readAllStdin,
};

let current: Prompts = defaults;

/** Replace what asks (tests); no argument puts the terminal back. */
export function usePrompts(replacement?: Partial<Prompts>): void {
  current = replacement ? { ...defaults, ...replacement } : defaults;
}

export const prompts = (): Prompts => current;
