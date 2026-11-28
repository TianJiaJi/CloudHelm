/** Single-line JSON data for model context. Escaping delimiters preserves the
 * decoded value without letting external text introduce prompt markup. */
export function encodePromptData(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error('Prompt data must be JSON serializable');
  return json.replace(/[<>&\u2028\u2029]/gu, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
