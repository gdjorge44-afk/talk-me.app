#if defined(_WIN32) && defined(TALKME_HAS_ASIO)

#include "asio_isolated_prober.h"

#include <windows.h>
#include <shlobj.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <sstream>
#include <unordered_map>

// Cabeceras Steinberg ASIO SDK
#include "asiosys.h"
#include "asio.h"
#include "asiodrivers.h"

namespace fs = std::filesystem;

namespace {

struct DllSignature {
    std::wstring path;
    uint64_t writeTime = 0;
    uint64_t fileSize = 0;
    bool valid = false;
};

struct CacheEntry {
    std::string dllPathUtf8;
    uint64_t writeTime = 0;
    uint64_t fileSize = 0;
};

std::string wideToUtf8(const std::wstring& w) {
    if (w.empty()) return {};
    int len = WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), nullptr, 0, nullptr, nullptr);
    std::string out(len, '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), out.data(), len, nullptr, nullptr);
    return out;
}

std::wstring utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    int len = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
    std::wstring out(len, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), out.data(), len);
    return out;
}

std::string utf8ToAcp(const std::string& s) {
    std::wstring w = utf8ToWide(s);
    if (w.empty()) return {};
    int len = WideCharToMultiByte(CP_ACP, 0, w.data(), (int)w.size(), nullptr, 0, nullptr, nullptr);
    std::string out(len, '\0');
    WideCharToMultiByte(CP_ACP, 0, w.data(), (int)w.size(), out.data(), len, nullptr, nullptr);
    return out;
}

std::string escapeJson(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '"':  out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out.push_back((char)c);
                }
        }
    }
    return out;
}

fs::path getExclusionCachePath() {
    PWSTR localAppData = nullptr;
    fs::path baseDir;
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &localAppData)) && localAppData) {
        baseDir = fs::path(localAppData) / L"talk-me-chat";
        CoTaskMemFree(localAppData);
    } else {
        wchar_t tempBuf[MAX_PATH] = {};
        GetTempPathW(MAX_PATH, tempBuf);
        baseDir = fs::path(tempBuf) / L"talk-me-chat";
    }
    std::error_code ec;
    fs::create_directories(baseDir, ec);
    return baseDir / L"asio-probe-cache.json";
}

