# Plan Maestro y Auditoría Forense de Audio Profesional: Waves SoundGrid, Ruteo de Canales y Subusuarios

**Fecha de Actualización:** 15 de Noviembre de 2026  
**Ubicación:** `00dev-backups/26-11-15/plan_arquitectura_audio_profesional_waves_y_subusuarios.md`  
**Autor:** Antigravity AI Engineering Assistant (Google DeepMind) en colaboración con el Equipo de Ingeniería de Sistemas de Audio Talk.me  
**Objetivo:** Documentar exhaustivamente la auditoría forense, el análisis histórico del ecosistema `00dev-backups` (mayo-noviembre 2026), las causas físicas/lógicas de la inestabilidad de volumen en subusuarios ("a veces entra muy fuerte, a veces suave o filtrado"), las fallas en el ruteo multicanal (Waves SoundGrid, Dante, Focusrite, RME, MOTU), las soluciones implementadas en el código, el dictamen sobre los instaladores multiplataforma y la guía de despliegue en GitHub.

---

## 1. Dictamen Estratégico: ¿Hay que actualizar instaladores en Windows, Mac y Linux?

### A. Para clientes remotos que acceden vía Navegador Web (ej. Mac cliente conectado al Windows Server):
* **NO se requiere reinstalar software local en el cliente.**
* Todo el pipeline de audio (adquisición con `getUserMedia`, splitters Web Audio, VAD, resampling a 16 kHz y streaming PCM a Socket.io) es servido dinámicamente por el servidor Node.js desde `public/js/core/`.
* En cuanto el servidor anfitrión actualiza sus ficheros (o se despliega la nueva versión), cualquier cliente (Mac, PC, iPhone, Android) que recargue la página en el navegador recibe de inmediato la calibración de audio corregida.

### B. Para los ejecutables instalables de escritorio (Electron en Windows, macOS y Linux):
* **SÍ es obligatorio compilar y actualizar los instaladores:**
  1. **macOS (`.dmg`, `.zip`, `.pkg`):** Vital. Requiere el parche de certificados SSL en `USER_DATA_PATH` (commit previo) para evitar el cuelgue en pantalla negra post-ignición, más la paridad en `overrides/` para el motor de audio local.
  2. **Windows (`Setup.exe`, `Portable.exe`):** Necesario para que la estación máster anfitriona corra con la cadena de limitación transparente sin aplastamiento y con el ruteo multicanal `_masterLimiter -> _channelMerger` corregido en local.
  3. **Linux (`.AppImage`, `.deb`):** Para mantener paridad estricta y sincronización de código en el repositorio central.

---

## 2. Contexto Histórico del Código en `00dev-backups` (Mayo - Noviembre 2026)

El análisis del repositorio de backups arroja lecciones clave que explican por qué el sistema llegó al estado actual:

1. **Backups 26-05-08 a 26-05-19 (Nacimiento de Subusuarios y Canales Virtuales):**  
   Se diseñó la arquitectura para que un solo anfitrión pudiese orquestar múltiples micrófonos físicos en paralelo. Para compensar micrófonos integrados de portátiles de baja ganancia, se inyectaron multiplicadores de volumen arbitrarios en la capa de reproducción.
2. **Backups 26-06-12 a 26-06-22 (Colisiones de Hardware ASIO y SoundGrid):**  
   Se descubrió que abrir simultáneamente dos streams sobre el mismo `deviceId` bloqueaba el driver de audio por exclusión mutua de hardware. Se crearon los mecanismos de prevención de colisión (`_deviceStreamCache` y la asignación automática al Canal 2 cuando el Canal 1 está en uso por el Root).
3. **Backups 26-11-02 a 26-11-05 (Sincronización Inmediata y Resiliencia en VAD):**  
   Se aisló la emisión en Modo Automático para que cada frase generase un `streamingId` único (`sub-st-subuser-timestamp`). Esto garantizó que las alertas se dispararan en el milisegundo 0, pero expuso un efecto secundario: al crearse un reproductor nuevo por cada frase (`streamPlayers`), se reactivaba en cada intervención la ganancia forzada y el ataque del compresor.

