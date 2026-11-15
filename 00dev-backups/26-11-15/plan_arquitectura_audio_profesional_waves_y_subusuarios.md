# Plan Maestro y Auditoría Forense de Audio Profesional: Waves SoundGrid, Subusuarios en Tiempo Real y Ruteo Multicanal

**Fecha de Reescritura y Verificación:** 15 de Noviembre de 2026  
**Ubicación:** `00dev-backups/26-11-15/plan_arquitectura_audio_profesional_waves_y_subusuarios.md`  
**Versión Base:** Talk.me `v0.60.1` (`talk-me.app_electron/package.json`)  
**Repositorio:** `https://github.com/gdjorge41-svg/talk-me.app.git` (rama `main`)  
**Principio Rector:** **La Ley de la Realidad Cruda + Ingeniería Defensiva de Murphy** — ningún diagnóstico ni parche se da por válido sobre papel o memoria; cada afirmación se coteja contra los archivos reales de la aplicación y se protege contra estados desincronizados, hardware heterogéneo y reconexiones.

---

## 1. Dictamen Estratégico: ¿Hay que actualizar GitHub y los instaladores de Windows, Mac y Linux?

### Veredicto: **SÍ. Es obligatorio subir cambios a GitHub y regenerar los tres instaladores (`Windows`, `macOS`, `Linux`).**

1. **Clientes que acceden únicamente por Navegador Web (ej. Mac navegador -> Servidor Windows):**
   * Al recargar la página HTTPS tras actualizar el servidor anfitrión, el navegador descarga automáticamente los scripts servidos desde `public/js/core/` y la vista `views/partials/main-container/control-panel.ejs`. **No requieren instalar un `.dmg` propio si solo entran como clientes web.**
2. **Estaciones que ejecutan la aplicación instalable de Escritorio (Windows, macOS, Linux):**
   * **SÍ requieren nuevos instaladores obligatoriamente** porque:
     * **Windows (`Talk-me.app_0.60.1_Setup.exe` / `Talk-me Portable 0.60.1.exe`):** Si Windows actúa como servidor anfitrión empaquetado Electron, sirve `public/`, `views/`, `modules/` y `server.js` desde su propio `app_build` interno compilado vía `talk-me.app_electron/overrides/`. Sin recompilar el instalador, la app instalada en Windows seguirá sirviendo los scripts antiguos con DSP/caché roto a cualquier Mac conectado en red local, y seguirá sufriendo la colisión de `micAssignments` y el nodo falso `sg-node-01`.
     * **macOS (`Talk-me.app_0.60.1_Installer.pkg` / `Talk-me.app_0.60.1_Setup.dmg` / `.zip`):** Requiere el parche conjunto de audio profesional (`isIOS` vs `isSafari`, ruteo multicanal `_channelMerger`, caché por `requiredChannel`) **y** las correcciones críticas de runtime/empaquetado (`bin/node` standalone, guardia V8 ABI en `initVosk()`, `storage.resolveWritablePath` en `saveBabelProtected`/`saveDictionary`, extracción ZIP64 con `tar`/`ditto`).
     * **Linux (`Talk-me.app_0.60.1_Setup.AppImage` / `Talk-me.app_0.60.1_Setup.deb`):** Debe mantenerse en paridad exacta de servidor, cliente web, ZIP64 cross-platform y empaquetado de `node` standalone.
3. **Actualización de GitHub:**
   * Los flujos `.github/workflows/build-windows.yml`, `build-mac.yml` y `build-linux.yml` compilan directamente desde el checkout del repositorio remoto (`origin/main`) mediante disparo manual (`workflow_dispatch`). Cualquier código que no esté sincronizado en `talk-me.app_electron/overrides/` y subido a GitHub **no entra en los instaladores CI/CD**.

---

## 2. Auditoría Forense de Errores Previos ("Lecciones Aprendidas para No Repetir Jamás")

Tras auditar línea a línea los commits anteriores (`d8948a50` y `9403da8d`) frente al código real en disco, se documentan **9 fallos reales** cometidos en la iteración anterior. Este registro existe precisamente para entender por qué anteriormente no bastó con "asegurar que funcionaría":

