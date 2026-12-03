import {
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  CombinedAutocompleteProvider,
  type SlashCommand,
} from "@earendil-works/pi-tui";

export interface Command extends Pick<SlashCommand, "name" | "description"> {
  argumentHint?: () => string | undefined;
  submit(argument: string | undefined): void;
}

export function provider(
  complete: (
    text: string,
    force: boolean,
    signal: AbortSignal,
  ) => Promise<AutocompleteSuggestions | null>,
  commands: readonly Command[],
): AutocompleteProvider {
  const grammar = new CombinedAutocompleteProvider([], "");
  return {
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      const text = lines[cursorLine].slice(0, cursorCol);
      // Forced Tab completion and ordinary prompt paths belong to the host's filesystem.
      if (options.force || !text.trimStart().startsWith("/"))
        return complete(text, options.force ?? false, options.signal);
      const slash = commands.map(({ name, description, argumentHint }) => ({
        name,
        description,
        argumentHint: argumentHint?.(),
      }));
      return new CombinedAutocompleteProvider(slash, "").getSuggestions(
        lines,
        cursorLine,
        cursorCol,
        options,
      );
    },
    applyCompletion: (...args) => grammar.applyCompletion(...args),
    shouldTriggerFileCompletion: (...args) => grammar.shouldTriggerFileCompletion(...args),
  };
}
