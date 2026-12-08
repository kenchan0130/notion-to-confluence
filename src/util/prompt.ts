import { openSync } from "node:fs";
import { ReadStream, WriteStream } from "node:tty";
import { input, password } from "@inquirer/prompts";

/** Asks the user for a value. Returns undefined when it cannot ask (no controlling terminal). */
export type Prompter = (question: string, opts?: { secret?: boolean }) => Promise<string | undefined>;

/**
 * Opens the controlling terminal directly (/dev/tty, or CONIN$/CONOUT$ on Windows),
 * so prompting works even when stdin/stdout are piped or redirected.
 */
function openTty(): { input: ReadStream; output: WriteStream; close: () => void } | undefined {
  const [inPath, outPath] = process.platform === "win32" ? ["CONIN$", "CONOUT$"] : ["/dev/tty", "/dev/tty"];
  try {
    const ttyIn = new ReadStream(openSync(inPath, "r"));
    const ttyOut = new WriteStream(openSync(outPath, "w"));
    return {
      input: ttyIn,
      output: ttyOut,
      close: () => {
        ttyIn.destroy();
        ttyOut.destroy();
      },
    };
  } catch {
    return undefined; // no controlling terminal (CI, daemon, ...)
  }
}

/** Prompts on the terminal with @inquirer/prompts; `secret` values are masked. */
export const ttyPrompter: Prompter = async (question, opts = {}) => {
  const tty = openTty();
  if (!tty) return undefined;
  const message = question.replace(/:\s*$/, "");
  const context = { input: tty.input, output: tty.output };
  try {
    const answer = opts.secret ? await password({ message, mask: "*" }, context) : await input({ message }, context);
    const v = answer.trim();
    return v === "" ? undefined : v;
  } finally {
    tty.close();
  }
};
