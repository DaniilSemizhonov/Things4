import { isMap, parseDocument, stringify } from "yaml";
import type { Fields } from "./model.ts";

export function readNote(content: string) {
  const opening = /^(?:\uFEFF)?---[ \t]*(\r?\n)/.exec(content);
  if (!opening) return;
  const rest = content.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closing) return;
  const yaml = parseDocument(rest.slice(0, closing.index));
  if (yaml.errors.length || !isMap(yaml.contents)) return;
  try {
    const fields: Fields = yaml.toJS();
    const body = rest.slice(closing.index + closing[0].length);
    return {
      fields, body,
      update(patch: Fields, replacementBody = body) {
        if (!Object.keys(patch).length && (!replacementBody || closing[0].endsWith("\n"))) {
          return content.slice(0, content.length - body.length) + replacementBody;
        }
        for (const [key, value] of Object.entries(patch)) {
          if (value === undefined) yaml.delete(key);
          else yaml.set(key, value);
        }
        const raw = yaml.toString().replace(/\n/g, opening[1]);
        const updated: Fields = yaml.toJS();
        for (const [key, value] of Object.entries(fields)) {
          if (!Object.hasOwn(patch, key) && !sameValue(value, updated[key])) throw new Error("linkedField");
        }
        const end = closing[0].endsWith("\n") ? closing[0] : closing[0] + opening[1];
        return opening[0] + raw + end + replacementBody;
      },
    };
  } catch {
    return;
  }
}

export function newNote(fields: Fields, body: string): string {
  return `---\n${stringify(fields)}---\n${body}`;
}

export function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  return left !== undefined && right !== undefined && stringify(left) === stringify(right);
}