// Formato simple línea por línea: driverName\tdllPath\twriteTime\tfileSize
std::unordered_map<std::string, CacheEntry> loadExclusionCache(const fs::path& path) {
    std::unordered_map<std::string, CacheEntry> cache;
    std::ifstream in(path, std::ios::binary);
    if (!in.is_open()) return cache;
    std::string line;
    while (std::getline(in, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        size_t p1 = line.find('\t');
        if (p1 == std::string::npos) continue;
        size_t p2 = line.find('\t', p1 + 1);
        if (p2 == std::string::npos) continue;
        size_t p3 = line.find('\t', p2 + 1);
        if (p3 == std::string::npos) continue;

        std::string drv = line.substr(0, p1);
        CacheEntry e;
        e.dllPathUtf8 = line.substr(p1 + 1, p2 - (p1 + 1));
        e.writeTime = std::strtoull(line.substr(p2 + 1, p3 - (p2 + 1)).c_str(), nullptr, 10);
        e.fileSize = std::strtoull(line.substr(p3 + 1).c_str(), nullptr, 10);
        cache[drv] = std::move(e);
    }
    return cache;
}

void saveExclusionCache(const fs::path& path, const std::unordered_map<std::string, CacheEntry>& cache) {
    fs::path tmpPath = path;
    tmpPath += L".tmp";
    std::ofstream out(tmpPath, std::ios::binary | std::ios::trunc);
    if (!out.is_open()) return;
    for (const auto& kv : cache) {
        out << kv.first << '\t'
            << kv.second.dllPathUtf8 << '\t'
            << kv.second.writeTime << '\t'
            << kv.second.fileSize << '\n';
    }
    out.close();
    std::error_code ec;
    fs::rename(tmpPath, path, ec);
    if (ec) {
        fs::remove(path, ec);
        fs::rename(tmpPath, path, ec);
    }
}

DllSignature resolveAsioDriverDllSignature(const std::wstring& driverSubkey) {
    DllSignature sig;
    std::wstring regPath = L"SOFTWARE\\ASIO\\" + driverSubkey;
    HKEY hAsio = nullptr;
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, regPath.c_str(), 0, KEY_READ, &hAsio) != ERROR_SUCCESS) {
        return sig;
    }
    wchar_t clsidBuf[128] = {};
    DWORD clsidSize = sizeof(clsidBuf);
    DWORD type = 0;
    LONG rc = RegQueryValueExW(hAsio, L"CLSID", nullptr, &type, reinterpret_cast<LPBYTE>(clsidBuf), &clsidSize);
    RegCloseKey(hAsio);
    if (rc != ERROR_SUCCESS || (type != REG_SZ && type != REG_EXPAND_SZ)) {
        return sig;
    }

    std::wstring inprocPath = L"CLSID\\" + std::wstring(clsidBuf) + L"\\InprocServer32";
    HKEY hClsid = nullptr;
    if (RegOpenKeyExW(HKEY_CLASSES_ROOT, inprocPath.c_str(), 0, KEY_READ, &hClsid) != ERROR_SUCCESS) {
        return sig;
    }
    wchar_t dllRaw[MAX_PATH * 2] = {};
    DWORD dllSize = sizeof(dllRaw);
    rc = RegQueryValueExW(hClsid, nullptr, nullptr, &type, reinterpret_cast<LPBYTE>(dllRaw), &dllSize);
    RegCloseKey(hClsid);
    if (rc != ERROR_SUCCESS || (type != REG_SZ && type != REG_EXPAND_SZ)) {
        return sig;
    }

    wchar_t dllExpanded[MAX_PATH * 2] = {};
    ExpandEnvironmentStringsW(dllRaw, dllExpanded, MAX_PATH * 2);
    sig.path = dllExpanded;

    WIN32_FILE_ATTRIBUTE_DATA fad = {};
    if (GetFileAttributesExW(sig.path.c_str(), GetFileExInfoStandard, &fad)) {
        ULARGE_INTEGER wt, sz;
        wt.LowPart = fad.ftLastWriteTime.dwLowDateTime;
        wt.HighPart = fad.ftLastWriteTime.dwHighDateTime;
        sz.LowPart = fad.nFileSizeLow;
        sz.HighPart = fad.nFileSizeHigh;
        sig.writeTime = wt.QuadPart;
        sig.fileSize = sz.QuadPart;
        sig.valid = true;
    }
    return sig;
}

std::vector<std::wstring> enumerateAsioRegistrySubkeys() {
    std::vector<std::wstring> names;
    HKEY hRoot = nullptr;
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\ASIO", 0, KEY_READ, &hRoot) != ERROR_SUCCESS) {
        return names;
    }
    DWORD index = 0;
    wchar_t subkey[256];
    while (true) {
        DWORD subkeyLen = 256;
        LONG rc = RegEnumKeyExW(hRoot, index++, subkey, &subkeyLen, nullptr, nullptr, nullptr, nullptr);
        if (rc == ERROR_NO_MORE_ITEMS) break;
        if (rc == ERROR_SUCCESS && subkeyLen > 0) {
            names.emplace_back(subkey, subkeyLen);
        }
    }
    RegCloseKey(hRoot);
    return names;
}

bool parseProbeJsonLine(const std::string& stdoutText, unsigned int& outChannels, unsigned int& outSampleRate) {
    const std::string prefix = "TALKME_PROBE_JSON:";
    size_t pos = stdoutText.find(prefix);
    if (pos == std::string::npos) return false;
    size_t endLine = stdoutText.find('\n', pos);
    std::string json = stdoutText.substr(pos + prefix.size(),
        endLine == std::string::npos ? std::string::npos : endLine - (pos + prefix.size()));

    if (json.find("\"ok\":true") == std::string::npos) return false;

    auto extractUint = [&](const char* key, unsigned int defVal) -> unsigned int {
        std::string k = std::string("\"") + key + "\":";
        size_t p = json.find(k);
        if (p == std::string::npos) return defVal;
        p += k.size();
        return static_cast<unsigned int>(std::strtoul(json.c_str() + p, nullptr, 10));
    };

    outChannels = extractUint("channels", 0);
    outSampleRate = extractUint("sampleRate", 48000);
    return true;
}

