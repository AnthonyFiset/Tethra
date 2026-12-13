/** A text in a shell's report as it was: `\\` is a backslash and `\xHH` a character by its number. */
export function decoded(field: string): string {
  return field.replace(/\\(?:\\|x([0-9a-fA-F]{2}))/g, (_, code?: string) =>
    code ? String.fromCharCode(Number.parseInt(code, 16)) : "\\",
  );
}
