import { confirm, note, password, select, text } from "@clack/prompts";

export interface Choice<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

/** Asks a person questions. The wizard sees only this, so tests can answer in their place. */
export interface Prompter {
  text(
    message: string,
    opts?: {
      initial?: string;
      placeholder?: string;
      validate?: (value: string) => string | undefined;
    },
  ): Promise<string>;
  /** Like `text`, for a secret: what is typed or pasted never shows. */
  secret(message: string, validate: (value: string) => string | undefined): Promise<string>;
  confirm(message: string, initial: boolean): Promise<boolean>;
  select<T extends string>(message: string, choices: readonly Choice<T>[], initial: T): Promise<T>;
  note(message: string, title?: string): void;
}

/** Someone pressed Ctrl-C or Escape at a question. */
export class Cancelled extends Error {
  override name = "Cancelled";
}

function answered<T>(value: T): Exclude<T, symbol> {
  if (typeof value === "symbol") throw new Cancelled("Stopped.");
  return value as Exclude<T, symbol>;
}

export const terminalPrompter: Prompter = {
  text: async (message, opts = {}) =>
    answered(
      await text({
        message,
        ...(opts.initial ? { initialValue: opts.initial } : {}),
        ...(opts.placeholder ? { placeholder: opts.placeholder } : {}),
        validate: (v) => opts.validate?.((v ?? "").trim()),
      }),
    ).trim(),
  secret: async (message, validate) =>
    answered(await password({ message, validate: (v) => validate((v ?? "").trim()) })).trim(),
  confirm: async (message, initial) => answered(await confirm({ message, initialValue: initial })),
  select: async <T extends string>(message: string, choices: readonly Choice<T>[], initial: T) =>
    answered(
      await select<string>({
        message,
        options: choices.map((c) => ({ ...c })),
        initialValue: initial,
      }),
    ) as T,
  note: (message, title) => {
    note(message, title);
  },
};