bool runIsolatedWorkerForDriver(const std::wstring& exePath,
                                const std::wstring& driverNameW,
                                unsigned int& outChannels,
                                unsigned int& outSampleRate) {
    HANDLE hJob = CreateJobObjectW(nullptr, nullptr);
    if (hJob) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli = {};
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
    }

    SECURITY_ATTRIBUTES sa = {};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE hReadPipe = nullptr;
    HANDLE hWritePipe = nullptr;
    if (!CreatePipe(&hReadPipe, &hWritePipe, &sa, 0)) {
        if (hJob) CloseHandle(hJob);
        return false;
    }
    SetHandleInformation(hReadPipe, HANDLE_FLAG_INHERIT, 0);

    STARTUPINFOW si = {};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdOutput = hWritePipe;
    si.hStdError = hWritePipe;
    si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);

    std::wstring cmdLine = L"\"" + exePath + L"\" --probe-asio \"" + driverNameW + L"\"";
    std::vector<wchar_t> cmdBuf(cmdLine.begin(), cmdLine.end());
    cmdBuf.push_back(L'\0');

    PROCESS_INFORMATION pi = {};
    BOOL created = CreateProcessW(
        exePath.c_str(),
        cmdBuf.data(),
        nullptr,
        nullptr,
        TRUE,
        CREATE_NO_WINDOW | CREATE_SUSPENDED,
        nullptr,
        nullptr,
        &si,
        &pi
    );

    CloseHandle(hWritePipe); // Cerrar extremo de escritura en el padre

    if (!created) {
        CloseHandle(hReadPipe);
        if (hJob) CloseHandle(hJob);
        return false;
    }

    if (hJob) {
        AssignProcessToJobObject(hJob, pi.hProcess);
    }
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    constexpr DWORD kProbeTimeoutMs = 2500;
    DWORD waitRc = WaitForSingleObject(pi.hProcess, kProbeTimeoutMs);

    if (waitRc == WAIT_TIMEOUT) {
        TerminateProcess(pi.hProcess, 124);
        CloseHandle(pi.hProcess);
        CloseHandle(hReadPipe);
        if (hJob) CloseHandle(hJob); // Mata todo el árbol hijo
        return false;
    }

    DWORD exitCode = 1;
    GetExitCodeProcess(pi.hProcess, &exitCode);
    CloseHandle(pi.hProcess);

    std::string capturedOutput;
    char buf[512];
    DWORD bytesRead = 0;
    while (ReadFile(hReadPipe, buf, sizeof(buf), &bytesRead, nullptr) && bytesRead > 0) {
        capturedOutput.append(buf, bytesRead);
    }
    CloseHandle(hReadPipe);
    if (hJob) CloseHandle(hJob);

    if (exitCode != 0) return false;
    return parseProbeJsonLine(capturedOutput, outChannels, outSampleRate);
}

} // namespace

