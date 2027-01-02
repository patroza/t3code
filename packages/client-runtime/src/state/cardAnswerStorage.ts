/** Fork: where a device keeps the answers that wait to be sent, see cardAnswers.ts. */
import { type CardAnswer, decodeCardAnswer, encodeCardAnswer } from "./cardAnswerState.ts";

export interface CardAnswerStorage {
  /** Rejects when nothing can be read. */
  readonly load: () => Promise<ReadonlyArray<CardAnswer>>;
  /** Never overwrites what `load` could not read. */
  readonly save: (answers: ReadonlyArray<CardAnswer>) => Promise<void>;
  /** Whether another window took out an answer that this one had saved. False when in doubt. */
  readonly isGone?: (answer: CardAnswer) => boolean;
}

const PREFIX = "t3code:card-answer:";
const keyOf = ({ messageId }: CardAnswer) => `${PREFIX}${messageId}`;

/**
 * One key for each answer: several windows share the storage, and none may drop another's, or put
 * one back that was dealt with there.
 */
export function cardAnswerKeys(
  storage: () => Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">,
): CardAnswerStorage {
  const mine = new Map<string, string>();
  const isGone = (answer: CardAnswer) => {
    try {
      return mine.has(keyOf(answer)) && storage().getItem(keyOf(answer)) === null;
    } catch {
      return false;
    }
  };
  return {
    isGone,
    load: async () => {
      const from = storage();
      const keys = Array.from({ length: from.length }, (_, index) => from.key(index) ?? "");
      return keys.flatMap((key) => {
        const answer = key.startsWith(PREFIX) ? decodeCardAnswer(from.getItem(key) ?? "") : null;
        if (answer === null) return [];
        mine.set(key, encodeCardAnswer(answer));
        return [answer];
      });
    },
    save: async (answers) => {
      const to = storage();
      const kept = new Set(answers.map(keyOf));
      for (const key of mine.keys()) {
        if (kept.has(key)) continue;
        to.removeItem(key);
        mine.delete(key);
      }
      for (const answer of answers) {
        const json = encodeCardAnswer(answer);
        if (mine.get(keyOf(answer)) === json || isGone(answer)) continue;
        to.setItem(keyOf(answer), json);
        mine.set(keyOf(answer), json);
      }
    },
  };
}

/** The second one is for while the first cannot be read. The next start that can joins them. */
const FILES = ["card-answers.json", "card-answers-2.json"];

/** One answer on each line, so that one unreadable answer drops only itself. */
export function cardAnswerFiles(file: {
  /** Nothing for a file that does not exist. Rejects for one that cannot be read. */
  readonly read: (name: string) => Promise<string | null | undefined>;
  readonly write: (name: string, text: string) => Promise<void>;
}): CardAnswerStorage {
  let readable: ReadonlyArray<{ readonly name: string; readonly text: string }> = [];
  /** What another version of the app saved. It stays in the file for that one. */
  let unknown: ReadonlyArray<string> = [];
  return {
    load: async () => {
      const files = await Promise.all(
        FILES.map((name) =>
          file.read(name).then(
            (text) => [{ name, text: text ?? "" }],
            () => [],
          ),
        ),
      );
      readable = files.flat();
      const lines = readable.flatMap(({ text }) => text.split("\n")).filter(Boolean);
      const answers = lines.flatMap((line) => decodeCardAnswer(line) ?? []);
      unknown = [...new Set(lines.filter((line) => decodeCardAnswer(line) === null))];
      // The second file is the newer one, so its answer to a question counts.
      return [...new Map(answers.map((answer) => [answer.requestId, answer])).values()];
    },
    save: async (answers) => {
      const [first, second] = readable;
      if (first === undefined) return;
      const text = [...unknown, ...answers.map((answer) => encodeCardAnswer(answer))].join("\n");
      await file.write(first.name, text);
      if (second === undefined || second.text === "") return;
      await file.write(second.name, "");
      readable = [first];
    },
  };
}
