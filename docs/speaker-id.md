# Sunny Speaker ID MVP

Speaker ID — отключённая по умолчанию персонализация на шлюзе Hermes Live Voice для Gemini. Голосовое совпадение не даёт прав и не изолирует семейную память. До включения убедитесь, что участники согласны передавать имя и ID Gemini и Hermes для персонализации. Модель и отпечатки работают локально; метаданные подтверждённого запроса могут сохраниться в закрытом состоянии фоновой задачи или у провайдера.

## Установка и перенос профилей

Под тем же OS-пользователем, что запускает gateway:

```bash
umask 077
speaker_dir="$HOME/.hermes/hermes-live/speaker-id"
mkdir -p "$speaker_dir"
release=https://github.com/k2-fsa/sherpa-onnx/releases/download
curl -fL "$release/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx" \
  -o "$speaker_dir/cam.onnx"
curl -fL "$release/asr-models/silero_vad.onnx" -o "$speaker_dir/silero_vad.onnx"
(
  cd "$speaker_dir" || exit
  sha256sum -c <<'HASHES'
53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b  cam.onnx
9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6  silero_vad.onnx
HASHES
)
```

Для разработки используйте `npm ci` и `npm run build`; команда CLI в примерах — `node dist/cli.js`. В npm-установке опциональный пакет `sherpa-onnx-node@2.0.3` устанавливается вместе с HLV при наличии поддерживаемого нативного пакета. Не используйте `--omit=optional` при включении функции. Веса и профили не входят в пакет. Для существующего Linux-сервиса см. [обновление и откат](#обновление-существующего-sunny-в-linux-lxc).

Импортируйте **регистрационный** `experiments/speaker-id/data/profiles.json` с машины, где проходило испытание. Экспорт `speaker-id-report.json` не содержит отпечатков.

```bash
hermes-live speaker-id import /private/path/to/profiles.json
hermes-live speaker-id list
```

Импорт сохраняет UUID и имя, переносит все образцы CAM++ и проверяет версию предобработки, размер 192 и нормализацию каждого вектора. Нужны минимум **два** профиля с образцами, иначе шлюз отвечает нейтрально. Для новых образцов используйте существующую регистрацию в Speaker Lab, затем повторите импорт: он добавляет записи и заменяет существующие по UUID. Отсутствие профиля в импорте не означает его удаление. Управление локально, без отдельного API:

```bash
hermes-live speaker-id rename <speaker-id> "Новое имя"
hermes-live speaker-id remove <speaker-id>
```

Каталог обновляется атомарно под lock, с правами `0600`. Изменения вступают в силу после перезапуска gateway; активные сессии не меняют галерею посреди реплики. При аварийном завершении CLI удаляйте `profiles.json.lock` только убедившись, что другой оператор не пишет каталог. Не помещайте регистрационный каталог, отчёты и резервные копии в Git.

## Включение и настройки

Укажите `SPEAKER_ID_ENABLED=true` **в конфигурации тестового Gemini gateway**: в окружении запуска, либо как `"SPEAKER_ID_ENABLED": "true"` в [managed config](setup.md#configuration). `.env` проекта автоматически не загружается. Для сборки из исходников после импорта:

```bash
SPEAKER_ID_ENABLED=true node dist/cli.js serve
```

Не запускайте второй шлюз с тем же портом или файлом состояния задач. Для уже настроенного тестового сервиса примените managed config командой `hermes-live service restart`.

| Параметр | По умолчанию / назначение |
|---|---|
| `SPEAKER_ID_ENABLED` | `false`; включается только с `HERMES_LIVE_PROVIDER=gemini`. |
| `SPEAKER_ID_MODEL` | `~/.hermes/hermes-live/speaker-id/cam.onnx`; при переопределении нужен абсолютный путь и совместимый checkpoint с указанным хешем. |
| `SPEAKER_ID_VAD_MODEL` | `~/.hermes/hermes-live/speaker-id/silero_vad.onnx`; проверяется SHA-256. |
| `SPEAKER_ID_PROFILES` | `~/.hermes/hermes-live/speaker-id/profiles.json`; абсолютный путь для процессов и команд управления. |
| `SPEAKER_ID_CHECKPOINTS` | JSON: `[{"seconds":1.5,"cosine":0.55,"margin":0.25},{"seconds":2.5,"cosine":0.60,"margin":0.30},{"seconds":4,"cosine":0.60,"margin":0.30}]`. До шести возрастающих точек с первой не ранее 1,5 с. В managed config JSON массива указывается как строка с экранированными кавычками. |
| `SPEAKER_ID_MAX_BUFFER_MS` | `16000`; длительность буфера на сессию. Минимум на 500 мс больше последней контрольной точки. |
| `SPEAKER_ID_MAX_PENDING_FRAMES` | `24`; глобальный предел необработанных кадров. Дополнительно до четырёх на сессию и до секунды PCM в одном кадре анализа. При перегрузке очищается состояние распознавания, аудио Gemini продолжает поступать. |
| `SPEAKER_ID_JOB_TIMEOUT_MS` | `1500`; зависший worker отключается до следующего запуска gateway. |
| `SPEAKER_ID_DIAGNOSTICS` | `false`; включает структурированные события при `HERMES_LIVE_LOG_LEVEL=debug`. |

## Что происходит во время разговора

Шлюз ответвляет уже проверенный PCM16 mono 16 кГц, не ожидая вычислений. Общий дочерний процесс использует один экземпляр CAM++ и отдельные Silero VAD/буферы на клиентские сессии. Нормализация PCM, модель, усреднение профилей и cosine совпадают со стендом; распознавание прекращает вычисления на первой принятой точке. Для атрибуции требуется один непрерывный сегмент Silero: если Gemini объединяет несколько сегментов, шлюз возвращает `unknown`. Стенд, напротив, склеивает сегменты целого файла, а его адаптивная оценка может использовать полное короткое окно. Такие оценки нельзя напрямую переносить на голосовой поток.

Gemini должен передать обе границы по шкале входного PCM. Шлюз сопоставляет начало Silero с `ACTIVITY_START` и принимает только уже вычисленное контрольное окно внутри `ACTIVITY_END`. `audio.end` сам по себе не подтверждает реплику. Новая активность микрофона инвалидирует ещё доступное имя до ответа worker. Speaker ID учитывает кадр при отправке через фактический сокет Gemini; кадр предыдущего взаимодействия relay не участвует в атрибуции. Если Gemini не отдаёт пригодные смещения, изменился формат PCM или Barge-in повторно отправил начало речи на новый сокет, шлюз использует `unknown` до новой шкалы потока (`audio.end` и новый PCM либо новая сессия). Короткий ответ не получает имя предыдущего говорящего. Выходное аудио не подаётся в распознавание; пока по оценке шлюза работает динамик и ещё 300 мс после, входной микрофон не анализируется. Barge-in в Gemini продолжает работать, но может не получить имени. По одному микрофону нельзя надёжно отличить смену голоса без паузы, запись чужого голоса, вокал или дальнее эхо.

- **Gemini:** опциональный `get_current_speaker` возвращает имя и UUID только при подтверждённой атрибуции текущей реплики. Шлюз не отправляет самостоятельный запрос генерации; при вызове инструмента есть обычный обмен «вызов — ответ». Инструкция разрешает один вызов перед тем, как назвать собеседника, и требует нейтрального обращения при `unknown`. Дубликат с тем же ID не получает закешированное имя. Для передачи контекста Hermes этот вызов не нужен.
- **Hermes:** gateway фиксирует контекст при приёме tool call и добавляет его в `instructions` сохранённого чата или конкретной фоновой задачи. Для follow-up используется контекст нового запроса; при переносе отменённого, не отправленного в Hermes задания сохраняется его исходный контекст. `profileId`, `userLabel`, `sessionKey` и права не меняются. Персональные файлы Hermes не редактируются, аудио Speaker ID не архивирует.

## Проверка через Xiaozhi Desktop

1. Используйте тестовый экземпляр существующего Xiaozhi relay с Hermes Live backend, направленным на тестовый gateway. Подключите Desktop к **этому тестовому** Xiaozhi endpoint/OTA с уже согласованной аутентификацией. Изменять протокол, код relay или прошивку не требуется.
2. Убедитесь по журналу, что `Speaker ID ready` сообщает не меньше двух профилей. Одной сессией проверьте длинную фразу первого участника и длинную фразу второго без переподключения. Для явной проверки спросите «как ты ко мне сейчас обратишься?» в достаточно длинной фразе; инструмент Gemini проверяет атрибуцию текущего запроса.
3. Проверьте незнакомого гостя, короткое «да», перебивание, приглушение музыки, silent success и обычный follow-up. При `unknown` обращение нейтральное. Для проверки Hermes попросите делегировать обычный безопасный вопрос или фоновое тестовое задание. Внешний Gemini/Hermes стенд нужен, чтобы подтвердить поведение моделей вживую.

Для журнала сервиса временно задайте `SPEAKER_ID_DIAGNOSTICS=true` и `HERMES_LIVE_LOG_LEVEL=debug` в окружении **gateway**; для ручного запуска уровень читается из окружения процесса. События содержат UUID сессии, номер реплики, длительность/пороговую точку, оценки, причину отклонения, время и признак смены. Имена, ID профилей, отпечатки и PCM не выводятся в диагностику Speaker ID.

```bash
hermes-live service logs | grep -F 'Speaker ID'
# При ручном запуске:
SPEAKER_ID_ENABLED=true SPEAKER_ID_DIAGNOSTICS=true HERMES_LIVE_LOG_LEVEL=debug \
  node dist/cli.js serve
```

Стартовые пороги выбраны по калибровке, не по независимому тесту: `CAM++` — основной кандидат, ошибки на новых голосах, реальном Xiaozhi PCM и воспроизводимой музыке нужно оценить отдельно. При отсутствии модели, несовместимом каталоге или сбое дочернего процесса шлюз не задерживает голос и использует `unknown`.

## Обновление существующего Sunny в Linux LXC

1. Работайте от имени владельца тестовой службы. Запишите фактические пути Node, CLI, managed config и `HERMES_LIVE_TASK_STATE_FILE`, включая переопределения службы. В типовой установке конфиг — `$HOME/.hermes/hermes-live/config.env`, state — `$HOME/.hermes/hermes-live/tasks-v1.json`. Проверьте конфигурацию запуска локально:

   ```bash
   unit=dev.hermes-live-voice.gateway.service
   systemctl --user show "$unit" -p FragmentPath -p DropInPaths -p ExecStart -p TimeoutStopUSec
   uname -m
   getconf GNU_LIBC_VERSION
   command -v flock
   ```

2. Соберите проверенный снимок исходников командой `npm pack --pack-destination /private/artifacts`. Сохраните путь к прежнему CLI; сборка со Speaker ID и предыдущий Sunny могут показывать одинаковый `--version`, поэтому сверяйте именно артефакт. На LXC установите архив **в отдельный** закрытый каталог, без `--omit=optional`, используя тот же Node, что у службы:

   ```bash
   umask 077
   release_dir=$(mktemp -d "$HOME/.hermes/hermes-live/sunny-speaker-id.XXXXXX")
   npm install --prefix "$release_dir" --omit=dev /private/artifacts/hermes-live-voice-1.3.0-rc.2.tgz
   (cd "$release_dir" && node -e 'const s = require("sherpa-onnx-node"); if (s.version !== "2.0.3") process.exit(1); console.log(s.version)')
   new_cli="$release_dir/node_modules/hermes-live-voice/dist/cli.js"
   node "$new_cli" --version
   ```

3. Перенесите регистрационный `profiles.json` приватным каналом во временный закрытый каталог. Установите и сверьте хеши двух моделей по разделу [установка и перенос профилей](#установка-и-перенос-профилей). Импортируйте каталог с тем же конфигом, что у службы (`config` ниже — его фактический абсолютный путь). Проверьте минимум два профиля; не публикуйте вывод команды:

   ```bash
   HERMES_LIVE_CONFIG_FILE="$config" node "$new_cli" speaker-id import /private/transfer/profiles.json
   HERMES_LIVE_CONFIG_FILE="$config" node "$new_cli" speaker-id list
   ```

4. Выберите окно остановки **только шлюза**. Сверьте незавершённые работы с Hermes и не повторяйте операции с `unknown`. Выполните `systemctl --user stop "$unit"` и убедитесь, что файл задач не открыт другим шлюзом или операторской командой. Сделайте закрытые копии актуального state (если есть), managed config и точного старого определения сервиса с его переопределениями. Запишите путь к копиям. Оставьте прежний CLI установленным. В существующий JSON managed config добавьте `"SPEAKER_ID_ENABLED": "true"`; укажите `SPEAKER_ID_MODEL`, `SPEAKER_ID_VAD_MODEL` и `SPEAKER_ID_PROFILES`, если выбраны нестандартные пути. Сохраните прежние параметры Gemini, Hermes, relay и права файла.

5. Сохраните изменение запуска отдельным drop-in (подставьте фактические абсолютные пути; сохраните остальные настройки службы):

   ```ini
   # ~/.config/systemd/user/dev.hermes-live-voice.gateway.service.d/90-speaker-id.conf
   [Service]
   ExecStart=
   ExecStart="/absolute/path/to/node" "/absolute/path/to/new/dist/cli.js" serve
   ```

   ```bash
   systemctl --user daemon-reload
   systemctl --user start "$unit"
   systemctl --user status "$unit" --no-pager
   journalctl --user-unit="$unit" --since="5 minutes ago" --no-pager
   HERMES_LIVE_CONFIG_FILE="$config" node "$new_cli" check
   ```

   Для отладки временно добавьте в drop-in `Environment=HERMES_LIVE_LOG_LEVEL=debug`, в managed config — `"SPEAKER_ID_DIAGNOSTICS": "true"`; выполните `daemon-reload` и `systemctl --user restart "$unit"`. Ищите `Speaker ID ready` и причины `unknown`. Выполните проверку Xiaozhi выше, затем уберите временную диагностику и перезапустите gateway. Для отказа от персонализации достаточно отключить `SPEAKER_ID_ENABLED` и перезапустить текущую сборку.

### Откат бинарника без отката inbox

Предыдущий Sunny на `90802ce` читает записи v1 строгой схемой: если есть `speakerContext`, он отвергнет файл целиком. Новый Sunny читает прежние записи. Отключение опции не удаляет поле из уже принятых задач. Для бинарного отката на `90802ce` проведите офлайн-преобразование копии **текущего** состояния.

1. `systemctl --user stop "$unit"`; убедитесь, что писателей нет. Не останавливайте Hermes. Сохраните закрытую копию текущего файла (отдельно от копии перед обновлением). Если файла нет, преобразование пропустите. Сопоставьте активные и неопределённые работы с Hermes; уже выполненные внешние действия откатом не отменяются.
2. В том же файловом томе подготовьте копию без единственного нового поля. Ниже `state`, `config`, `old_node` и `old_cli` — фактические абсолютные пути. Перед заменой используйте **старый** CLI для валидации. Не продолжайте при ненулевом коде любой команды.

   ```bash
   umask 077
   staging=$(mktemp -d "$(dirname "$state")/.speaker-id-rollback.XXXXXX")
   "$old_node" --input-type=module - "$state" "$staging/tasks-v1.json" <<'JS'
   import { readFileSync, writeFileSync } from "node:fs";
   const [, , source, target] = process.argv;
   const document = JSON.parse(readFileSync(source, "utf8"));
   if (document.schemaVersion !== 1 || !Array.isArray(document.tasks)) {
     throw new Error("Unexpected task state schema");
   }
   for (const task of document.tasks) delete task.speakerContext;
   writeFileSync(target, JSON.stringify(document) + "\n", { flag: "wx", mode: 0o600 });
   JS
   HERMES_LIVE_CONFIG_FILE="$config" HERMES_LIVE_TASK_STATE_FILE="$staging/tasks-v1.json" \
     "$old_node" "$old_cli" tasks unresolved
   mv -- "$staging/tasks-v1.json" "$state"
   ```

3. Восстановите прежний managed config и уберите только добавленный `90-speaker-id.conf`. На `90802ce` постоянный файл `.lock` уже совместим; оставьте его на месте. Для версии до перехода на Linux `flock` требуется отдельная проверка формата состояния и файла блокировки.
4. Выполните `systemctl --user daemon-reload`, затем `systemctl --user start "$unit"` и проверьте `ExecStart`, журнал, `check` прежним CLI и состояние inbox. Прежняя сборка продолжит сопровождать доступные Hermes runs; задания, ожидавшие отправки, потеряют атрибуцию. Каталог и веса можно оставить в закрытом каталоге. Удаление профиля не удаляет данные, уже переданные внешним провайдерам или попавшие в резервные копии.

## Карта изменений

- `src/adapters/outbound/speaker-id/`: дочерний процесс и протокол IPC, общая со стендом обработка embeddings, оценка checkpoint, приватный каталог.
- `src/application/live-gateway/speaker-session.ts`, `live-gateway-session.ts`, `ports/realtime-model.port.ts`, `tool-definitions.ts`, `src/adapters/inbound/http/server.ts`, `src/adapters/outbound/realtime/gemini-live.adapter.ts`, `src/live-provider-smoke.ts`: привязка к сессии, проверенный PCM и чтение актуального результата Gemini.
- `src/domain/speaker.ts`, `src/domain/tasks/task.ts`, `src/application/live-gateway/ports/task-supervisor.port.ts`, `src/application/task-supervisor/task-supervisor.ts`: сериализация метаданных и снимки для Hermes.
- `src/config.ts`, `src/speaker-config.ts`, `src/cli.ts`, `src/cli/managed-config.ts`, `src/cli/speaker-id.ts`, `.env.example`: конфигурация и локальные команды.
- `experiments/speaker-id/inference.mjs` и `evaluation.mjs`: переиспользуют общие вычисление и сравнение отпечатков.
- `test/speaker-id.test.ts`, `test/live-websocket.test.ts`, `scripts/package-smoke.mjs`, `package*.json`, `tsconfig*.json`, `.gitignore`, `CHANGELOG.md`, `docs/setup.md` и этот документ: проверки, сборка, упаковка и документация.
