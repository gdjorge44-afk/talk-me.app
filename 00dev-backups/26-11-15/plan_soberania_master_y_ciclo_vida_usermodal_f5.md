# Plan Ejecutado y Auditoría Forense: Soberanía Exclusiva del Master y Ciclo de Vida de `#userModal` en Refrescos (F5)

**Fecha de Ejecución y Verificación:** 15 de Noviembre de 2026  
**Ubicación:** `00dev-backups/26-11-15/plan_soberania_master_y_ciclo_vida_usermodal_f5.md`  
**Módulos Modificados (con paridad SHA-256 en `talk-me.app_electron/overrides/`):**
- `server.js` -> `talk-me.app_electron/overrides/server.js`
- `public/css/styles.css` -> `talk-me.app_electron/overrides/public/css/styles.css`
- `public/js/core/ui-controller-elite.js` -> `talk-me.app_electron/overrides/public/js/core/ui-controller-elite.js`
- `public/js/core/module-socket-handlers.js` -> `talk-me.app_electron/overrides/public/js/core/module-socket-handlers.js`

---

## 1. Causas Raíz Identificadas (Ley de Murphy)

### A. Refresco F5 saltaba `#userModal` e impedía cambiar nombre/categoría
1. `saveLocalSession()` escribía en `sessionStorage.setItem('talkme_active_session', ...)` (que sobrevive a F5 / Cmd+R en la misma pestaña) guardando erróneamente `currentCategories` (todo el catálogo global de categorías de la sala) en lugar de `selectedCategories` (la categoría real elegida por el usuario).
2. Al recargar la página, `DOMContentLoaded` encontraba `restoreLocalSession()` no nulo, **ocultaba `#userModal` (`userModal.classList.add('hidden')`)** y ejecutaba `performJoinChat('auto-join-startup')`, impidiendo al usuario cambiar su nombre o categoría.
3. En `_onConnect()` (`module-socket-handlers.js`) y `visibilitychange` (`ui-controller-elite.js`), si `#userModal` seguía visible o acababa de cargar, la lectura de `restoreLocalSession()` disparaba auto-join sin interacción del usuario.
4. Además, `_restoreMasterIdentity(true)` podía sobrescribir `#usernameInput` tras un evento `master-status` tardío si el usuario ya estaba editando su nombre.

### B. Pantalla vacía al entrar tras F5 ("entra al chat sin contenido y sin conectar")
1. En `DOMContentLoaded`, `initSocket()` arrancaba el handshake asíncrono (`window.socket.connected === false`) y seguidamente `performJoinChat('auto-join-startup')` ocultaba `#userModal`.
2. `performJoinChat()` esperaba `await window.hardwareIgnitionPromise` (~20–50 ms cuando los permisos estaban cacheados) y **mutaba `joinState = 'JOINING'` y `lastJoinEmitAt = Date.now()` ANTES de verificar `if (window.socket && window.socket.connected)`**. Como el socket aún no había completado el handshake HTTPS/WSS, `join-chat` y `get-messages` nunca se emitían.
3. Unos milisegundos después el socket conectaba, `_onConnect()` fijaba `joinState: 'IDLE'` e invocaba `performJoinChat('socket-reconnect')`, pero **el Flood Control (`if (now - lastJoin < 1500) return;`) abortaba la reconexión**. Resultado: `#userModal` oculto y sala completamente vacía sin usuarios ni mensajes.

### C. Brechas en la Soberanía Exclusiva del Master ("El Master SOLO es quien inicia el servidor")
1. En `server.js`, el bloque previo de `isVestingMaster`, `claim-master` y CRUD de categorías (`add-category`, `edit-category`, `delete-category`) podía otorgar mando o permisos a clientes remotos si la sala estaba vacante, si conocían el nombre del Master o si enviaban `SUPER_MASTER_NAME`.
2. Existía un segundo listener `socket.on('disconnect', ...)` tras un primer listener que ya ejecutaba `users.delete(socket.id)`, provocando que `categoriesData.masterId` quedara huérfano apuntando al `socket.id` muerto tras un F5 del Master.

---

## 2. Soluciones Implementadas (Verificadas en Disco)

