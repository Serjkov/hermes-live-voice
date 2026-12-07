import { parentPort } from "node:worker_threads";
import { analyzeAudio } from "./inference.mjs";

parentPort.on("message", (payload) => {
  try {
    parentPort.postMessage({ result: analyzeAudio(payload) });
  } catch (error) {
    parentPort.postMessage({ error: error.message });
  }
});
