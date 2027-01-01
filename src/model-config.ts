/**
 * Default chat model for Zorqen's Workers AI deployment.
 *
 * Gemma 4 26B A4B keeps multimodal input and native function calling while
 * activating only 4B parameters per forward pass. Its built-in thinking mode
 * is disabled by default, so enable it explicitly for multi-step tool use.
 */
export const CHAT_MODEL_ID = "@cf/google/gemma-4-26b-a4b-it" as const;

export const CHAT_MODEL_OPTIONS = {
  chat_template_kwargs: {
    enable_thinking: true
  }
} as const;
