// Each role's startup thinking target, clamped to the conversation's model.

import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { defineDoc } from "@earendil-works/pi-durable";
import type { Role } from "./models.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** What each target runs at until `/thinking-defaults` says otherwise; a model without thinking clamps
 * it to `off`. */
export const DEFAULT_THINKING_LEVEL: ModelThinkingLevel = "high";

export type ThinkingDefaults = Partial<Record<Role, ModelThinkingLevel>>;

export const ThinkingDefaultsDoc = defineDoc<ThinkingDefaults>({
  kind: "key.thinking",
  version: 2,
  scope: "session",
  initial: () => ({}),
  // Changed rarely and tiny: store each change as a base, never a long delta chain.
  checkpointWhen: () => true,
});