| # | Archivo Real Auditado | Error Cometido en la Iteración Previa | Consecuencia Física / Técnica Real (Murphy) | Solución Definitiva Aplicada |
| :-: | :--- | :--- | :--- | :--- |
| **1** | `public/js/core/module-audio-capture.js` | **Código muerto en `subConstraints` (`d8948a50`):** Se construyó `const subConstraints = ...` justo encima de `window.getDeviceStream ? await window.getDeviceStream(mic.deviceId, { force: false }) : navigator.mediaDevices.getUserMedia(subConstraints)`. | Como `window.getDeviceStream` existe siempre en la UI principal, la rama ternaria ejecutaba `getDeviceStream` e **ignoraba por completo `subConstraints`**. El supuesto "bypass de subusuarios" nunca se ejecutó en producción. | `startSubUserCapture` ahora calcula `reqChannel`, llama explícitamente a `window.getEliteConstraints(mic.deviceId, mic.label || '', reqChannel)` y pasa `{ force: false, requiredChannel: reqChannel, label: mic.label || '' }` a `window.getDeviceStream`. |
| **2** | `public/js/core/ui-controller-elite.js` | **Detección errónea `isSafari` en lugar de `isIOS`:** `getEliteConstraints` hacía `const isPro = !isSafari && ...`. | En **macOS Desktop Safari**, `isSafari` era `true` -> `isPro` caía a `false` -> el navegador forzaba `echoCancellation: true, noiseSuppression: true, autoGainControl: true`. En macOS, activar WebRTC AEC/NS sobre CoreAudio dispara la unidad DSP **`VoiceProcessingIO`**, que aplica filtro pasa-banda, puerta de ruido y control automático de ganancia (*ducking/pumping*: "a veces entra muy fuerte, a veces suave y filtrado"). | Se sustituye `!isSafari` por `!isIOS` estricto (`/iPhone|iPad|iPod/` + iPadOS touch `MacIntel && maxTouchPoints > 1`). En macOS Desktop (Safari/Chrome/Electron), cualquier interfaz externa o canal `> 0` obtiene `isPro = true` y bypass total de DSP. |
| **3** | `public/js/core/ui-controller-elite.js` | **Envenenamiento silencioso de caché a 2 canales:** `getDeviceStream` y `getEliteConstraints` desconocían el canal objetivo (`requiredChannel`) del subusuario. | Si el Master abría primero el dispositivo (o `'default'`) en estéreo (2 ch), `getDeviceStream` devolvía ese stream de 2 ch cacheado (`window.mediaStream` o `_deviceStreamCache`) cuando un subusuario pedía Canal 3+. Luego `startSubUserCapture` veía `requestedChannel >= realHardwareChannels` (2 >= 2) y **degradaba en silencio** al subusuario a Ch 1 o Ch 2, mezclando ganancias. | `getEliteConstraints` acepta `requiredChannel` (ignorando `talkme_caps <= 2` si el canal solicitado es mayor) y `getDeviceStream` valida `hasSufficientChannels(stream, reqCh)` antes de reciclar caché, promesas en vuelo o `window.mediaStream`. |
| **4** | `public/js/core/audio-core.js` y `server.js` | **Bucle de auto-monitorización en el emisor (`self-echo`):** `server.js` emite `io.emit('audio-stream-chunk', ...)` a todos los sockets (incluido el creador de los subusuarios) y `setupEliteTransport()` reproducía los chunks cuya propiedad `payload.rootUserId === socket.id`. | En el PC/Mac anfitrión donde estaban los micrófonos del Master y del Subusuario en tiempo real, el audio del subusuario volvía por los monitores/altavoces locales o bus del sistema mientras el micro seguía abierto -> **filtro peine (comb filtering), realimentación y activación del ducking/AGC del SO**. | `setupEliteTransport()` descarta chunks locales cuando `payload.rootUserId === socket.id && !window.allowSubUserSelfMonitor` (reversible en tiempo de ejecución si el operador activa monitorización explícita). |
| **5** | `public/js/core/ui-controller-elite.js` y `views/partials/main-container/control-panel.ejs` | **Límite artificial a 1 canal + regex dispares:** `detectChannelsForDevice` ejecutaba `if (!looksPro && count > 2) count = 1;` y el modal de subusuarios usaba su propia regex corta desconectada. | Cualquier tarjeta multipista USB/CoreAudio cuyo nombre no encajase en una lista antigua quedaba capada a 1 canal aunque tuviera 8, 16 o 32 salidas/entradas. | Regex profesional unificada globalmente en `window.PRO_AUDIO_REGEX` (incluyendo SoundGrid, Waves, Dante, MADI, DiGiCo, Ravenna, BlackHole, Loopback, Aggregate, Multi-Output, Apollo, SSL, Midas, etc.) y eliminado el cap destructivo a 1 canal. |
| **6** | `views/partials/main-container/control-panel.ejs` | **Carrera destructiva en vista previa (`Preview` vs `Save`):** `startMicPreview` usaba `getDeviceStream(..., { force: true })` (sin `requiredChannel`), omitía `mic.label` al guardar (`btnSave`), aceptaba shortcut del Master sin comprobar canales y `stopMicPreview()` mataba tracks compartidos. | Abrir el preview de un subusuario en el modal pisaba la caché global del dispositivo; guardar el subusuario sin `mic.label` impedía reconocer interfaces pro al restaurar; y cerrar/guardar el preview detenía un track que ya usaba el Master u otro subusuario. | `stopMicPreview()` comprueba que cada `MediaStreamTrack` no pertenezca a `window.mediaStream`, `_deviceStreamCache` ni `_subUserPipelines` antes de `.stop()`; `btnSave` detiene el preview antes de lanzar `startSubUserCapture` e incluye `label: deviceLabel`; el shortcut del Master verifica `channelIndex < masterChCount`; y `_testSplitter` se dimensiona al máximo real. |
| **7** | `public/js/core/module-audio-capture.js` | **Tres fallos latentes de pipeline:** (a) `setupAudioAnalysis` del Root no tenía fallback `source.channelCount` cuando Safari Desktop omitía `settings.channelCount`; (b) `startSubUserCapture` no cargaba el Worklet si Root no había corrido aún; (c) El fallback `ScriptProcessor` conectaba el micro directo a `ctx.destination` y el watchdog ignoraba pipelines en espera (`!voskSessionActive`). | Colapso a mono en Safari Mac, fallo de `AudioWorkletNode` si el operador activaba primero un subusuario, aullido de micro directo a altavoces si caía en `ScriptProcessor`, y pérdida de subusuarios tras reconexión USB. | Extraído `ensureVoskWorkletLoaded(ctx)` idempotente para Root y Subusuarios; fallback `settings.channelCount || source.channelCount || 1`; salida de `ScriptProcessor` conectada vía `silentGain` (`gain = 0`); y watchdog recuperando el pipeline vivo (`pipeline === createdPipeline`) aunque `voskSessionActive` sea falso. |
| **8** | `public/js/core/audio-core.js` y `ui-controller-elite.js` | **Carrera asíncrona de salida DAC y `_channelMerger` estático:** `getAudioDevices()` y el selector `audioOutputSelect` llamaban `updateChannelSelectors('output')` sin esperar `await applyAudioOutput(...)`, y `_channelMerger` conservaba el número de entradas del primer dispositivo (ej. 2) al conmutar después a una interfaz Waves/Focusrite de 16-32 salidas. | Seleccionar canal de salida > 2 tras cambiar de tarjeta fallaba silenciosamente o reenviaba por canales inferiores. | Creado `window.rebuildAudioOutputBus(ctx)` invocado tras cada `initAudioCtx()` y `setSinkId()` exitoso; `getAudioDevices()` y `audioOutputSelect` ahora esperan `await applyAudioOutput(...)` antes de repoblar canales; `applyAudioOutputChannel` limita al máximo real `numberOfInputs - 1`. |
| **9** | Backend (`soundgrid-client.js`, `audio-device-manager.js`, `audio-routes.js`, `server.js`) + Docs | **Nodo mock falso + colisión global de `'default'` en LAN + Trigger falso en doc:** `soundgrid-client.js` devolvía un nodo ficticio `sg-node-01` de 32 ch siempre; `audio-device-manager.js` compartía overrides de `'default'` entre Windows y Mac en la misma red; `micAssignments` colisionaba entre usuarios distintos en `'default':0`; y la doc afirmaba push automático en GitHub Actions cuando los 3 `.yml` son `workflow_dispatch`. | Dispositivos falsos de 32 canales fantasmas, mezcla de capacidades Windows/Mac en REST `/api/audio`, y falsos bloqueos de "micrófono ocupado" entre operadores remotos. | Mock SoundGrid desactivado salvo `SOUNDGRID_MOCK === '1'`; `channelOverrides` aislado por `clientKey` (`req.ip`); `micAssignments` aislado por propietario (`getMicOwnerId` / `getMicAssignmentKey`); doc corregida a `workflow_dispatch` real y commit real `d8948a50`. |

