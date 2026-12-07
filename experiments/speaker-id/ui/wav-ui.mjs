import { encodeWav, maxSeconds, sampleRate } from "/wave.mjs";

const maxImportBytes = 16 * 1024 * 1024;
const contextChannels = 1;

export async function normalizeRecording(blob) {
  if (!blob.size || blob.size > maxImportBytes) throw new Error("Пустой или слишком большой файл.");
  const decoder = new OfflineAudioContext(contextChannels, 1, sampleRate);
  const decoded = await decoder.decodeAudioData(await blob.arrayBuffer());
  if (!decoded.length || decoded.duration > maxSeconds + 0.1) throw new Error(`Нужна запись до ${maxSeconds} секунд.`);
  const length = Math.min(Math.round(decoded.duration * sampleRate), maxSeconds * sampleRate);
  const context = new OfflineAudioContext(contextChannels, length, sampleRate);
  const source = context.createBufferSource();
  source.buffer = decoded;
  source.connect(context.destination);
  source.start();
  const rendered = await context.startRendering();
  return new Blob([encodeWav(rendered.getChannelData(0))], { type: "audio/wav" });
}

export function readBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",", 2)[1]);
    reader.onerror = () => reject(new Error("Не удалось прочитать запись."));
    reader.readAsDataURL(blob);
  });
}

export async function startRecording(onStop, onError) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: {
    channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
  } });
  const stopTracks = () => stream.getTracks().forEach((track) => track.stop());
  const chunks = [];
  try {
    const recorder = new MediaRecorder(stream);
    let timer;
    const stop = () => {
      if (recorder.state === "recording") recorder.stop();
    };
    recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data); };
    recorder.onstop = () => {
      clearTimeout(timer);
      stopTracks();
      onStop(new Blob(chunks, { type: recorder.mimeType }));
    };
    recorder.onerror = () => {
      clearTimeout(timer);
      stopTracks();
      onError(new Error("Запись с микрофона прервалась."));
    };
    recorder.start();
    timer = setTimeout(stop, (maxSeconds - 1) * 1000);
    return stop;
  } catch (error) {
    stopTracks();
    throw error;
  }
}