int runAsioSingleDriverProbeCli(const std::string& driverNameUtf8) {
    // Evitar cuadros de diálogo de error de Windows ante abort/GPF del driver
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

    std::string acpName = utf8ToAcp(driverNameUtf8);
    if (acpName.empty()) {
        std::cout << "TALKME_PROBE_JSON:{\"ok\":false,\"reason\":\"empty_name\"}\n";
        std::cout.flush();
        return 1;
    }

    char mutableName[256] = {};
    std::strncpy(mutableName, acpName.c_str(), sizeof(mutableName) - 1);

    AsioDrivers drivers;
    if (!drivers.loadDriver(mutableName)) {
        std::cout << "TALKME_PROBE_JSON:{\"ok\":false,\"reason\":\"load_driver_failed\"}\n";
        std::cout.flush();
        return 1;
    }

    ASIODriverInfo info = {};
    info.asioVersion = 2;
    info.sysRef = GetDesktopWindow();

    if (ASIOInit(&info) != ASE_OK) {
        drivers.removeCurrentDriver();
        std::cout << "TALKME_PROBE_JSON:{\"ok\":false,\"reason\":\"asio_init_failed\"}\n";
        std::cout.flush();
        return 1;
    }

    ASIOInt32 inCh = 0;
    ASIOInt32 outCh = 0;
    ASIOError chErr = ASIOGetChannels(&inCh, &outCh);

    ASIOSampleRate sRate = 48000.0;
    ASIOGetSampleRate(&sRate);

    ASIOExit();
    drivers.removeCurrentDriver();

    if (chErr != ASE_OK || inCh < 0) {
        std::cout << "TALKME_PROBE_JSON:{\"ok\":false,\"reason\":\"get_channels_failed\"}\n";
        std::cout.flush();
        return 1;
    }

    unsigned int sr = (sRate > 0.0) ? static_cast<unsigned int>(sRate) : 48000u;
    std::cout << "TALKME_PROBE_JSON:{\"ok\":true,\"name\":\"" << escapeJson(driverNameUtf8)
              << "\",\"channels\":" << inCh
              << ",\"sampleRate\":" << sr << "}\n";
    std::cout.flush();
    return 0;
}

std::vector<AsioProbedResult> probeAsioDriversIsolated() {
    std::vector<AsioProbedResult> results;
    const auto subkeys = enumerateAsioRegistrySubkeys();
    if (subkeys.empty()) {
        SetEnvironmentVariableW(L"TALKME_ASIO_ALLOWLIST", L"");
        return results;
    }

    wchar_t exePathBuf[MAX_PATH * 2] = {};
    GetModuleFileNameW(nullptr, exePathBuf, MAX_PATH * 2);
    const std::wstring exePath(exePathBuf);

    const fs::path cachePath = getExclusionCachePath();
    auto cache = loadExclusionCache(cachePath);
    bool cacheDirty = false;
    std::wstring allowlistW;

    for (const auto& drvW : subkeys) {
        const std::string drvUtf8 = wideToUtf8(drvW);
        const DllSignature sig = resolveAsioDriverDllSignature(drvW);
        const std::string dllUtf8 = wideToUtf8(sig.path);

        auto it = cache.find(drvUtf8);
        if (it != cache.end()) {
            if (sig.valid &&
                it->second.dllPathUtf8 == dllUtf8 &&
                it->second.writeTime == sig.writeTime &&
                it->second.fileSize == sig.fileSize) {
                std::cerr << "[talkme-audio] Skipping cached broken ASIO driver: " << drvUtf8 << "\n";
                continue;
            }
            // El DLL cambió o se reinstaló: invalidar entrada y re-sondear
            cache.erase(it);
            cacheDirty = true;
        }

        unsigned int channels = 0;
        unsigned int sampleRate = 48000;
        bool ok = runIsolatedWorkerForDriver(exePath, drvW, channels, sampleRate);

        if (!ok) {
            std::cerr << "[talkme-audio] ASIO driver failed/hung in isolated probe, excluding: " << drvUtf8 << "\n";
            if (sig.valid) {
                cache[drvUtf8] = CacheEntry{ dllUtf8, sig.writeTime, sig.fileSize };
                cacheDirty = true;
            }
            continue;
        }

        // Driver sano: añadir a la allowlist del proceso principal aunque ahora tenga 0 canales (ej. cable desconectado)
        if (!allowlistW.empty()) allowlistW += L"|";
        allowlistW += drvW;

        if (channels > 0) {
            results.push_back(AsioProbedResult{ drvUtf8, channels, sampleRate });
        }
    }

    if (cacheDirty) {
        saveExclusionCache(cachePath, cache);
    }

    SetEnvironmentVariableW(L"TALKME_ASIO_ALLOWLIST", allowlistW.c_str());
    return results;
}

#endif