---

## 3. Contexto Histórico Heredado de `00dev-backups` (Por qué el Sistema Llegó Aquí)

El estudio de las versiones previas en `00dev-backups/` explica las decisiones acumuladas y por qué debían conservarse sus logros sin arrastrar sus efectos secundarios:

1. **Mayo 2026 (`26-05-08` a `26-05-19`):** Para compensar micrófonos integrados débiles de portátiles antiguos, se fijó ganancia `3.5x` (+10.88 dB) en `playStreamChunk()`. Eso saturaba interfaces de estudio con previos calibrados (`+4 dBu`), agravado al combinarse con el compresor `12:1` / `-3 dBFS` / `2ms` (`_masterLimiter`), generando un primer transitorio fuerte seguido de aplastamiento (-15 dB) y recuperación con soplido ("pumping"). **Se mantiene corregido a `gainNode.gain.value = 1.0` y limitador transparente (`-0.8 dBFS`, knee `10`, ratio `3.0`, attack `15 ms`, release `250 ms`).**
2. **Junio 2026 (`26-06-12` a `26-06-22`):** Para evitar bloqueos por exclusión de drivers ASIO/SoundGrid al abrir dos veces el mismo `deviceId`, se introdujo `_deviceStreamCache` y la compartición del stream multicanal maestro. **Ese acierto fallaba cuando el stream maestro inicial era estéreo (`2 ch`) y luego entraba un subusuario pidiendo canal `>= 3` (`hasSufficientChannels` faltante).**
3. **Noviembre 2026 (`26-11-02` a `26-11-05`):** En modo automático de voz en tiempo real, cada intervención abre un `streamingId` instantáneo (`streamPlayers.set`). Eso aporta latencia mínima, pero hacía que cada frase volviese a sufrir el choque con AGC/VoiceProcessingIO y con el bucle de self-echo si la captura o el receptor no estaban blindados.