### Paso 1: `server.js` (Soberanía Única del Host + Limpieza F5)
- **`isSocketHostMachine(socket, data = null)` (~L200):** Unifica la verificación de máquina anfitriona comprobando IP local del kernel (`isHostMachineIp(cleanIp)`), `data.hostToken` / `data.sessionToken` y `socket.handshake.auth.hostToken` contra `process.env.ELECTRON_HOST_TOKEN`.
- **`broadcastMasterStatus(targetSocket = null)` (~L1051) y `categories-config` (~L3452):** Emiten por socket `isHostMachine: isSocketHostMachine(s)` para que cada cliente conozca de forma autoritativa si está corriendo en el ordenador anfitrión que inició el servidor.
- **Endpoints QR / Wi-Fi (`/api/access-qr-data`, `/api/save-wifi-config`):** Validan `socketId === categoriesData.masterId`, `isHostApp` o `isHostMachineIp(cleanReqIp)`.
- **Primer `disconnect` (~L3305):** Cuando el socket Master se desconecta sin otro socket propio para handover, libera `categoriesData.masterId = null` antes de `broadcastMasterStatus()`.
- **`join-chat` (~L3462):**
  - Purga proactiva de sockets previos de la misma pestaña (`sameTab` vía `tabToken`) o navegador anfitrión (`isElectronHost && same sessionToken`) o sockets muertos antes de validar duplicados y ocupación de Master.
  - Bloqueo estricto `!isElectronHost && (isAttemptingMasterRecovery || isReservedSuperMaster)` con `join-error` (`MASTER_OCCUPIED`).
  - Validación `DUPLICATE_USER` insensible a mayúsculas/objetos y segura frente al mismo `sessionToken` en recargas F5.
  - **Soberanía exclusiva (`isVestingMaster` ~L3738):** Exige `Boolean(isElectronHost && (...))`. **Ningún cliente remoto puede convertirse en Master ni siquiera en sala vacante.**
- **Eventos de administración (`claim-master`, `add-category`, `edit-category`, `delete-category`, `update-room-pin` ~L5361–L5552):** Restringidos a `isSocketHostMachine(socket, data)` / `categoriesData.masterId === socket.id`. Se preserva `isElectronHost` y `ELECTRON-SOVEREIGNTY` para `talk-me.app_electron/check-build-integrity.js`.

### Paso 2: `public/js/core/ui-controller-elite.js`
- **`performJoinChat(reason)` (~L778):**
  - Timeout defensivo de `2500 ms` (`Promise.race`) sobre `window.hardwareIgnitionPromise`.
  - Comprobación `if (!window.socket || !window.socket.connected)` **ANTES** de mutar `joinState` y `lastJoinEmitAt`; si está desconectado, agenda un único `once('connect')` sin activar el Flood Control.
  - Exención de Flood Control para `'manual-login'`, `'socket-reconnect'` y `*-deferred`, y recuperación automática si `manual-login` quedó atascado `> 4000 ms` en `JOINING`.
  - Envía `tabToken` (`sessionStorage.getItem('talkme_tab_token')`) y `hostToken` (`sessionStorage.getItem('talkme_host_token')`).
- **`saveLocalSession()` (~L1136):** Guarda `selectedCategories` normalizado (nunca `currentCategories`).
- **`DOMContentLoaded` (~L2977–L3080):**
  - Elimina el bypass de `auto-join-startup`. **SIEMPRE se detiene en `#userModal`** (`userModal.classList.remove('hidden')`, `currentUsername = ''`, `joinState = 'IDLE'`), usando `activeSession || savedPrefs` solo para pre-rellenar `#usernameInput`, `#pinInput` y `#categorySelect` (normalizando objetos legacy `{id, name}`).
  - Listeners en `#usernameInput` y `#categorySelect` (`window._loginUserTouched = true`) para que `_restoreMasterIdentity()` nunca sobrescriba una edición manual del usuario.
- **`visibilitychange` (~L4492):** Solo restaura o re-sincroniza en segundo plano cuando `#userModal` ya está oculto (`!isLoginModalOpen`).
- **`initSocket()` (~L5045):** Envía `{ auth: { hostToken } }` en el handshake Socket.IO cuando existe `talkme_host_token` (inyectado por `talk-me.app_electron/preload.js`).