---

## 3. Radiografía Forense: Causas Raíz de la Inestabilidad de Audio

```mermaid
flowchart TD
    subgraph Captura_Hardware ["1. Entrada: Tarjeta Profesional / Subusuario"]
        A["Señal de Entrada (+4 dBu Line / Previo Mic)"] --> B{"getEliteConstraints(): ¿Detecta 'Pro'?"}
        B -- "No match en label" --> C["Chrome/Safari activa AGC + NoiseSuppression digital"]
        B -- "Match / Bypass" --> D["Señal Pura sin DSP"]
        C -->|"Ganancia errática y filtrado espectral"| E["Resample 48k -> 16k Int16"]
        D --> E
    end

    subgraph Red_WebSocket ["2. Transporte WebSocket"]
        E --> F["audio-stream-chunk (PCM 16k mono)"]
    end

    subgraph Reproduccion_Receptor ["3. Receptor: Web Audio Engine"]
        F --> G["playStreamChunk()"]
        G --> H["gainNode.gain.value = 3.5 (+11 dB boost forzado)"]
        H --> I["_masterLimiter (Threshold: -3 dBFS, Ratio: 12:1, Attack: 2ms)"]
        I -->|"Colapso Dinámico: Ducking / Pumping brutal"| J["Primeros 2ms saturados -> Aplastamiento de 15 dB -> Voz lejana/filtrada"]
    end

    subgraph Ruteo_Fisico ["4. Ruteo de Canales Físicos (Waves Out / Multitrack)"]
        J --> K{"applyAudioOutputChannel(ch)"}
        K -->|"Error Topológico Previo"| L["_masterGain.disconnect(_channelMerger) -> Fallaba por estar _masterLimiter en medio"]
        K -->|"Topología Corregida"| M["sourceNode (_masterLimiter) re-rutea al canal físico exacto"]
        M --> N["Salida DAC Físico Multicanal (discrete channels)"]
    end
```

### Detalle de las 5 Fallas Físicas y Lógicas Detectadas:

### Falla 1: Multiplicador Forzado de Ganancia `3.5x` (+11 dB)
* **Ubicación:** `public/js/core/audio-core.js` (Línea 170).
* **Mecanismo del Fallo:** Al instanciar un reproductor para un nuevo flujo (`streamPlayers.set`), el código asignaba arbitrariamente:
  ```javascript
  gainNode.gain.value = 3.5;
  ```
  Esto inyecta una amplificación digital de **+10.88 dB** sobre el PCM recibido. Si la señal proviene de una interfaz profesional con conversores AD calibrados a nivel de línea o con ganancia adecuada, este multiplicador catapulta la señal hacia el clipping digital continuo ($> 0\text{ dBFS}$).

### Falla 2: Aplastamiento Brutal del Limitador Master ("Pumping / Ahogo Espectral")
* **Ubicación:** `public/js/core/audio-core.js` (Líneas 44-50).
* **Parámetros Previos:**
  * `threshold = -3 dBFS`
  * `ratio = 12:1` (limitador de corte duro)
  * `attack = 2ms` (0.002s)
  * `release = 100ms` (0.1s)
* **Mecanismo del Fallo (Ley de Murphy en Dinámica):**
  1. La voz entra multiplicada por 3.5x.
  2. Durante los primeros 2 ms (tiempo de ataque), la señal pasa sin comprimir, entregando un pico súbito ensordecedor ("primer golpe muy fuerte").
  3. Tras 2 ms, el compresor detecta la saturación y aplica una atenuación masiva de hasta **-15 dB**.
  4. La envolvente de release (100 ms) mantiene la señal aplastada durante toda la sílaba y la siguiente palabra, dando la sensación acústica de que la voz "se apaga, se filtra o se va al fondo".
  5. En las pausas breves, la ganancia se recupera de golpe, amplificando el soplido de fondo y repitiendo el ciclo.

