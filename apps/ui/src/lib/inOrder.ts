/**
 * What is done for one name is done one after the other: each `run` starts when
 * the one before it is over, whether that went well or not.
 */
export function oneAfterAnother(): (name: string, run: () => Promise<void>) => Promise<void> {
  const last = new Map<string, Promise<void>>();
  return (name, run) => {
    const next = (last.get(name) ?? Promise.resolve()).then(run);
    const settled = next.catch(() => undefined);
    last.set(name, settled);
    void settled.then(() => {
      if (last.get(name) === settled) last.delete(name);
    });
    return next;
  };
}
