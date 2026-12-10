const CLAUSE_BOUNDARY = /[.!?;\n\u3002\uff01\uff1f\uff1b]+/u;
const DIGIT = /\p{Nd}/u;
const UNCOVERED_LETTER = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;

/** True when some clause mixes a Unicode decimal digit with a letter outside the Latin script. */
export function hasUncoveredQuantitativeText(text: string): boolean {
  return text.split(CLAUSE_BOUNDARY).some((c) => DIGIT.test(c) && UNCOVERED_LETTER.test(c));
}
