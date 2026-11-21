# Informe Forense y Plan Maestro: Compilación Multiplataforma, Paridad Windows/macOS/Linux y Cierre de Brechas Críticas

**Fecha de Reescritura y Verificación:** 15 de Noviembre de 2026  
**Proyecto:** Talk.me `v0.60.1` (Electron Desktop Core + Pre-Launch + Audio/Vosk/MADLAD)  
**Ubicación:** `00dev-backups/26-11-15/informe_forense_compilacion_mac_y_plan_maestro.md`  
**Repositorio:** `https://github.com/gdjorge41-svg/talk-me.app.git` (rama `main`)  
**Objetivo:** Documentar con rigor forense qué falló realmente en la iteración anterior (`9403da8d`), demostrar los arreglos reales aplicados sobre los archivos del proyecto, proteger la ejecución en Windows/macOS/Linux frente a caídas nativas de ABI C++, errores `EROFS` y fallos ZIP64, y dejar listo el despliegue en GitHub e instaladores.

---

## 1. Auditoría Forense de la Iteración Anterior (Por qué no se podía confiar ciegamente en `9403da8d`)

La auditoría cruzada de los archivos reales del repositorio frente al historial Git (`git show 9403da8d`) demostró por qué el informe anterior **prometía soluciones que nunca se ejecutaron en el código real**, y dónde permanecían fallos bloqueantes en macOS y Linux:

| # | Qué afirmaba la iteración/doc anterior | Qué ocurrió realmente en el código (`git show 9403da8d` / archivos reales) | Riesgo Crítico en Producción (Murphy) | Solución Real Implementada Ahora |
| :-: | :--- | :--- | :--- | :--- |
| **1** | **"Causa Raíz 2: `getChildBinary()` en Mac de usuario final sin Homebrew usa `process.execPath`"** | Commit `9403da8d` **no modificó ni una línea de `getChildBinary()`** ni de `prepare-build.sh` ni de `prepare-build.bat`. Solo añadió un listener `serverProcess.on('exit')`. | Al faltar `node` del sistema en un Mac de usuario final, Electron se lanza a sí mismo con `ELECTRON_RUN_AS_NODE=1`. Las diferencias de V8/Pointer Compression entre Electron y Node N-API al invocar `vosk` (`ffi-napi`/`ref-napi`) provocan un **aborto nativo C++ (`SIGABRT` / Mach-O segment violation)** que ningún `try/catch` JS captura. | Paso `[5.5/6]` en `prepare-build.sh` y `prepare-build.bat` empaqueta el binario real de Node (`app_build/bin/node` / `bin\node.exe`) durante la compilación. `getChildBinary()` lo prioriza antes que al SO o a Electron, e inyecta `IS_ELECTRON_FALLBACK`. |
| **2** | **"Paso 2: Blindaje de carga y tolerancia de fallos en Vosk (`server.js`)"** | Commit `9403da8d` **tampoco tocó `initVosk()`** en `server.js`. Además, `server.js` llamaba a `initVosk()` **dos veces** durante el arranque (~líneas 880 y 1553). | Si aún cayese en fallback Electron, `require('vosk')` seguiría abortando el proceso completo de Node.js en C++ antes de abrir el puerto 3000 (pantalla negra / diálogo de error). Y en el arranque normal se duplicaba la inicialización. | `initVosk()` ahora es idempotente, elimina la llamada duplicada, y si `process.env.IS_ELECTRON_FALLBACK === '1'` evita cargar el módulo nativo `ffi-napi`/`vosk` activando degradación elegante segura para que el servidor jamás muera. |
| **3** | **"`storage.resolveWritablePath` ya protege todo `EROFS` en `server.js`"** | Solo se habían migrado `cert_ips.json`, `server.key` y `server.cert`. **`saveBabelProtected()` y `saveDictionary()`** ejecutaban `fs.existsSync` / `fs.mkdirSync` sobre `__dirname` **antes** de resolver con `storage.resolveWritablePath()`. | En `/Applications/Talk-me.app` (solo lectura en macOS), guardar el diccionario o palabras protegidas de Babel lanzaba `EROFS: read-only file system`. | Tanto `saveBabelProtected` como `saveDictionary` resuelven la ruta final mediante `storage.resolveWritablePath(rawFilePath)` antes de crear directorios o escribir JSON. |
| **4** | **"Compatibilidad del Pre-Launch (`launcher-server.js`) con descarga de modelos 2.75 GB"** | `pre-launch/launcher-server.js` ejecutaba literalmente **`tar.exe -xf ...`** para descomprimir archivos ZIP64 (`madlad400-3b-int8`). | `tar.exe` no existe ni en macOS ni en Linux; el instalador descargaba 2.75 GB y fallaba al descomprimir el ZIP64 en Pre-Launch. | `extractTargetDir` conmuta por `process.platform`: usa `tar.exe` en Windows, `tar` nativo en Linux/Unix y fallback `/usr/bin/ditto -x -k` en macOS antes de recurrir a `adm-zip`. |
| **5** | **"Sincronización estricta `overrides/` <-> raíz"** | `talk-me.app_electron/overrides/main.js` quedó desincronizado respecto a `talk-me.app_electron/main.js` en commits anteriores. | Violaba la Regla 9 de `.agents/AGENTS.md` y podía restaurar un `main.js` obsoleto durante el empaquetado si el orden de copia variaba. | Paridad binaria verificada por SHA-256 entre los 8 archivos modificados y su réplica exacta dentro de `talk-me.app_electron/overrides/`. |
| **6** | **"`madlad-daemon.js` fallaba en macOS y el push activaba CI automático"** | `madlad-daemon.js` **ya había recibido** la resolución multiplataforma (`binName`) y el fallback en `9403da8d`, pero en sentido contrario el otro documento prometía ejecución automática del CI al hacer `git push origin main`. | Creer que `git push` genera instaladores sin ir a GitHub Actions deja descargas antiguas publicadas. Los 3 workflows (`.github/workflows/build-*.yml`) usan **`on: workflow_dispatch:`**. | Documentación alineada al 100% con los archivos reales y procedimiento explícito de disparo manual en GitHub Actions. |

