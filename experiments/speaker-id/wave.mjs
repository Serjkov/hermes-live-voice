export const sampleRate = 16_000;
export const maxSeconds = 16;
export const headerSize = 44;
export const maxWavBytes = headerSize + maxSeconds * sampleRate * 2;

// The lab's wire format is canonical WAV. Browser imports are decoded and
// normalized before upload, so native inference only sees bounded PCM16 mono.
export function readPcmBytes(wav) {
  if (wav.length <= headerSize || wav.length > maxWavBytes || wav.length % 2 !== 0 ||
      typeof wav.readUInt32LE !== "function" ||
      wav.toString("ascii", 0, 4) !== "RIFF" || wav.readUInt32LE(4) !== wav.length - 8 ||
      wav.toString("ascii", 8, 16) !== "WAVEfmt " || wav.readUInt32LE(16) !== 16 ||
      wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 ||
      wav.readUInt32LE(24) !== sampleRate || wav.readUInt32LE(28) !== sampleRate * 2 ||
      wav.readUInt16LE(32) !== 2 || wav.readUInt16LE(34) !== 16 ||
      wav.toString("ascii", 36, 40) !== "data" || wav.readUInt32LE(40) !== wav.length - headerSize) {
    throw new Error("Expected canonical mono PCM16 WAV at 16 kHz, up to 16 seconds.");
  }
  return wav.subarray(headerSize);
}

export function encodeWav(samples) {
  const wav = new ArrayBuffer(headerSize + samples.length * 2);
  const bytes = new DataView(wav);
  bytes.setUint32(0, 0x52494646); // RIFF
  bytes.setUint32(4, wav.byteLength - 8, true);
  bytes.setUint32(8, 0x57415645); // WAVE
  bytes.setUint32(12, 0x666d7420); // fmt
  bytes.setUint32(16, 16, true);
  bytes.setUint16(20, 1, true);
  bytes.setUint16(22, 1, true);
  bytes.setUint32(24, sampleRate, true);
  bytes.setUint32(28, sampleRate * 2, true);
  bytes.setUint16(32, 2, true);
  bytes.setUint16(34, 16, true);
  bytes.setUint32(36, 0x64617461); // data
  bytes.setUint32(40, samples.length * 2, true);
  samples.forEach((value, index) => {
    const clipped = Math.max(-1, Math.min(1, value));
    bytes.setInt16(headerSize + index * 2, Math.round(clipped * (clipped < 0 ? 32768 : 32767)), true);
  });
  return wav;
}