---

## 4. Arquitectura Definitiva Implementada (Flujo Completo Audio Pro + Subusuarios)

```mermaid
flowchart TD
    subgraph IN["1. Adquisición Multicanal Pura (Cliente Mac / Windows / Web)"]
        A["Tarjeta Pro (Waves SoundGrid / Dante / Focusrite / Aggregate)"] --> B{"getEliteConstraints(id, label, reqCh)"}
        B -->|"isIOS == true"| C["Voz móvil iOS: restricciones seguras Safari iOS"]
        B -->|"isIOS == false (macOS Safari/Chrome, Win, Linux)"| D["isPro = true si label match PRO_AUDIO_REGEX o reqCh > 0 -> DSP OFF (echo=false, ns=false, agc=false)"]
        D --> E{"getDeviceStream(id, { requiredChannel })"}
        E -->|"Cache / Master tiene tracks >= reqCh + 1"| F["Reutiliza stream compartido sin conflicto ASIO"]
        E -->|"Canales insuficientes (< reqCh + 1)"| G["Solicita nuevo getUserMedia con min/exact ideal >= reqCh + 1"]
        F --> H["ensureVoskWorkletLoaded(ctx) -> ChannelSplitter(max) -> canal exacto"]
        G --> H
    end

    subgraph NET["2. Backend & Aislamiento LAN (server.js + modules/audio-*)"]
        H -->|"audio-stream-chunk + rootUserId"| I["server.js broadcast + micAssignments por getMicAssignmentKey(ownerId, mic)"]
        J["REST /api/audio/channels/:id"] -->|"clientKey = req.ip"| K["audio-device-manager.js: aisla 'default' Windows vs Mac"]
        L["soundgrid-client.js"] -->|"Sin SOUNDGRID_MOCK='1'"| M["discoverNodes() devuelve [] real (cero nodos fantasma)"]
    end

    subgraph OUT["3. Reproducción y Ruteo DAC Discreto (audio-core.js + ui-controller-elite.js)"]
        I --> N{"payload.rootUserId === socket.id && !allowSubUserSelfMonitor?"}
        N -- "Sí (mismo anfitrión)" --> O["Descarta eco local (cero comb-filter / cero OS ducking)"]
        N -- "No (remoto o monitor activo)" --> P["gainNode = 1.0 -> _masterLimiter (-0.8dBFS, 3:1, 15ms/250ms)"]
        P --> Q["rebuildAudioOutputBus(ctx) tras init / setSinkId -> ChannelMerger(maxChannels)"]
        Q --> R["destination (explicit / discrete) -> Salida física Ch 1..32 exacta"]
    end
```

