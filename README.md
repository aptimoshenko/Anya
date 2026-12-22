# Anya

Монохромная ASCII-сцена: девушка танцует под музыку, которая играет у тебя.
Десктоп-приложение слушает системный звук (PipeWire monitor), веб-версия —
вкладку с плеером. Анализ, хореография и рендер — один общий TypeScript-код.

## Архитектура

```
src/core/            платформо-независимое ядро
  dsp/               FFT, HPSS, ритм (Scheirer + Ellis), гармония, AGC
  choreo/            библиотека клипов AIST++, селектор, плеер с переходами по тактам
  physics/           пружинный скелет с лимитами суставов, foot-lock, verlet волосы/подол
  scene/             контурное тело-заглушка, пустая сцена с софитами, камера-режиссёр
  render/            ASCII-постпроцесс (3×3 shape matching глифов), атлас JetBrains Mono
  state.ts           сглаживание признаков + опережающая бит-сетка
  sources/           транспорты: Electron IPC, WebSocket (dev)
src/desktop/         Electron: захват PipeWire и анализатор в main-процессе, IPC в окно
src/web/             коммерческая линия: getDisplayMedia → AudioWorklet → Worker, ноль бэкенда
tools/engine-cli/    headless-демон для отладки и тестов (synth-режим)
tools/*.py           оффлайн-пайплайн движений AIST++ → public/motions/
tests/               DSP, хореография, физика
```

Поток данных: звук → DSP (47 Гц кадры признаков) → DisplayState → хореограф
(выбор клипа на границе такта, кроссфей поз, выравнивание корня) → пружинный
скелет → foot-lock → secondary motion → контурный рендер → ASCII.

## Быстрый старт

```bash
npm install
npm run build
npm run desktop:synth     # демо-песня, без внешнего плеера
npm run desktop           # системный звук (PipeWire monitor выхода по умолчанию)
```

Клавиши: `Tab` — сырой 3D ↔ ASCII, `H` — HUD, `Esc` — выход, `F11` — fullscreen.

Dev-режимы:

```bash
npm run dev:web           # vite на 127.0.0.1:5174
npm run dev:desktop       # vite + Electron-окно поверх него
npm run dev:synth         # headless-демон с демо-песней (WS 47841)
```

## Веб-линия (для стриминг-сервисов)

```bash
npm run dev:web           # или статический хостинг dist/web после npm run build
```

Открой страницу, нажми «Начать», выбери вкладку с музыкой и включи
«Share tab audio». Захват идёт через `getDisplayMedia`, поэтому работает с
любым сервисом, включая DRM-защищённые потоки (тапается слышимый вывод,
а не защищённый поток). Звук не записывается и не отправляется на сервер.

## Библиотека движений

Движения — ретаргет реальных танцев из [AIST++](https://google.github.io/aistplusplus_dataset/)
(1408 последовательностей, 10 жанров, 60 fps). Используется `keypoints3d`
(COCO-17), без лицензионных файлов SMPL. Условия использования AIST Dance
Video Database — research/non-commercial.

```bash
npm run motions:fetch     # keypoints3d.zip (обязательно); звук треков — опционально
npm run motions:build     # ретаргет, бит-сетка, признаки, граф переходов → public/motions/
```

BPM клипа считается из движения (приземления стоп + bounce таза, high-pass и
октаво-устойчивый скоринг сетки). Если рядом лежат wav треков
(`data/aist/music/`, качаются тем же `motions:fetch`), их темп уточняет BPM.
Хоcт AIST отдаёт видео медленно, поэтому звук — не зависимость пайплайна:
без него библиотека полностью рабочая.

Формат: `rig.json` (кости Mixamo, длины, rest-направления), `index.json`
(метаданные клипов, бит-сетки, рёбра переходов), `clips/*.bin` (Float32:
корень + локальные кватернионы на кадр).

## Контракт для настоящей модели

Заглушка (`src/core/scene/body.ts`) заменяется одной загрузкой glTF/VRM:

- имена костей Mixamo: `mixamorig:Hips`, `Spine`, `Spine1`, `Neck`, `Head`,
  `LeftShoulder`, `LeftArm`, `LeftForeArm`, `LeftHand`, `LeftUpLeg`, `LeftLeg`,
  `LeftFoot`, `LeftToeBase` и правые аналоги;
- Y-up, метры, rest — T-pose, лицо смотрит в +Z;
- волосы ниже плеч и короткое платье: либо меши, привязанные к костям
  `Head` / `Hips`, либо именованные пустые узлы-якоря для verlet-слоя;
- контурный стиль: почти чёрная заливка + белый fresnel-rim + inverted hull
  (шейдеры в `body.ts`), без текстур и прорисовки лица.

Скелет, физика, хореография и ASCII работают с любой моделью, соблюдающей
контракт: они оперируют локальными кватернионами рига, а не геометрией.

Подключение модели (`src/core/scene/gltf-body.ts`, ретаргет через rest-дельты
`world_rig · inv(rest_rig) · rest_model`, контурные skinning-шейдеры + hull):

- `?model=url.glb` в адресе страницы, или
- `--model=url.glb` у десктоп-приложения, или
- `public/model.json`: `{"url": "model.glb", "secondary": true,
  "hairAnchors": ["hair_0", …]}` — `secondary: false` отключает verlet-слой,
  если модель скинит собственные волосы/платье; `hairAnchors` — именованные
  пустые узлы на кости Head для якорей прядей.

Масштаб выравнивается автоматически по росту rest-позы. При ошибке загрузки
или отсутствии костей — фолбэк на заглушку с предупреждением в консоль.
Интеграционный фикстур: `public/fixtures/Xbot.glb` (Mixamo-риг, CC0-пример
three.js); тест `tests/gltf.test.ts` проверяет ориентации костей против скелета.

Пошаговый гайд сборки своей модели (Blender офлайн или Mixamo, чек-лист
контракта, подключение, troubleshooting): **docs/MODEL_GUIDE.md**.
Проверка модели до подключения: `npm run validate:model -- path/to/model.glb`.
Арматура контракта в Blender без аккаунтов: `tools/blender_armature.py`.

## Проверки

```bash
npm run typecheck
npm test        # DSP (10) + хореография/физика (4): непрерывность переходов,
                # стабильность пружин, foot-lock, нормализация кватернионов
```

## Стек и почему он

TypeScript везде: DSP-нагрузка ~50 MFLOPs/с (<5% ядра), рендер GPU-bound,
захват звука — работа с OS API, а не математика. Один язык открывает и
десктоп (Electron), и веб-коммерцию, и встройку в Electron-приложения
стриминг-сервисов. Оффлайн-пайплайн — Python/numpy. Если профилирование
когда-нибудь потребует большего, горячий путь выносится в Rust/C++ → WASM
за тем же интерфейсом ядра.