---

## 2. Arquitectura Definitiva de Arranque y Empaquetado Multiplataforma

```mermaid
flowchart TD
    subgraph BUILD["Fase 1: Staging Empaquetado (prepare-build.sh / prepare-build.bat)"]
        B1["Paso 4: Copia overrides/ + main.js + preload.js a app_build/"] --> B2["Paso 5: npm install --omit=dev (módulos nativos del SO runner)"]
        B2 --> B3["Paso 5.5/6: Copia binario standalone Node.js -> app_build/bin/node(.exe)"]
        B3 --> B4["Paso 6: check-build-integrity.js + electron-builder (USE_HARD_LINKS=false)"]
    end

    subgraph RUN["Fase 2: Handoff Electron en Cliente Final (Win / macOS / Linux)"]
        R1["main.js: getChildBinary() busca primero app_build/bin/node(.exe)"] -->|"Encontrado (Zero-Dependency ABI)"| R2["IS_ELECTRON_FALLBACK = '0'"]
        R1 -->|"Falta binario standalone -> usa OS node o process.execPath"| R3{"¿Cayó en process.execPath?"}
        R3 -- "Sí" --> R4["IS_ELECTRON_FALLBACK = '1'"]
        R3 -- "No" --> R2

        R2 --> R5["launcher-server.js: descarga modelos + extracción tar.exe (Win) / tar + ditto (macOS) / tar (Linux)"]
        R4 --> R5
        R5 -->|"POST start-main-server -> Handoff"| R6["server.js arranca en puerto HTTPS libre"]

        R6 --> R7{"initVosk() (una sola invocación idempotente)"}
        R7 -->|"IS_ELECTRON_FALLBACK == '1'"| R8["Guardia ABI: omite ffi-napi/vosk -> cero SIGABRT C++ -> servidor estable"]
        R7 -->|"IS_ELECTRON_FALLBACK == '0'"| R9["Carga normal Vosk + fallback elástico si falla modelo"]

        R6 --> R10["Certificados SSL + saveBabelProtected + saveDictionary via storage.resolveWritablePath -> USER_DATA_PATH (cero EROFS)"]
        R6 --> R11["madlad-daemon.js & piper-engine.js: binario Win (.exe) vs Unix o Fast-Path seguro"]
    end
```

### Detalle de Archivos Clave Modificados en el Ecosistema Build/Runtime

1. **`talk-me.app_electron/prepare-build.sh` (macOS/Linux) & `prepare-build.bat` (Windows):**
   * Se añade el **Paso `[5.5/6]`** usando `node -e` para copiar `process.execPath` al interior de `app_build/bin/node` (con permisos `chmodSync(..., 0o755)` en Unix) o `app_build\bin\node.exe` (en Windows).
   * Garantiza que tanto el instalador **macOS ARM64** (runner `macos-latest`), **Linux x64** (`ubuntu-latest`) como **Windows x64** (`windows-latest`) transporten su propio binario oficial de Node.js **LTS v22** con exactamente la misma ABI que compiló los paquetes nativos durante `npm install --omit=dev`.