### Detalle Técnico de las Correcciones por Archivo (Estado Real en Disco)

1. **`public/js/core/audio-core.js` (+ espejo `overrides/`):**
   * `window.rebuildAudioOutputBus(ctx = audioCtx)`: Configura `ctx.destination.channelCount = maxChannels`, `channelCountMode = 'explicit'`, `channelInterpretation = 'discrete'`, reconstruye `window._channelMerger = ctx.createChannelMerger(maxChannels)` dinámicamente al cambiar el número físico de salidas del DAC, y reconecta `(window._masterLimiter || window._masterGain)` hacia el canal guardado `Math.min(outCh, maxChannels - 1)`.
   * `gainNode.gain.value = 1.0` y compresor transparente en `_masterLimiter` (`-0.8 dBFS`, knee `10`, ratio `3.0`, attack `15 ms`, release `250 ms`).
   * Filtro anti-auto-eco en `setupEliteTransport()`: `if (payload.rootUserId === socket.id && !window.allowSubUserSelfMonitor) return;`.

2. **`public/js/core/ui-controller-elite.js` (+ espejo `overrides/`):**
   * `window.PRO_AUDIO_REGEX`: Expresión regular única compartida en todo el frontend.
   * `window.getEliteConstraints(deviceId, label = '', requiredChannel = null)`: Usa `isIOS` estricto (nunca `isSafari` Desktop), respeta `requiredChannel` para no quedar encerrado en caché `talkme_caps <= 2`, y pide `channelCount: { ideal: Math.max(targetChannels, 2) }`.
   * `window.getDeviceStream(deviceId, options = {})`: Valida `hasSufficientChannels(stream, reqCh)` tanto en caché (`_deviceStreamCache`), promesas activas (`_deviceStreamPromises`), como en `window.mediaStream` del Master.
   * `applyAudioOutput(target)` y `applyAudioOutputChannel(channelIndex)`: Invocan `window.rebuildAudioOutputBus(target)` tras `setSinkId()` y aseguran que `getAudioDevices()` / `audioOutputSelect` esperen `await applyAudioOutput(...)` antes de poblar canales de salida.
   * `detectChannelsForDevice`: Elimina el recorte `if (!looksPro && count > 2) count = 1;` y amplía el sondeo descendente `[32, 24, 16, 8, 6, 4]` usando `localStorage` (`talkme_caps_`) y `AudioContext.createMediaStreamSource().channelCount`.

3. **`public/js/core/module-audio-capture.js` (+ espejo `overrides/`):**
   * `ensureVoskWorkletLoaded(ctx)`: Carga idempotente compartida entre Root (`setupAudioAnalysis`) y Subusuarios (`startSubUserCapture`).
   * Root y Subusuarios resuelven canales con `settings.channelCount || source.channelCount || 1` (vital en Safari macOS).
   * Fallback `ScriptProcessor` aislado mediante nodo `silentGain` con `gain.value = 0` antes de conectarse a `destination`.
   * `startSubUserCapture`: Obtiene restricciones y stream con `reqChannel` y `mic.label`; el listener `ended` del track recupera el pipeline si `pipeline === createdPipeline` sin exigir `voskSessionActive === true`.

