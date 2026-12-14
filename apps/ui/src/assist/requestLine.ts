/**
 * A line the prompt box should hand to Assist instead of the shell.
 * `# find the ten largest files` is a request. `#comment` without a space
 * stays a shell comment.
 */
export function assistRequestFromLine(text: string): string | null {
  const match = /^#\s+(\S[\s\S]*)$/.exec(text.trim());
  if (!match) return null;
  const request = match[1].trim();
  return request.length > 0 ? request : null;
}