2. **`talk-me.app_electron/main.js` (+ espejo `talk-me.app_electron/overrides/main.js`):**
   * `getChildBinary()` comprueba en primer lugar `path.join(__dirname, 'bin', process.platform === 'win32' ? 'node.exe' : 'node')` (tanto si `fs.existsSync(bundledNode)` se cumple en empaquetado como en staging).
   * `startLauncher()` y `startChatServer()` propagan `IS_ELECTRON_FALLBACK: isElectronFallback ? '1' : '0'` en el bloque `env` del subproceso.
   * Conserva `windowsHide: true` y el diálogo de error visible en `serverProcess.on('exit')`.
3. **`server.js` (+ espejo `talk-me.app_electron/overrides/server.js`):**
   * `initVosk()` incluye guarda de idempotencia y protección `if (process.env.IS_ELECTRON_FALLBACK === '1')` para nunca provocar aborto C++ si alguna máquina ejecuta fallback de Electron. Eliminada la segunda llamada duplicada a `initVosk()`.
   * `saveBabelProtected(data, lang)` y `saveDictionary(data, lang)` resuelven sus directorios con `storage.resolveWritablePath(...)` antes de `fs.existsSync`/`fs.mkdirSync`/`fs.writeFileSync` (cero fallos `EROFS` en macOS `/Applications`).
   * Mantiene el aislamiento de `micAssignments` por usuario (`getMicOwnerId` / `getMicAssignmentKey`) para soporte multiestación LAN.
4. **`pre-launch/launcher-server.js` (+ espejo `talk-me.app_electron/overrides/pre-launch/launcher-server.js`):**
   * En la descompresión ZIP64 dentro de `extractTargetDir`: `const isWin = process.platform === 'win32'; const tarBin = isWin ? 'tar.exe' : 'tar';` seguido en macOS de fallback nativo `/usr/bin/ditto -x -k` si `tar` falla, antes del último recurso `adm-zip`.

---

## 3. Verificación Local Ejecutada y Artefactos Resultantes (`v0.60.1`)

### Pruebas de Integridad Verificadas Localmente (`Node v24.14.1`)
1. **Sincronización Espejo (`overrides/`):** Verificada identidad criptográfica SHA-256 en los **8** archivos con réplica en `talk-me.app_electron/overrides/` (`main.js`, `server.js`, `pre-launch/launcher-server.js`, `modules/audio-device-manager.js`, `views/partials/main-container/control-panel.ejs`, `public/js/core/audio-core.js`, `ui-controller-elite.js`, `module-audio-capture.js`).
2. **Validación Sintáctica Completa:**
   * `node -c` superado en todos los archivos CommonJS de servidor, Electron, Pre-Launch y módulos audio (+ espejos).
   * `node --input-type=module --check` superado en todos los ES Modules cliente (+ espejos).
   * Validación `vm.Script` superada en ambos bloques `<script>` de `control-panel.ejs` (+ espejo).
   * `bash -n talk-me.app_electron/prepare-build.sh` superado mediante Git Bash (`exit 0`).

### Instaladores Oficiales Resultantes según `talk-me.app_electron/package.json` (`version: "0.60.1"`)
| Plataforma | Workflow GitHub Actions | Nomenclatura de Artefacto Generado |
| :--- | :--- | :--- |
| **macOS** | `.github/workflows/build-mac.yml` (`macos-latest`, Node 22) | `Talk-me.app_0.60.1_Installer.pkg`, `Talk-me.app_0.60.1_Setup.dmg` (via `create-dmg-hdiutil.sh`), `.zip` |
| **Windows** | `.github/workflows/build-windows.yml` (`windows-latest`, Node 22) | `Talk-me.app_0.60.1_Setup.exe` (NSIS) y `Talk-me Portable 0.60.1.exe` |
| **Linux** | `.github/workflows/build-linux.yml` (`ubuntu-latest`, Node 22) | `Talk-me.app_0.60.1_Setup.AppImage` y `Talk-me.app_0.60.1_Setup.deb` |

*(Regla 13 cumplida: los tres pipelines definen `USE_HARD_LINKS: "false"` y `talk-me.app_electron/package.json` conserva cero `dependencies` de producción en raíz.)*

---

## 4. Guía Operativa CMD para Subir a GitHub y Disparo de Compilación