4. **`views/partials/main-container/control-panel.ejs` (+ espejo `overrides/`):**
   * Modal de subusuarios sincronizado con `window.PRO_AUDIO_REGEX`; `btnSave` incluye `label: deviceLabel` en `mic`, llama a `stopMicPreview()` **antes** de `window.startSubUserCapture(...)`; `stopMicPreview()` protege cualquier track referenciado por `window.mediaStream`, `_deviceStreamCache` o `_subUserPipelines`; `startMicPreview()` solicita `getDeviceStream(deviceId, { force: false, requiredChannel: channelIndex, label: selectedDevLabel })`, exige `channelIndex < masterChCount` para el shortcut del Master y dimensiona `_testSplitter` correctamente.

5. **`modules/soundgrid-client.js`, `modules/audio-device-manager.js`, `modules/audio-routes.js` y `server.js` (+ espejos `overrides/`):**
   * `soundgrid-client.js`: `discoverNodes()` devuelve `[]` salvo variable de entorno explícita `SOUNDGRID_MOCK === '1'`.
   * `modules/audio-device-manager.js` + `audio-routes.js`: `setDeviceChannels` y `getDeviceChannels` aceptan `clientKey` (`req.ip || req.connection?.remoteAddress || 'global'`) para aislar `'default'` entre máquinas distintas en la red local.
   * `server.js`: `getMicOwnerId` y `getMicAssignmentKey` aíslan `micAssignments` por usuario creador (`ownerId::deviceId:channel`), preservando parseo seguro con `lastIndexOf(':')`.

---

## 5. Verificación Técnica Ejecutada vs Pruebas de Campo Pendientes

### A. Verificaciones Realizadas Localmente tras la Última Edición (Observado en Máquina)
* **Paridad exacta SHA-256 Root <-> `talk-me.app_electron/overrides/`:** 8/8 archivos sincronizados e idénticos byte a byte (`audio-core.js`, `ui-controller-elite.js`, `module-audio-capture.js`, `control-panel.ejs`, `audio-device-manager.js`, `server.js`, `launcher-server.js`, `main.js`).
* **Sintaxis Node / ESM / EJS (`node v24.14.1`):**
  * CommonJS (`node -c`): Exitoso (exit code 0) en `server.js`, `pre-launch/launcher-server.js`, `talk-me.app_electron/main.js`, `modules/soundgrid-client.js`, `modules/audio-device-manager.js`, `modules/audio-routes.js`, `talk-me.app_electron/check-build-integrity.js` y sus espejos en `overrides/`.
  * ES Modules (`node --input-type=module --check`): Exitoso (exit code 0) en `audio-core.js`, `ui-controller-elite.js`, `module-audio-capture.js` y espejos.
  * Plantilla EJS (`vm.Script` sobre bloques `<script>`): Exitoso (2 bloques válidos) en `views/partials/main-container/control-panel.ejs` y espejo.
  * Script Unix (`bash -n`): Exitoso (exit code 0) en `talk-me.app_electron/prepare-build.sh`.

### B. Matriz de Validación Física en Hardware Real (A Ejecutar tras Instalar)
| Escenario Crítico | Resultado Esperado |
| :--- | :--- |
| **Mac Safari / Chrome cliente conectado a Windows Server (Interfaz pro > 2 ch)** | `getEliteConstraints` activa `isPro = true`, cero filtro `VoiceProcessingIO`, volumen lineal estable entre sílabas y entre subusuarios. |
| **Master en Ch 1 + Subusuario en Ch 3 / Ch 8 simultáneos** | `getDeviceStream` no recicla stream de 2 ch; cada uno recibe su canal físico independiente sin degradarse a Ch 1. |
| **Subusuario hablando en Modo Automático desde el mismo host** | Sin eco local ni *comb filtering* en altavoces del host (`rootUserId === socket.id`); los demás receptores reciben señal limpia `1.0x`. |
| **Cambio en caliente de salida Waves/Dante 16/32 salidas** | `rebuildAudioOutputBus()` reconstruye `_channelMerger` y `destination` al tamaño real del DAC antes de poblar el selector de canales. |
| **Windows + Mac activos simultáneamente usando su tarjeta `'default'`** | Sin falsos avisos de "micrófono en uso" (`micAssignments` por `ownerId`) ni mezcla de capacidades `'default'` (`clientKey` por IP). |

---

