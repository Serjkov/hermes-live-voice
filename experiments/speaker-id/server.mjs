import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { runBenchmark } from "./benchmark.mjs";
import { buildReport, fitPolicy, isCurrentPolicy } from "./evaluation.mjs";
import { models, verifyModels } from "./models.mjs";
import { createPool } from "./pool.mjs";
import { getAudioHash, openStore, profileLimit, sampleLimit, trialLimit, validateSplit } from "./store.mjs";
import { maxWavBytes } from "./wave.mjs";

const assets = new Map([
  ["/", ["ui/index.html", "text/html; charset=utf-8"]],
  ["/style.css", ["ui/style.css", "text/css; charset=utf-8"]],
  ["/app.mjs", ["ui/app.mjs", "text/javascript; charset=utf-8"]],
  ["/wav-ui.mjs", ["ui/wav-ui.mjs", "text/javascript; charset=utf-8"]],
  ["/wave.mjs", ["wave.mjs", "text/javascript; charset=utf-8"]],
]);
const maxRequestBytes = Math.ceil(maxWavBytes * 4 / 3) + 4096;
const loopback = "127.0.0.1";
const port = Number(process.env.SPEAKER_LAB_PORT ?? "8397");
const directory = resolve(process.env.SPEAKER_LAB_DATA ?? join(import.meta.dirname, "data"));

class RequestError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function reply(response, data, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}

function verifyRequest(request, pathname) {
  const host = request.headers.host;
  if (!host || !/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/u.test(host) ||
      (request.headers.origin && request.headers.origin !== `http://${host}`) ||
      request.headers["sec-fetch-site"] === "cross-site") {
    throw new RequestError("Доступ только с локальной страницы стенда.", 403);
  }
  if (pathname.startsWith("/api/") && request.headers["x-speaker-lab"] !== "1") {
    throw new RequestError("Требуется заголовок X-Speaker-Lab.", 403);
  }
}

async function readBody(request) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw new RequestError("Ожидается JSON.");
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxRequestBytes) {
      request.resume();
      throw new RequestError("Запись слишком большая.", 413);
    }
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new RequestError("Некорректный JSON.");
  }
}

function text(value, label, max = 60) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new RequestError(`Заполните поле «${label}» (до ${max} символов).`);
  }
  return value.trim().normalize("NFC");
}

function oneOf(value, values) {
  if (!values.includes(value)) throw new RequestError("Недопустимый вариант поля.");
  return value;
}

function requireConsent(body) {
  if (body.consent !== true) throw new RequestError("Подтвердите согласие участника.");
}

function extractWave(body) {
  if (typeof body.wav !== "string" || body.wav.length > maxRequestBytes ||
      body.wav.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(body.wav)) {
    throw new RequestError("Запись должна быть WAV в Base64.");
  }
  const wav = Buffer.from(body.wav, "base64");
  try {
    return { wav, hash: getAudioHash(wav) };
  } catch (error) {
    throw new RequestError(error.message);
  }
}

function getProfile(store, id) {
  const profile = store.profiles.find((item) => item.id === id);
  if (!profile) throw new RequestError("Профиль не найден.", 404);
  return profile;
}

function getTrial(store, id) {
  const trial = store.trials.find((item) => item.id === id);
  if (!trial) throw new RequestError("Запись не найдена.", 404);
  return trial;
}

function publicState(store) {
  const current = isCurrentPolicy(store.policy, store.profiles, store.trials);
  return {
    models,
    profiles: store.profiles.map(({ samples, ...profile }) => ({
      ...profile, samples: samples.map(({ id, session, createdAt, speechSeconds }) => ({ id, session, createdAt, speechSeconds })),
    })),
    trials: store.trials.map(({ id, profileId, guest, split, kind, session, conditions, createdAt, analysis }) => ({
      id, profileId, guest, split, kind, session, conditions, createdAt, wallSeconds: analysis.wallSeconds,
    })),
    calibration: current ? { createdAt: store.policy.createdAt,
      ruleCount: Object.values(store.policy.rules).filter(Boolean).length } : null,
    hasStaleCalibration: Boolean(store.policy && !current),
  };
}

