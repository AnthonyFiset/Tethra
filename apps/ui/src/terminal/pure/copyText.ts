/**
 * Text from the terminal as it should arrive on the clipboard. Programs fill
 * rows up with blanks, and a selection of everything takes in the empty rows
 * below the last output: neither is part of what the user means to copy.
 * Spaces at the end of a line and empty lines at the end of the text go;
 * everything else stays as it was printed.
 */
export function cleanCopiedText(text: string): string {
  const lines = text.split("\n").map((line) => {
    // Some platforms join the rows with CR LF.
    const eol = line.endsWith("\r") ? "\r" : "";
    let end = line.length - eol.length;
    while (end > 0 && line.charAt(end - 1) === " ") end--;
    return line.slice(0, end) + eol;
  });
  while (lines.length > 0 && /^\r?$/.test(lines[lines.length - 1])) lines.pop();
  const cleaned = lines.join("\n");
  return cleaned.endsWith("\r") ? cleaned.slice(0, -1) : cleaned;
}