### Paso 3: `public/js/core/module-socket-handlers.js`
- **`_onConnect()` (~L90):** Solo dispara `performJoinChat('socket-reconnect')` si `#userModal` está oculto (`!isLoginModalOpen`) y `window.currentUsername` ya está activo en RAM.
- **`_onJoinError()` (~L210):** Resetea `window.currentUsername = ''` además de `joinState = 'IDLE'` y mantiene `#userModal` visible.
- **`_onMasterStatus(status)` (~L230) y `_onCategoriesConfig(data)` (~L1601):** Evalúan `isLocalHostAuthority` (`window.isHostMachine || window.isElectronHost || window.isElectronApp || electronAPI`). En clientes remotos (`!isLocalHostAuthority`), `window.isMaster` y `window.isMasterCandidate` se mantienen estrictamente en `false` en todo momento.
- **`_onJoinSuccess(data)` (~L411):** Llama a `window.saveLocalSession()` después de fijar `window.selectedCategories`, `window.isMaster` y `window.isMasterCandidate`.

---

## 3. Verificaciones Ejecutadas Tras la Última Edición

1. **Paridad Exacta SHA-256 (`Root <-> talk-me.app_electron/overrides/`):**
   - `server.js`: `B50CC22C8F8199BD25E196376F0347D034540CF99C4D18448D93F44ABBFCCB12` (`True`)
   - `public/js/core/ui-controller-elite.js`: `FC3F00041C63DF6F311A3C6532615F2C427D5922B80B56F013A3D377A00480A6` (`True`)
   - `public/js/core/module-socket-handlers.js`: `48DDF92AFBCD9CF4ABD4E34CD8C52A688C5827E4037BA486391B74B7FCDF87B1` (`True`)
2. **Sintaxis y Marcadores de Integridad:**
   - `node -c server.js` y `node -c talk-me.app_electron\overrides\server.js`: **exit 0**.
   - `node --input-type=module --check` sobre `ui-controller-elite.js`, `module-socket-handlers.js` y sus espejos en `overrides/`: **exit 0**.
   - Marcadores requeridos por `talk-me.app_electron/check-build-integrity.js` (`isElectronHost` y `ELECTRON-SOVEREIGNTY`): **`integrity_tokens: true`**.

---

## 4. Iteración de Refinamiento: Alineación Estética en `#userModal` y Coexistencia Multi-Usuario en el Mismo Equipo (Host Local)

**Fecha de Ejecución y Verificación:** 16 de Noviembre de 2026  

### 4.1 Ajuste Estético (`public/css/styles.css` L2332–L2417)
- **Problema:** `#userModal .btn-manage-cat-login` tenía `position: absolute; right: 36px; top: 50%; transform: translateY(-50%);`, quedando solapado dentro de `#categorySelect` a la izquierda del chevron en lugar de situarse fuera y después del selector, además de romper la alineación vertical con `#btnToggleLoginPin`.
- **Solución:**
  - `#userModal .cat-select-row` mantiene `display: flex; align-items: center; gap: 8px;`.
  - `#userModal .talkme-select-container` pasa a `flex: 1 1 auto; width: auto; min-width: 0;`.
  - `#userModal .btn-manage-cat-login` vuelve al flujo flex **después** de `#categorySelect` (`position: relative; right: auto; top: auto; transform: none; z-index: 20; width: 36px; height: 40px; margin-right: 6px; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center;`).
  - Con `#userModal .login-toggle-pin-btn` posicionado en `right: 8px; width: 32px; height: 32px;`, el centro horizontal de ambos iconos queda alineado exactamente a `24px` del borde derecho del formulario en el eje vertical.

### 4.2 Ajuste Funcional: Coexistencia Multi-Usuario en el Mismo Equipo + Master Único + Refresco F5 por Pestaña
- **Causas Raíz Identificadas:**
  1. **`server.js` (`[F5-CLEANUP]`):** `const sameHostBrowser = isElectronHost && clientToken && existingUser.sessionToken === clientToken;` expulsaba (`io.sockets.sockets.get(uid).disconnect(true)`) a cualquier otra pestaña abierta en el mismo navegador del Host porque `localStorage.getItem('talkme_session_token')` se comparte entre todas las pestañas del mismo origen.
  2. **`server.js` (`isMasterTakeover` y `DUPLICATE_USER`):** `isMasterTakeover` permitía que una pestaña secundaria en la máquina Host arrebatara el rol Master o adoptara el usuario Master solo por tener `isElectronHost === true`; además, la exención de `DUPLICATE_USER` usaba `clientToken` (`localStorage` compartido) en lugar de `clientTabToken` (`sessionStorage` aislado por pestaña).
  3. **`public/js/core/ui-controller-elite.js` y `public/js/core/module-socket-handlers.js`:** Al abrir una segunda pestaña en el mismo equipo, `localStorage` pre-rellenaba el nombre del Master y activaba `isMasterCandidate = true` aunque el Master ya estuviera activo en la pestaña 1; adicionalmente, para usuarios no-Master, `_onJoinSuccess` borraba `sessionStorage.removeItem('talkme_last_username')` y `talkme_last_category`, impidiendo recuperar sus propias credenciales al refrescar con F5.