async function addProfile(store, body) {
  requireConsent(body);
  if (store.profiles.length >= profileLimit) throw new RequestError("Лимит профилей достигнут.");
  const name = text(body.name, "Имя или псевдоним");
  if (store.profiles.some((profile) => profile.name.toLowerCase() === name.toLowerCase())) {
    throw new RequestError("Такое имя уже существует.");
  }
  await store.saveProfiles([...store.profiles, { id: randomUUID(), name, consentAt: new Date().toISOString(), samples: [] }]);
  return publicState(store);
}

async function enroll(store, pool, body) {
  requireConsent(body);
  const profile = getProfile(store, body.profileId);
  if (profile.samples.length >= sampleLimit) throw new RequestError("Лимит образцов профиля достигнут.");
  const session = text(body.session, "Сеанс записи").toLowerCase();
  const { wav, hash } = extractWave(body);
  try {
    validateSplit(store, { hash, profileId: profile.id, session, split: "enrollment" });
  } catch (error) {
    throw new RequestError(error.message);
  }
  const analysis = await pool.run({ wav, mode: "full" });
  const speechSeconds = analysis.rows[0].speechSeconds;
  if (speechSeconds < 2.5 || analysis.rows.some(({ embedding }) => !embedding)) {
    throw new RequestError(`Только ${speechSeconds.toFixed(2)} с сегментов речи. Запишите фразу на 5–10 с в тишине.`);
  }
  const sample = { id: randomUUID(), hash, session, speechSeconds, createdAt: new Date().toISOString(),
    embeddings: Object.fromEntries(analysis.rows.map(({ model, embedding }) => [model, embedding])) };
  await store.saveProfiles(store.profiles.map((item) => item.id === profile.id
    ? { ...item, samples: [...item.samples, sample] } : item));
  return publicState(store);
}

async function recordTrial(store, pool, body) {
  requireConsent(body);
  if (store.trials.length >= trialLimit) throw new RequestError("Лимит тестовых записей достигнут.");
  const split = oneOf(body.split, ["calibration", "test"]);
  const kind = oneOf(body.kind, ["short", "long"]);
  const session = text(body.session, "Сеанс записи").toLowerCase();
  const profile = body.profileId === null ? null : getProfile(store, body.profileId);
  if (profile && !profile.samples.length) throw new RequestError("Сначала зарегистрируйте голос этого участника.");
  const profileId = profile?.id ?? null;
  const guest = profile ? null : text(body.guest, "Псевдоним гостя");
  const conditions = {
    distance: oneOf(body.distance, ["near", "typical", "far"]),
    background: oneOf(body.background, ["quiet", "noise", "music", "tts"]),
    delivery: oneOf(body.delivery, ["natural", "soft", "emphatic"]),
  };
  const { wav, hash } = extractWave(body);
  try {
    validateSplit(store, { hash, profileId, guest, session, split });
  } catch (error) {
    throw new RequestError(error.message);
  }
  const analysis = await pool.run({ wav, mode: kind === "long" ? "windows" : "full" });
  const id = randomUUID();
  await store.addTrial({ id, profileId, guest, session, split, kind, conditions,
    hash, createdAt: new Date().toISOString(), analysis }, wav);
  return { id };
}

async function removeProfile(store, body) {
  const profile = getProfile(store, body.id);
  for (const trial of store.trials.filter(({ profileId }) => profileId === profile.id)) await store.deleteTrial(trial.id);
  await store.saveProfiles(store.profiles.filter(({ id }) => id !== profile.id));
  return publicState(store);
}

