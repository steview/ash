/** The questions a planning agent leaves for a person, and the answers it gets back. */

import { z } from "zod";
import type { Prompter } from "../project/prompter.js";
import { oneLine, plain } from "./text.js";

const QuestionSchema = z.object({
  question: z.string().min(1),
  /** What the answer changes. */
  why: z.string().optional(),
  options: z
    .array(z.object({ label: z.string().min(1), detail: z.string().optional() }))
    .max(8)
    .default([]),
  /** The position of the recommended option, from 0. */
  recommended: z.number().int().min(0).default(0),
});
export const QuestionsSchema = z.object({ questions: z.array(QuestionSchema).max(10) });
export type Question = z.infer<typeof QuestionSchema>;

export interface Answer {
  question: string;
  answer: string;
  /** Whether a person chose it. Otherwise it is the agent's own recommendation. */
  asked: boolean;
}

/** Reads the agent's questions. A file it got wrong is an error for it to put right. */
export function parseQuestions(text: string): Question[] {
  return QuestionsSchema.parse(JSON.parse(text)).questions;
}

const OTHER = "other";

/** Asks a person each question, or takes the recommended answers when nobody is there. */
export async function answer(
  questions: readonly Question[],
  ask: Prompter | undefined,
): Promise<Answer[]> {
  const answers: Answer[] = [];
  for (const q of questions) {
    const question = oneLine(q.question);
    const best = q.options[q.recommended] ?? q.options[0];
    if (!ask) {
      answers.push({
        question,
        answer: best
          ? oneLine(best.label)
          : "Nobody is here to answer. Decide for yourself, and say what you assumed.",
        asked: false,
      });
      continue;
    }
    if (q.why) ask.note(plain(q.why).trim(), question);
    const typed = (): Promise<string> =>
      ask.text(q.options.length ? "Your answer" : question, {
        validate: (v) => (v ? undefined : "Type an answer, or press Ctrl-C to stop for now"),
      });
    if (!best) {
      answers.push({ question, answer: await typed(), asked: true });
      continue;
    }
    const picked = await ask.select(
      question,
      [
        ...q.options.map((o, i) => ({
          value: String(i),
          label: `${oneLine(o.label)}${o === best ? " (recommended)" : ""}`,
          ...(o.detail ? { hint: oneLine(o.detail) } : {}),
        })),
        { value: OTHER, label: "Something else" },
      ],
      String(q.options.indexOf(best)),
    );
    const option = q.options[Number(picked)];
    answers.push({
      question,
      answer: picked === OTHER || !option ? await typed() : oneLine(option.label),
      asked: true,
    });
  }
  return answers;
}

/** Every answer so far, for the agent to read. */
export function renderAnswers(answers: readonly Answer[]): string {
  return [
    "# Answers so far",
    "",
    ...answers.flatMap((a) => [
      `## ${a.question}`,
      "",
      a.answer,
      ...(a.asked ? [] : ["", "_Nobody was asked: this is the answer you recommended._"]),
      "",
    ]),
  ].join("\n");
}
