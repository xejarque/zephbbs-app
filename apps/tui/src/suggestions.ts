/** Autocomplete state of a text prompt: every known value and which of the matches is highlighted. */
export interface Suggestions {
  /** null while they are still on their way from the BBS. */
  options: string[] | null;
  /** -1 until the user picks one with the arrows. */
  highlighted: number;
  offset?: number;
}

/** Options containing what was typed, those that start with it first. */
export function matching(options: string[], typed: string): string[] {
  const needle = typed.trim().toLowerCase();
  const found = options.filter((o) => o.toLowerCase().includes(needle));
  return found.sort((a, b) => Number(b.toLowerCase().startsWith(needle)) - Number(a.toLowerCase().startsWith(needle)));
}

export function moveHighlight(suggestions: Suggestions, typed: string, delta: number): void {
  const count = matching(suggestions.options ?? [], typed).length;
  suggestions.highlighted = Math.max(-1, Math.min(count - 1, suggestions.highlighted + delta));
}

/** What enter takes: the match chosen with the arrows, else exactly what was typed. */
export function accepted(suggestions: Suggestions | undefined, typed: string): string {
  return matching(suggestions?.options ?? [], typed)[suggestions?.highlighted ?? -1] ?? typed;
}

/** What tab writes: the match chosen with the arrows, else the same name in its own case, else the first one. */
export function completion(suggestions: Suggestions | undefined, typed: string): string {
  const matches = matching(suggestions?.options ?? [], typed);
  const chosen = matches[suggestions?.highlighted ?? -1];
  return chosen ?? matches.find((m) => m.toLowerCase() === typed.trim().toLowerCase()) ?? matches[0] ?? typed;
}
