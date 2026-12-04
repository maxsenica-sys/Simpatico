import type { Misheard } from "./hints";

/**
 * Sound-alike words speech recognition is known to swap, per language: the starting memory. Only
 * words that change the meaning (not everyday grammar words like "their/there", which the
 * translator settles from context and which would be flagged in every other sentence). The
 * translator is only told about one when its "heard" word was just said, and only uses it when the
 * sentence makes no sense as heard and clearly does with the other word. The daily self-test and
 * the lines people report with "Not right?" add to these (kept in /data/hints.json).
 */
const pairs = (list: [string, string][]): Misheard[] => list.flatMap(([a, b]) => [{ heard: a, meant: b, added: "seed" }, { heard: b, meant: a, added: "seed" }]);

export const SEED_MISHEARD: Record<string, Misheard[]> = {
  // "yine" (again) and "iğne" (needle) sound almost the same in running speech.
  tr: pairs([["iğne", "yine"], ["hala", "hâlâ"], ["kar", "kâr"]]),
  en: pairs([["weather", "whether"], ["accept", "except"], ["affect", "effect"], ["meet", "meat"], ["wait", "weight"], ["week", "weak"], ["buy", "bye"]]),
  es: pairs([["haber", "a ver"], ["echo", "hecho"], ["vaya", "valla"], ["tubo", "tuvo"], ["casa", "caza"], ["hola", "ola"]]),
  pt: pairs([["concerto", "conserto"], ["sessão", "seção"], ["cem", "sem"], ["acento", "assento"]]),
  fr: pairs([["mère", "mer"], ["vert", "verre"], ["cent", "sans"], ["foi", "fois"]]),
  ru: pairs([["кампания", "компания"]]),
  id: pairs([["sangsi", "sanksi"], ["masa", "massa"], ["syarat", "sarat"]]),
};