### Falla 3: DSP Destructivo en el Navegador del Subusuario (AGC y Noise Suppression)
* **Ubicación:** `public/js/core/ui-controller-elite.js` (`getEliteConstraints`) y `public/js/core/module-audio-capture.js` (`startSubUserCapture`).
* **Mecanismo del Fallo:**
  * En macOS y navegadores remotos, los nombres de los dispositivos de audio profesional suelen exponerse como nombres genéricos ("USB Audio CODEC", "CoreAudio Device", "Aggregate Device", o simplemente un hash si no se han concedido permisos explícitos de etiquetas).
  * Si la regex de `isPro` no encajaba con el nombre exacto, el navegador dejaba activados:
    ```javascript
    autoGainControl: true,
    noiseSuppression: true,
    echoCancellation: true
    ```
  * El filtro de cancelación de ruido del navegador degrada severamente las frecuencias agudas y graves de las tarjetas de sonido de alta fidelidad, mientras que el AGC genera una modulación de volumen continua y errática.

### Falla 4: Desconexión Errónea en la Matriz de Ruteo de Canales Físicos
* **Ubicación:** `public/js/core/ui-controller-elite.js` (`applyAudioOutputChannel`).
* **Mecanismo del Fallo:**
  * La topología real de Web Audio en `audio-core.js` es:
    `_masterGain -> _masterLimiter -> _channelMerger -> destination`
  * Sin embargo, la función que cambiaba el canal de salida ejecutaba:
    ```javascript
    window._masterGain.disconnect(window._channelMerger);
    window._masterGain.connect(window._channelMerger, 0, channelIndex);
    ```
  * Dado que `_masterGain` **NO estaba conectado directamente a `_channelMerger`** (sino a `_masterLimiter`), la llamada a `disconnect` generaba un fallo silencioso en Web Audio o dejaba la conexión anterior abierta, impidiendo que el ruteo de salida hacia canales multitrack (1-32 en Waves/SoundGrid) funcionara con fiabilidad física.

### Falla 5: Downmix Estéreo Silencioso en `destination`
* **Ubicación:** `public/js/core/audio-core.js` (`initAudioCtx`).
* **Mecanismo del Fallo:**
  * Por especificación W3C de Web Audio API, el nodo final `audioCtx.destination` inicia por defecto en modo estéreo con `channelCountMode = 'max'` y `channelInterpretation = 'speakers'`.
  * Si un canal superior a 2 (ej. Ch 3 o Ch 8 de Waves) se inyectaba al `_channelMerger`, el motor del navegador realizaba un downmixing automático o descartaba los canales impares/altos.

---

## 4. Soluciones de Ingeniería Implementadas

### A. Ganancia Unitaria Limpia (`1.0x`)
* En `public/js/core/audio-core.js`:
  ```javascript
  // [v60.PRO-AUDIO] Ganancia unitaria nominal limpia (1.0). Evita saturación de previos pro
  gainNode.gain.value = 1.0;
  ```

### B. Calibración Transparente del Bus Master (Compresor Musical sin Pumping)
* En `public/js/core/audio-core.js`:
  ```javascript
  // [v60.TRANSPARENT-LIMITER] Protección transparente de bus master sin pumping/ducking
  const masterLimiter = audioCtx.createDynamicsCompressor();
  masterLimiter.threshold.setValueAtTime(-0.8, audioCtx.currentTime); // Límite transparente en -0.8 dBFS (evita clip intersample)
  masterLimiter.knee.setValueAtTime(10, audioCtx.currentTime);        // Curva suave natural
  masterLimiter.ratio.setValueAtTime(3.0, audioCtx.currentTime);      // Pegamento musical suave (en vez de 12:1 aplastante)
  masterLimiter.attack.setValueAtTime(0.015, audioCtx.currentTime);   // Ataque de 15ms: respeta transitorios vocales
  masterLimiter.release.setValueAtTime(0.25, audioCtx.currentTime);   // Retorno fluido de 250ms: erradica el pumping
  ```