async function removeSample(store, body) {
  const profile = getProfile(store, body.profileId);
  if (!profile.samples.some(({ id }) => id === body.id)) throw new RequestError("Образец не найден.", 404);
  const remaining = profile.samples.filter(({ id }) => id !== body.id);
  if (!remaining.length && store.trials.some(({ profileId }) => profileId === profile.id)) {
    throw new RequestError("Перед удалением последнего образца удалите пробы профиля или весь профиль.");
  }
  await store.saveProfiles(store.profiles.map((item) => item.id === profile.id ? { ...item, samples: remaining } : item));
  return publicState(store);
}

function createHandler(store, pool) {
  let isBusy = false;
  const mutations = new Map([
    ["/api/profile", (body) => addProfile(store, body)],
    ["/api/profile/delete", (body) => removeProfile(store, body)],
    ["/api/sample", (body) => enroll(store, pool, body)],
    ["/api/sample/delete", (body) => removeSample(store, body)],
    ["/api/trial", (body) => recordTrial(store, pool, body)],
    ["/api/trial/delete", async (body) => {
      const trial = getTrial(store, body.id);
      await store.deleteTrial(trial.id);
      return publicState(store);
    }],
    ["/api/trials/clear", async () => {
      for (const { id } of store.trials) await store.deleteTrial(id);
      await store.savePolicy(null);
      return publicState(store);
    }],
    ["/api/calibration", async () => {
      await store.savePolicy(fitPolicy(store.profiles, store.trials));
      return publicState(store);
    }],
    ["/api/benchmark", async (body) => {
      const trial = getTrial(store, body.id);
      return runBenchmark(await store.readTrialAudio(trial.id));
    }],
  ]);
  return async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy",
      "default-src 'self'; media-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    try {
      const pathname = new URL(request.url, `http://${loopback}`).pathname;
      verifyRequest(request, pathname);
      const asset = assets.get(pathname);
      if (request.method === "GET" && asset) {
        const [file, type] = asset;
        response.writeHead(200, { "Content-Type": type });
        response.end(await readFile(join(import.meta.dirname, file)));
        return;
      }
      if (isBusy) throw new RequestError("Стенд занят. Дождитесь окончания операции.", 409);
      if (request.method === "GET" && pathname === "/api/state") return reply(response, publicState(store));
      if (request.method === "GET" && pathname === "/api/report") {
        return reply(response, buildReport(store.profiles, store.trials, store.policy));
      }
      const mutate = mutations.get(pathname);
      if (request.method !== "POST" || !mutate) throw new RequestError("Маршрут не найден.", 404);
      const body = await readBody(request);
      if (isBusy) throw new RequestError("Стенд занят. Дождитесь окончания операции.", 409);
      isBusy = true;
      try {
        reply(response, await mutate(body));
      } finally {
        isBusy = false;
      }
    } catch (error) {
      if (!(error instanceof RequestError)) console.error(`${basename(request.url ?? "")}: ${error.code ?? error.message}`);
      if (!response.headersSent) reply(response, { error: error instanceof RequestError ? error.message :
        "Операция не выполнена. Проверьте модели, ресурсы и журнал стенда." }, error.status ?? 500);
      else response.end();
    }
  };
}

try {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Invalid SPEAKER_LAB_PORT.");
  await verifyModels();
  const pool = createPool(1);
  const store = await openStore(directory);
  const server = createServer({ requestTimeout: 15_000 }, createHandler(store, pool));
  try {
    await new Promise((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(port, loopback, resolveListen);
    });
    console.log(`Speaker ID Lab: http://${loopback}:${port} (local data: ${directory})`);
  } catch (error) {
    await store.close();
    throw error;
  }
  let isClosing = false;
  async function stop() {
    if (isClosing) return;
    isClosing = true;
    try {
      await new Promise((resolveClose) => server.close(resolveClose));
      await pool.close();
    } finally {
      await store.close();
    }
  }
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => stop().catch((error) => { console.error(error.message); process.exitCode = 1; }));
  }
} catch (error) {
  console.error(error.code === "EEXIST" ? `Data directory is locked: ${directory}/lab.lock` : error.message);
  process.exitCode = 1;
}