> [!IMPORTANT]
> Usa los archivos explícitos en `git add` para evitar commitear datos de runtime modificados localmente (`config/data/categories.json`, `pre-launch/cache_licenses_master.json`, `pre-launch/local_license.tok`, `storage/channelOverrides.json`, `storage/telemetry-queue.json`).

```cmd
cd /d "f:\Talk-me\Octubre\Talk.me_v60_22-07-26  - edit - copia 09-09-2026-21-10-26"
git add public/js/core/audio-core.js public/js/core/ui-controller-elite.js public/js/core/module-audio-capture.js public/js/core/module-socket-handlers.js views/partials/main-container/control-panel.ejs modules/soundgrid-client.js modules/audio-device-manager.js modules/audio-routes.js server.js pre-launch/launcher-server.js talk-me.app_electron/main.js talk-me.app_electron/prepare-build.bat talk-me.app_electron/prepare-build.sh talk-me.app_electron/overrides/public/js/core/audio-core.js talk-me.app_electron/overrides/public/js/core/ui-controller-elite.js talk-me.app_electron/overrides/public/js/core/module-audio-capture.js talk-me.app_electron/overrides/public/js/core/module-socket-handlers.js talk-me.app_electron/overrides/views/partials/main-container/control-panel.ejs talk-me.app_electron/overrides/modules/audio-device-manager.js talk-me.app_electron/overrides/server.js talk-me.app_electron/overrides/pre-launch/launcher-server.js talk-me.app_electron/overrides/main.js 00dev-backups/26-11-15/plan_arquitectura_audio_profesional_waves_y_subusuarios.md
git add -f 00dev-backups/26-11-15/informe_forense_compilacion_mac_y_plan_maestro.md 00dev-backups/26-11-02/diagnostico_audio_monopalabra.md
git commit -m "fix(audio,build): blindaje DSP macOS Safari, monopalabra Vosk/post-roll, ruteo multicanal Waves, aislamiento LAN y runtime cross-platform"
git push origin main
```
*(Nota: `informe_forense_compilacion_mac_y_plan_maestro.md` y `diagnostico_audio_monopalabra.md` requieren `-f` porque `.gitignore:15` ignora `00dev-backups/`; omitir esa línea si solo deseas mantenerlos como documentación local).*

### Checklist Post-Push en GitHub Actions y Pruebas Físicas Mac/Windows
1. Abrir `https://github.com/gdjorge41-svg/talk-me.app/actions` y lanzar manualmente (`Run workflow` en rama `main`):
   * `Build macOS Installer` (`build-mac.yml`)
   * `Build Windows Installer (Portable & Setup)` (`build-windows.yml`)
   * `Build Linux Installer (AppImage & deb)` (`build-linux.yml`)
2. En **macOS real**, verificar que el paquete instalado contenga `Contents/Resources/app/bin/node`, supere el *handoff* del Pre-Launch hasta `#userModal` sin pantalla negra, permita guardar diccionario/Babel sin error `EROFS` y descargue/extraiga `madlad400-3b-int8` sin fallar por `tar.exe`.
3. En **Windows + Mac con tarjetas multipista (Waves SoundGrid / CoreAudio)**, comprobar flujo continuo en tiempo real de subusuarios y conmutación dinámica de canales de entrada/salida 1–32.

---

## 5. Actualización Forense (21/11/2026): Selector de Carpeta de Modelos en Pre-Launch (`darwin` / `linux`)

### Diagnóstico
- **Síntoma en macOS:** Al abrir Pre-Launch (`launch.html`), ni la ruta de almacenamiento de **modelos de voz** ni la de **modelos de traducción** abrían el selector de carpetas.
- **Causa raíz:** El endpoint `POST /api/select-folder` en `pre-launch/launcher-server.js` ejecutaba incondicionalmente `powershell -Command ...` (`Shell.Application`), binario inexistente en macOS y Linux.

### Solución Implementada
- **`pre-launch/launcher-server.js` (+ espejo `talk-me.app_electron/overrides/pre-launch/launcher-server.js`):**
  - `win32`: mantiene `powershell` (`Shell.Application`).
  - `darwin` (macOS): ejecuta `osascript -e 'POSIX path of (choose folder with prompt "Selecciona la carpeta para guardar los modelos")'`, gestionando la cancelación del usuario (`-128` / `User canceled`) y normalizando la barra final.
  - `linux`: ejecuta `zenity --file-selection --directory` con fallback a `kdialog --getexistingdirectory`.