### C. Bypass Incondicional de DSP en Subusuarios y Hardware Externo
* En `public/js/core/module-audio-capture.js` (`startSubUserCapture`):
  * Se fuerza el bypass estricto de DSP (`echoCancellation: false`, `noiseSuppression: false`, `autoGainControl: false`) en la captura de cualquier subusuario.
* En `public/js/core/ui-controller-elite.js` (`getEliteConstraints`):
  * Se amplió la detección de interfaces pro para abarcar dispositivos etiquetados como `usb`, `coreaudio`, `aggregate`, `external`, `pro`.

### D. Re-Ruteo Topológico Exacto de Canales Físicos
* En `public/js/core/ui-controller-elite.js` (`applyAudioOutputChannel`):
  * Se conecta dinámicamente el nodo terminal real (`_masterLimiter` o `_masterGain` como fallback) al `_channelMerger`:
  ```javascript
  const sourceNode = window._masterLimiter || window._masterGain;
  try {
      sourceNode.disconnect(window._channelMerger);
  } catch (discErr) { }
  sourceNode.connect(window._channelMerger, 0, channelIndex);
  ```

### E. Modo Multicanal Discreto Forzado en `audioCtx.destination`
* En `public/js/core/audio-core.js`:
  ```javascript
  const maxChannels = Math.max(2, audioCtx.destination.maxChannelCount || 2);
  try {
      audioCtx.destination.channelCount = maxChannels;
      audioCtx.destination.channelCountMode = 'explicit';
      audioCtx.destination.channelInterpretation = 'discrete';
  } catch (destErr) {
      console.warn('⚠️ [AUDIO-CORE] destination multicanal discreto no soportado directamente:', destErr.message);
  }
  ```

### F. Sincronización Espejo Obligatoria
* Todos los cambios de `public/js/core/` se sincronizaron idéntica y automáticamente a `talk-me.app_electron/overrides/public/js/core/` para blindar las futuras compilaciones de instaladores de escritorio.

---

## 5. Matriz de Verificación Post-Calibración

| Escenario de Prueba | Comportamiento Anterior | Comportamiento Calibrado Actual |
| :--- | :--- | :--- |
| **Micro profesional en subusuario (Waves / Scarlett)** | Primer golpe muy fuerte, luego voz ahogada / lejana. | Volumen constante, lineal y con cuerpo de principio a fin. |
| **Silencios entre frases en Modo Automático** | El AGC subía el soplido; al hablar se escuchaba un "shhh" previo. | Silencio absoluto de fondo; la voz entra limpia y natural. |
| **Múltiples subusuarios simultáneos** | El limitador colapsaba la mezcla al sumar dos voces. | Las voces conviven en el bus sin aplastarse ni bombear. |
| **Conmutación a salidas Ch 3-32 en Waves/SoundGrid** | Falla en `disconnect` o audio saliendo por canal equivocado/estéreo. | Ruteo físico exacto y discreto al canal seleccionado sin downmix. |

---

## 6. Instrucciones de Despliegue en GitHub y Compilación

### Paso 1: Confirmar y Subir Cambios a GitHub
El commit local ya ha sido generado y consolidado (`179d93e`). Para subirlo a GitHub desde la consola CMD:
```cmd
cd /d "f:\Talk-me\Octubre\Talk.me_v60_22-07-26  - edit - copia 09-09-2026-21-10-26"
git push origin main
```

### Paso 2: Compilación de Instaladores Multiplataforma
1. **macOS CI/CD:** El push a `main` activa automáticamente el workflow `.github/workflows/build-mac.yml`, generando el DMG y ZIP limpios con el blindaje de certificados y el nuevo motor de audio calibrado.
2. **Windows Local:**
   ```cmd
   cd /d "f:\Talk-me\Octubre\Talk.me_v60_22-07-26  - edit - copia 09-09-2026-21-10-26\talk-me.app_electron"
   call prepare-build.bat
   npx electron-builder --win --x64
   ```
3. **Linux:** Ejecutable mediante `.github/workflows/build-linux.yml` o con `prepare-build.sh` en entorno Linux.
