#pragma once

#if defined(_WIN32) && defined(TALKME_HAS_ASIO)

#include <string>
#include <vector>

struct AsioProbedResult {
    std::string name;
    unsigned int inputChannels = 0;
    unsigned int sampleRate = 48000;
};

// Ejecutado cuando el binario arranca con: --probe-asio "<DriverName>"
// Inicializa COM STA, carga solo ese driver ASIO, imprime TALKME_PROBE_JSON:{...} y retorna código salida.
int runAsioSingleDriverProbeCli(const std::string& driverNameUtf8);

// Enumera drivers ASIO de forma aislada (subprocesos efímeros + Job Object + caché en %LOCALAPPDATA%).
// Actualiza TALKME_ASIO_ALLOWLIST en el entorno del proceso actual para que RtAudio solo toque drivers seguros.
std::vector<AsioProbedResult> probeAsioDriversIsolated();

#endif
