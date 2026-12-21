// In-browser speech to text with Whisper (open source) via Transformers.js.
// Used when the server can't run Whisper itself (e.g. on Vercel). The model is
// downloaded once from Hugging Face and cached by the browser.

import { pipeline } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2";

let transcriber = null;
let loading = null;

async function load(model) {
  if (transcriber) return transcriber;
  if (!loading) {
    loading = (async () => {
      const progress = (p) => self.postMessage({ type: "progress", data: p });
      if (self.navigator?.gpu) {
        try {
          return await pipeline("automatic-speech-recognition", model, {
            device: "webgpu",
            dtype: { encoder_model: "fp32", decoder_model_merged: "q4" },
            progress_callback: progress,
          });
        } catch (e) {
          console.warn("WebGPU Whisper failed, falling back to WASM", e);
        }
      }
      return pipeline("automatic-speech-recognition", model, { dtype: "q8", progress_callback: progress });
    })();
  }
  transcriber = await loading;
  self.postMessage({ type: "ready" });
  return transcriber;
}

self.onmessage = async ({ data }) => {
  const { id, audio, model } = data;
  try {
    const t = await load(model);
    if (!audio) return self.postMessage({ type: "result", id, text: "" });
    const out = await t(audio, { task: "transcribe", chunk_length_s: 30 });
    self.postMessage({ type: "result", id, text: (out.text || "").trim() });
  } catch (e) {
    self.postMessage({ type: "error", id, error: String(e?.message || e) });
  }
};
