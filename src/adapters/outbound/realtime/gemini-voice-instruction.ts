// Google publishes gender for the shared Gemini prebuilt voice catalog:
// https://cloud.google.com/text-to-speech/docs/gemini-tts
const FEMININE_VOICES = new Set([
  "achernar", "aoede", "autonoe", "callirrhoe", "despina", "erinome", "gacrux",
  "kore", "laomedeia", "leda", "pulcherrima", "sulafat", "vindemiatrix", "zephyr",
]);
const MASCULINE_VOICES = new Set([
  "achird", "algenib", "algieba", "alnilam", "charon", "enceladus", "fenrir",
  "iapetus", "orus", "puck", "rasalgethi", "sadachbia", "sadaltager", "schedar",
  "umbriel", "zubenelgenubi",
]);

export function describeGeminiVoiceGrammar(voice?: string): string {
  const name = voice?.trim().toLowerCase() ?? "";
  let agreement = "Prefer natural, gender-neutral self-reference where possible; do not infer a gender from the voice name.";
  if (FEMININE_VOICES.has(name)) {
    agreement = "When the language marks gender, use feminine grammatical agreement when speaking about yourself.";
  } else if (MASCULINE_VOICES.has(name)) {
    agreement = "When the language marks gender, use masculine grammatical agreement when speaking about yourself.";
  }
  return `Voice grammar: ${agreement} Apply this to direct replies, paraphrased results, acknowledgements, and notifications. Do not change the gender of the user, other people, or speakers in direct quotations.`;
}