## 6. Comandos CMD Exactos para Subir a GitHub y Compilar Instaladores

> [!CAUTION]
> **NO ejecutes `git add -A` ni `git add .` a ciegas:** En el árbol local existen archivos de estado/licencia de ejecución modificados (`config/data/categories.json`, `pre-launch/cache_licenses_master.json`, `pre-launch/local_license.tok`, `storage/channelOverrides.json`, `storage/telemetry-queue.json`) que **NO** deben subirse por error al repositorio público/remoto. Usa el staging explícito mostrado abajo.

* *(Ampliación del 15/11/2026):* El blindaje definitivo de **Soberanía Exclusiva del Host Local (Master)** y la corrección del ciclo de vida de `#userModal` en refrescos F5 y race condition de `performJoinChat()` están documentados y verificados en `00dev-backups/26-11-15/plan_soberania_master_y_ciclo_vida_usermodal_f5.md`.

### Paso 1: Confirmar y subir cambios de código y documentación a GitHub (`origin main`)
```cmd
cd /d "f:\Talk-me\Octubre\Talk.me_v60_22-07-26  - edit - copia 09-09-2026-21-10-26"
git add public/js/core/audio-core.js public/js/core/ui-controller-elite.js public/js/core/module-audio-capture.js public/js/core/module-socket-handlers.js views/partials/main-container/control-panel.ejs modules/soundgrid-client.js modules/audio-device-manager.js modules/audio-routes.js server.js pre-launch/launcher-server.js talk-me.app_electron/main.js talk-me.app_electron/prepare-build.bat talk-me.app_electron/prepare-build.sh talk-me.app_electron/overrides/public/js/core/audio-core.js talk-me.app_electron/overrides/public/js/core/ui-controller-elite.js talk-me.app_electron/overrides/public/js/core/module-audio-capture.js talk-me.app_electron/overrides/public/js/core/module-socket-handlers.js talk-me.app_electron/overrides/views/partials/main-container/control-panel.ejs talk-me.app_electron/overrides/modules/audio-device-manager.js talk-me.app_electron/overrides/server.js talk-me.app_electron/overrides/pre-launch/launcher-server.js talk-me.app_electron/overrides/main.js
git add -f 00dev-backups/26-11-15/plan_arquitectura_audio_profesional_waves_y_subusuarios.md 00dev-backups/26-11-15/informe_forense_compilacion_mac_y_plan_maestro.md 00dev-backups/26-11-15/plan_soberania_master_y_ciclo_vida_usermodal_f5.md 00dev-backups/26-11-02/diagnostico_audio_monopalabra.md 00dev-backups/26-10-30/Documentacion_Soberania_Host_Local_Master.md
git commit -m "fix(auth,audio,build): soberania exclusiva Master, ciclo #userModal F5 sin race condition, monopalabra Vosk y audio pro"
git push origin main
```
*(Nota: la carpeta `00dev-backups/` está ignorada en `.gitignore:15`, por eso los archivos de `00dev-backups/` usan `git add -f`; omitir esa línea si solo deseas subir el código fuente).*

### Paso 2: Generar los Instaladores Multiplataforma (`v0.60.1`)
* **Imprescindible:** Los workflows `.github/workflows/build-mac.yml`, `build-linux.yml` y `build-windows.yml` están configurados con **`on: workflow_dispatch:`**. **El push NO los dispara solo.**
* En **GitHub -> Pestaña Actions**:
  1. Seleccionar **Build macOS Installer** (`build-mac.yml`) -> **Run workflow** (genera `.dmg`, `.pkg`, `.zip`).
  2. Seleccionar **Build Windows Installer (Portable & Setup)** (`build-windows.yml`) -> **Run workflow** (o compilar en Windows local como se indica abajo).
  3. Seleccionar **Build Linux Installer (AppImage & deb)** (`build-linux.yml`) -> **Run workflow**.
* **Compilación local Windows en CMD (opcional si no se usa runner de Windows):**
```cmd
cd /d "f:\Talk-me\Octubre\Talk.me_v60_22-07-26  - edit - copia 09-09-2026-21-10-26\talk-me.app_electron"
set USE_HARD_LINKS=false
call prepare-build.bat
cmd.exe /c "npx electron-builder --win --x64"
```