- **Soluciones Aplicadas:**
  - **`server.js` (~L3490–L3560, L3733–L3745):**
    - Eliminado `sameHostBrowser` de `[F5-CLEANUP]`: solo purga sockets muertos o sesiones previas de la **misma pestaña** (`isDeadSocket || sameTab` vía `clientTabToken`).
    - Exención de `VALIDACIÓN DE DUPLICADO (Nombre + Categoría)` atada estrictamente a `clientTabToken` (`existingUser.tabToken === clientTabToken`), permitiendo múltiples usuarios distintos simultáneos desde pestañas/navegadores del mismo equipo Host e impidiendo suplantaciones entre pestañas.
    - `isMasterTakeover` restringido a `isElectronHost && masterIsOffline && (clientClaimsMaster || !categoriesData.masterUsername || categoriesData.masterId === socket.id)`.
  - **`public/js/core/ui-controller-elite.js` (~L878, L1155, L2988, L3066):**
    - `performJoinChat` envía `isMasterCandidate: Boolean(window.isMasterCandidate || window.isMaster)` en `join-chat`.
    - `saveLocalSession()` persiste en `sessionStorage` (`talkme_active_session`, `talkme_last_username`, `talkme_last_category`, `talkme_last_pin`) para **todos** los usuarios de cada pestaña, y reserva la escritura en `localStorage` (`talkme_last_user_session`) exclusivamente para el Master (`window.isMaster === true`).
    - `window._restoreMasterIdentity()` incorpora `_applyPrefillCategory()` (resolviendo categorías por ID o nombre), restaura la identidad propia de la pestaña desde `sessionStorage` tras F5 para cualquier usuario, y solo usa `localStorage` cuando `forceLocalStorage && window.isMasterCandidate` es verdadero.
    - `DOMContentLoaded` limpia `?transitioning=true` de la URL mediante `window.history.replaceState` tras la transición desde el Launcher y elimina el pre-relleno incondicional desde `localStorage` (`savedPrefs`).
  - **`public/js/core/module-socket-handlers.js` (~L230, L503, L1668):**
    - `_onMasterStatus(status)` y `_onCategoriesConfig(data)` detectan `isThisTabMasterSession` e `isDifferentTabUser`: si el Master ya está conectado (`status.hasMaster === true`) en otra pestaña, fijan `window.isMasterCandidate = false` en las pestañas secundarias del Host y limpian cualquier pre-relleno previo del nombre Master no tocado por el usuario.
    - `_onJoinSuccess(data)` conserva `talkme_last_username` y `talkme_last_category` en `sessionStorage` para todos los usuarios (habilitando reconexión limpia tras F5 en `#userModal`), restringiendo `localStorage` únicamente al Master (`data.isMaster`).

### 4.3 Verificación Automática y Paridad Espejo (`15/15 INVARIANTS PASSED` + 4/4 SHA-256 Match)
- **Validación de Sintaxis JavaScript (`vm.Script` / `vm.SourceTextModule`):** **`PASS`** en los 6 archivos JS modificados (raíz y espejos).
- **Paridad Espejo Obligatoria (`Root <-> talk-me.app_electron/overrides/`):** **`MATCH`** (`4/4` hashes SHA-256 idénticos) en:
  - `server.js`
  - `public/css/styles.css`
  - `public/js/core/ui-controller-elite.js`
  - `public/js/core/module-socket-handlers.js`
- **Auditoría de Invariantes de Arquitectura:** **`15/15 INVARIANTS PASSED`** confirmando alineación flex/eje vertical en `#userModal`, ausencia de `sameHostBrowser`, aislamiento por `tabToken`, exclusividad del Master único y persistencia por pestaña en `sessionStorage` para refrescos F5.


