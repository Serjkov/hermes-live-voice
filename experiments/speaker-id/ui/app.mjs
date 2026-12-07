import { normalizeRecording, readBase64, startRecording } from "/wav-ui.mjs";

const get = (id) => document.getElementById(id);
const capture = get("capture");
const profileForm = get("create-profile");
const formatNumber = (value, decimals = 2) => value == null ? "—" : value.toFixed(decimals);
const formatTime = (value) => new Date(value).toLocaleString("ru");
const splitLabels = { enrollment: "Регистрация", calibration: "Калибровка", test: "Тест" };
const stateLabels = { identified: "Опознан", unknown: "Неизвестный", uncalibrated: "Без порога",
  insufficient_speech: "Мало речи", no_gallery: "Пустая галерея", insufficient_gallery: "Нужны два профиля" };
const kindLabels = { short: "короткая", long: "длинная" };
let state = { profiles: [], trials: [], models: [] };
let report;
let loadResults;
let recording;
let previewUrl;
let stopMicrophone;
let ticker;
let isBusy = false;

function showStatus(message, isError = false) {
  get("status").textContent = message;
  get("status").classList.toggle("error", isError);
}

async function request(path, body) {
  const response = await fetch(`/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "X-Speaker-Lab": "1", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function updateControls() {
  const isEnrollment = capture.elements.split.value === "enrollment";
  get("conditions").hidden = isEnrollment;
  const isGuest = !isEnrollment && capture.elements.profile.value === "guest";
  get("guest-field").hidden = !isGuest;
  capture.elements.guest.required = isGuest;
  for (const control of [...profileForm.elements, ...capture.elements]) {
    if (control.type !== "submit" && control !== get("discard") && control !== get("microphone")) {
      control.disabled = isBusy || Boolean(stopMicrophone);
    }
  }
  profileForm.querySelector("button").disabled = isBusy || Boolean(stopMicrophone);
  capture.elements.save.disabled = isBusy || Boolean(stopMicrophone) || !recording;
  get("discard").disabled = !recording || isBusy || Boolean(stopMicrophone);
  get("microphone").disabled = isBusy || !navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder;
  get("microphone").textContent = stopMicrophone ? "Остановить запись" : "Начать запись";
  get("delete-trial").disabled = isBusy || !get("trials").value;
  get("benchmark").disabled = isBusy || !get("trials").value;
  get("clear").disabled = isBusy || (!state.trials.length && !state.calibration && !state.hasStaleCalibration);
  get("freeze").disabled = isBusy || !state.trials.some(({ split }) => split === "calibration");
  get("export").disabled = isBusy || !report;
}

async function act(label, operation, done) {
  if (isBusy || stopMicrophone) return;
  isBusy = true;
  updateControls();
  showStatus(label);
  try {
    await operation();
    showStatus(done);
  } catch (error) {
    showStatus(error.message, true);
  } finally {
    isBusy = false;
    updateControls();
  }
}

function updateOptions(select, options, chosen = select.value) {
  select.replaceChildren(...options.map(([id, label]) => new Option(label, id)));
  if (options.some(([id]) => id === chosen)) select.value = chosen;
}

function setCaptureOptions(chosen) {
  const isEnrollment = capture.elements.split.value === "enrollment";
  const options = [["", "Выберите участника"], ...state.profiles
    .filter(({ samples }) => isEnrollment || samples.length)
    .map(({ id, name }) => [id, name])];
  if (!isEnrollment) options.push(["guest", "Не зарегистрирован"]);
  updateOptions(capture.elements.profile, options, chosen);
  updateControls();
}

function makeButton(label, callback) {
  const button = document.createElement("button");
  button.className = "quiet";
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", callback);
  return button;
}

function renderProfiles() {
  const opened = new Set([...get("profiles").querySelectorAll("details[open]")].map((item) => item.dataset.profile));
  const entries = state.profiles.map((profile) => {
    const details = document.createElement("details");
    details.dataset.profile = profile.id;
    details.open = opened.has(profile.id);
    const title = document.createElement("summary");
    title.textContent = `${profile.name} · фраз: ${profile.samples.length} (цель 5–10)`;
    const samples = document.createElement("ul");
    for (const sample of profile.samples) {
      const item = document.createElement("li");
      item.textContent = `${formatTime(sample.createdAt)} · ${sample.session} · ${formatNumber(sample.speechSeconds)} с VAD`;
      item.append(makeButton("Удалить", () => {
        if (confirm("Удалить отпечатки этого образца для всех моделей?")) {
          act("Удаление образца…", async () => {
            await request("sample/delete", { profileId: profile.id, id: sample.id });
            await refresh();
          }, "Образец удалён.");
        }
      }));
      samples.append(item);
    }
    details.append(title, samples, makeButton("Удалить профиль и его пробы", () => {
      if (confirm("Удалить профиль, все его отпечатки и связанные записи?")) {
        act("Удаление профиля…", async () => {
          await request("profile/delete", { id: profile.id });
          await refresh();
        }, "Профиль удалён.");
      }
    }));
    return details;
  });
  get("profiles").replaceChildren(...entries);
}

function modelName(id) {
  return state.models.find((model) => model.id === id)?.name ?? id;
}

function participantName(trial) {
  return state.profiles.find(({ id }) => id === trial.profileId)?.name ?? `Гость: ${trial.guest}`;
}

function displayTable(target, title, labels, rows) {
  if (!rows.length) return;
  const heading = document.createElement("h3");
  heading.textContent = title;
  const container = document.createElement("div");
  container.className = "table-wrap";
  const table = document.createElement("table");
  const headings = table.createTHead().insertRow();
  for (const label of labels) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = label;
    headings.append(th);
  }
  const body = table.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) row.insertCell().textContent = value;
  }
  container.append(table);
  target.append(heading, container);
}

function renderResults() {
  const target = get("trial-results");
  target.replaceChildren();
  const trial = report?.results.find(({ id }) => id === get("trials").value);
  if (trial) {
    const candidate = (entry) => entry ? `${entry.name} · ${formatNumber(entry.score, 4)}` : "—";
    displayTable(target, `${participantName(trial)} · VAD ${formatNumber(trial.vadMs)} мс · запрос ${formatNumber(trial.elapsedMs)} мс`,
      ["Модель", "Окно", "Итог", "Top-1 / cosine", "Top-2 / cosine", "Margin", "Речь, с", "От начала, с", "Embedding, мс"],
      [...trial.rows, ...trial.adaptive].map((row) => [modelName(row.model),
        row.window === "adaptive" ? `Адаптивно (${row.chosenWindow ?? "отказ"})` : row.window,
        row.identifiedId ? `Опознан: ${row.top1.name}` : stateLabels[row.state],
        candidate(row.top1), candidate(row.top2), formatNumber(row.margin, 4),
        formatNumber(row.speechSeconds), formatNumber(row.audioSeconds), formatNumber(row.embeddingMs)]));
  }
  const summary = get("summary");
  summary.replaceChildren();
  const split = get("summary-split").value;
  displayTable(summary, splitLabels[split], ["Модель / тип окна", "Известных", "Гостей", "Верно",
    "Подмены", "Пропуск известных", "Ложные гости", "FPIR", "Без порога", "Недостаточно"],
  Object.entries(report?.summary[split] ?? {}).map(([key, counts]) => {
    const [model, group] = key.split("/");
    return [`${modelName(model)} · ${group}`, counts.known, counts.guests, counts.correct, counts.confusion,
      counts.missedKnown, counts.falseAccepts,
      counts.fpir === null ? "—" : `${formatNumber(100 * counts.fpir)}% (n=${counts.guests})`,
      counts.uncalibrated, counts.insufficient];
  }));
}

function renderLoad() {
  const target = get("load-results");
  target.replaceChildren();
  if (!loadResults) return;
  displayTable(target, "Повторная обработка WAV: холодный / прогретый worker",
    ["Модель", "Потоки", "Фаза", "Заданий", "p50 / p95, мс", "Embedding p95, мс", "CPU, ядра", "Пик RSS, МиБ", "Loop p95, мс"],
    loadResults.results.flatMap(({ model, concurrency, cold, warm }) =>
      [[cold, "холодная"], [warm, "прогретая"]].map(([run, phase]) => [modelName(model), concurrency, phase, run.jobs,
        `${formatNumber(run.latencyP50Ms)} / ${formatNumber(run.latencyP95Ms)}`, formatNumber(run.embeddingP95Ms),
        formatNumber(run.averageCpuCores), formatNumber(run.maxRssBytes / 2 ** 20), formatNumber(run.eventLoopLagP95Ms)])));
}

function describeCalibration() {
  if (state.calibration) {
    return `Зафиксировано правил: ${state.calibration.ruleCount} · ${formatTime(state.calibration.createdAt)}. Остальные группы — без порога.`;
  }
  if (state.hasStaleCalibration) return "Галерея или калибровочная выборка изменилась. Зафиксируйте правила заново.";
  return "До калибровки доступны кандидаты и оценки, окончательная идентификация не выносится.";
}

async function refresh({ profileId, trialId } = {}) {
  [state, report] = await Promise.all([request("state"), request("report")]);
  setCaptureOptions(profileId);
  renderProfiles();
  updateOptions(get("trials"), [["", "Выберите пробу"], ...state.trials.toReversed().map((trial) =>
    [trial.id, `${splitLabels[trial.split]} · ${participantName(trial)} · ${kindLabels[trial.kind]} · ${formatTime(trial.createdAt)}`])], trialId);
  get("calibration").textContent = describeCalibration();
  if (loadResults && !state.trials.some(({ id }) => id === loadResults.trialId)) loadResults = undefined;
  renderResults();
  renderLoad();
}

function discardRecording() {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = undefined;
  recording = undefined;
  get("audio").removeAttribute("src");
  get("audio").load();
  get("audio").hidden = true;
  get("upload").value = "";
  get("seconds").textContent = "—";
  updateControls();
}

async function preview(blob) {
  const normalized = await normalizeRecording(blob);
  discardRecording();
  recording = normalized;
  previewUrl = URL.createObjectURL(recording);
  get("audio").src = previewUrl;
  get("audio").hidden = false;
  get("seconds").textContent = `${formatNumber((recording.size - 44) / 32_000)} с`;
}

get("microphone").addEventListener("click", () => {
  if (stopMicrophone) return stopMicrophone();
  if (!capture.reportValidity()) return;
  act("Запрос микрофона…", async () => {
    discardRecording();
    const ended = () => {
      clearInterval(ticker);
      stopMicrophone = undefined;
      updateControls();
    };
    stopMicrophone = await startRecording((blob) => {
      ended();
      act("Подготовка WAV…", () => preview(blob), "Запись готова к сохранению.");
    }, (error) => {
      ended();
      showStatus(error.message, true);
    });
    const started = performance.now();
    ticker = setInterval(() => { get("seconds").textContent = `${formatNumber((performance.now() - started) / 1000, 1)} с`; }, 150);
  }, "Идёт запись. Нажмите «Остановить запись» после фразы.");
});

get("upload").addEventListener("change", (event) => {
  const [file] = event.target.files;
  if (!file) return;
  if (!capture.reportValidity()) { event.target.value = ""; return; }
  act("Чтение WAV…", () => preview(file), "Запись готова к сохранению.");
});

profileForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const { name, consent } = profileForm.elements;
  act("Создание профиля…", async () => {
    const next = await request("profile", { name: name.value, consent: consent.checked });
    capture.elements.split.value = "enrollment";
    await refresh({ profileId: next.profiles.at(-1).id });
    profileForm.reset();
  }, "Профиль создан. Можно записывать фразы.");
});

capture.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!recording) return;
  const values = capture.elements;
  act("Обработка загруженной записи…", async () => {
    const wav = await readBase64(recording);
    const profileId = values.profile.value === "guest" ? null : values.profile.value;
    const body = { wav, profileId, session: values.session.value, consent: values.consent.checked };
    let trialId;
    if (values.split.value === "enrollment") await request("sample", body);
    else {
      for (const key of ["split", "kind", "distance", "background", "delivery", "guest"]) body[key] = values[key].value;
      ({ id: trialId } = await request("trial", body));
    }
    discardRecording();
    await refresh({ trialId });
  }, "Сохранено.");
});

capture.elements.split.addEventListener("change", () => {
  capture.elements.consent.checked = false;
  setCaptureOptions();
});
capture.elements.profile.addEventListener("change", () => {
  capture.elements.consent.checked = false;
  updateControls();
});
capture.elements.guest.addEventListener("change", () => { capture.elements.consent.checked = false; });
get("discard").addEventListener("click", discardRecording);
get("trials").addEventListener("change", () => { renderResults(); updateControls(); });
get("summary-split").addEventListener("change", renderResults);
get("freeze").addEventListener("click", () => act("Подбор порогов только на калибровочных записях…", async () => {
  await request("calibration", {});
  await refresh();
}, "Пороги зафиксированы. Проверьте число доступных правил."));
get("delete-trial").addEventListener("click", () => {
  if (confirm("Удалить выбранную пробу, её WAV и оценки?")) {
    act("Удаление пробы…", async () => {
      await request("trial/delete", { id: get("trials").value });
      await refresh();
    }, "Проба удалена.");
  }
});
get("clear").addEventListener("click", () => {
  if (confirm("Удалить все WAV, результаты тестов и пороги? Голосовые профили останутся.")) {
    act("Удаление проб…", async () => {
      await request("trials/clear", {});
      await refresh();
    }, "Пробы и калибровка удалены.");
  }
});
get("benchmark").addEventListener("click", () => act("Идёт нагрузочный прогон; это может занять несколько минут…", async () => {
  const trialId = get("trials").value;
  loadResults = { trialId, ...await request("benchmark", { id: trialId }) };
  renderLoad();
}, "Нагрузочный прогон завершён."));
get("export").addEventListener("click", () => {
  const file = new Blob([JSON.stringify({ ...report, benchmark: loadResults ?? null }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = "speaker-id-report.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
act("Загрузка стенда…", () => refresh(), "Модели проверены. Выберите профиль или создайте новый.");
