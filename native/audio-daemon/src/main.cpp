#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#endif

#include "RtAudio.h"
#include "speex/speex_resampler.h"
#include "spsc_ring_buffer.hpp"
#include "smpte_ltc_decoder.hpp"
#include "tcp_client.hpp"
#include "asio_isolated_prober.h"

#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#include <objbase.h>
#include <windows.h>
#endif
#ifdef __APPLE__
#include <CoreAudio/CoreAudio.h>
#include <CoreFoundation/CoreFoundation.h>
#endif

namespace {

constexpr size_t MAX_CHANNELS = 128;
constexpr size_t PCM_FRAME_SAMPLES_16K = 320; // 20 ms @ 16 kHz
constexpr uint32_t TARGET_SAMPLE_RATE = 16000;
constexpr int64_t WATCHDOG_TIMEOUT_MS = 1500;

std::mutex g_stdoutMutex;
talkme::TcpBinaryClient g_tcp;
std::mutex g_tcpMutex;

void emitJson(const std::string& jsonLine) {
    std::lock_guard<std::mutex> lock(g_stdoutMutex);
    std::cout << jsonLine << "\n";
    std::cout.flush();
    std::fflush(stdout);
}

std::string jsonEscape(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default: out += c; break;
        }
    }
    return out;
}

int64_t nowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now().time_since_epoch()
    ).count();
}

// Minimal JSON field extractors for controlled NDJSON commands
std::string extractJsonString(const std::string& json, const std::string& key) {
    const std::string pat = "\"" + key + "\"";
    size_t pos = json.find(pat);
    if (pos == std::string::npos) return "";
    pos = json.find(':', pos + pat.size());
    if (pos == std::string::npos) return "";
    pos = json.find('"', pos + 1);
    if (pos == std::string::npos) return "";
    size_t end = pos + 1;
    while (end < json.size()) {
        if (json[end] == '"' && json[end - 1] != '\\') break;
        end++;
    }
    return json.substr(pos + 1, end - pos - 1);
}

int extractJsonInt(const std::string& json, const std::string& key, int fallback = -1) {
    const std::string pat = "\"" + key + "\"";
    size_t pos = json.find(pat);
    if (pos == std::string::npos) return fallback;
    pos = json.find(':', pos + pat.size());
    if (pos == std::string::npos) return fallback;
    pos++;
    while (pos < json.size() && (json[pos] == ' ' || json[pos] == '\t')) pos++;
    if (pos >= json.size()) return fallback;
    char* endPtr = nullptr;
    long val = std::strtol(json.c_str() + pos, &endPtr, 10);
    if (endPtr == json.c_str() + pos) return fallback;
    return static_cast<int>(val);
}

struct ChannelSub {
    uint16_t index = 0;
    bool capture = false; // false = monitor (RMS only), true = capture (PCM + RMS)
};

std::vector<ChannelSub> extractChannels(const std::string& json) {
    std::vector<ChannelSub> res;
    size_t pos = json.find("\"channels\"");
    if (pos == std::string::npos) return res;
    size_t arrStart = json.find('[', pos);
    size_t arrEnd = json.find(']', arrStart);
    if (arrStart == std::string::npos || arrEnd == std::string::npos) return res;

    size_t cur = arrStart + 1;
    while (cur < arrEnd) {
        size_t objStart = json.find('{', cur);
        if (objStart == std::string::npos || objStart >= arrEnd) break;
        size_t objEnd = json.find('}', objStart);
        if (objEnd == std::string::npos || objEnd > arrEnd) break;
        std::string obj = json.substr(objStart, objEnd - objStart + 1);
        int idx = extractJsonInt(obj, "index", -1);
        std::string mode = extractJsonString(obj, "mode");
        if (idx >= 0 && idx < static_cast<int>(MAX_CHANNELS)) {
            res.push_back({ static_cast<uint16_t>(idx), mode == "capture" });
        }
        cur = objEnd + 1;
    }
    return res;
}

class AudioSession {
public:
    AudioSession(std::string id, RtAudio::Api api, unsigned int rtDeviceId, std::string deviceName, uint8_t sessionId = 0)
        : id_(std::move(id)), api_(api), rtDeviceId_(rtDeviceId), deviceName_(std::move(deviceName)), sessionId_(sessionId) {
        for (size_t i = 0; i < MAX_CHANNELS; ++i) {
            resamplers_[i] = nullptr;
            prevActive_[i] = false;
            rmsAccum_[i] = 0.0;
            rmsSamples_[i] = 0;
        }
    }

    ~AudioSession() {
        stop();
    }

    bool start(std::string& errOut) {
        if (running_.load()) return true;

        try {
            rt_ = std::make_unique<RtAudio>(api_);
        } catch (const std::exception& e) {
            errOut = e.what();
            return false;
        }

        RtAudio::DeviceInfo info = rt_->getDeviceInfo(rtDeviceId_);
        if (info.inputChannels == 0) {
            errOut = "Device has 0 input channels";
            return false;
        }

        channelCount_ = std::min<unsigned int>(info.inputChannels, MAX_CHANNELS);
        const unsigned int detectedSr = info.currentSampleRate > 0
            ? info.currentSampleRate
            : info.preferredSampleRate;
        sampleRate_ = detectedSr > 0 ? detectedSr : 48000;
        unsigned int bufferFrames = 256;

        RtAudio::StreamParameters iParams;
        iParams.deviceId = rtDeviceId_;
        iParams.nChannels = channelCount_;
        iParams.firstChannel = 0;

        RtAudio::StreamOptions options;
        options.flags = RTAUDIO_NONINTERLEAVED; // Discrete channel buffers directly from RtAudio
        options.numberOfBuffers = 2;

        ltcDecoder_.reset(sampleRate_);
        for (unsigned int ch = 0; ch < channelCount_; ++ch) {
            int spErr = 0;
            resamplers_[ch] = speex_resampler_init(1, sampleRate_, TARGET_SAMPLE_RATE, 5, &spErr);
            if (!resamplers_[ch] || spErr != 0) {
                errOut = "Failed to initialize SpeexResampler";
                cleanupResamplers();
                return false;
            }
            spsc_[ch].clear();
            pcmAccum_[ch].clear();
            pcmAccum_[ch].reserve(PCM_FRAME_SAMPLES_16K * 2);
            prevActive_[ch] = false;
        }

        RtAudioErrorType rc = rt_->openStream(
            nullptr,
            &iParams,
            RTAUDIO_FLOAT32,
            sampleRate_,
            &bufferFrames,
            &AudioSession::rtCallback,
            this,
            &options
        );
        if (rc != RTAUDIO_NO_ERROR) {
            errOut = rt_->getErrorText();
            cleanupResamplers();
            return false;
        }

        lastCallbackMs_.store(nowMs(), std::memory_order_relaxed);
        running_.store(true);

        rc = rt_->startStream();
        if (rc != RTAUDIO_NO_ERROR) {
            running_.store(false);
            errOut = rt_->getErrorText();
            try { rt_->closeStream(); } catch (...) {}
            cleanupResamplers();
            return false;
        }

        workerThread_ = std::thread(&AudioSession::workerLoop, this);
#ifdef __APPLE__
        if (api_ == RtAudio::MACOSX_CORE) {
            registerCoreAudioListeners();
        }
#endif
        std::cerr << "[talkme-audio] Opened '" << deviceName_ << "' (" << channelCount_
                  << " ch @ " << sampleRate_ << " Hz)\n";
        return true;
    }

    void stop() {
        if (!running_.exchange(false)) return;
#ifdef __APPLE__
        unregisterCoreAudioListeners();
#endif
        if (workerThread_.joinable()) {
            workerThread_.join();
        }
        if (rt_) {
#ifdef _WIN32
            if (api_ == RtAudio::WINDOWS_ASIO && (nowMs() - lastCallbackMs_.load(std::memory_order_relaxed)) > 500) {
                std::this_thread::sleep_for(std::chrono::milliseconds(200));
            }
#endif
            try {
                if (rt_->isStreamRunning()) rt_->stopStream();
                if (rt_->isStreamOpen()) rt_->closeStream();
            } catch (...) {}
            rt_.reset();
        }
        cleanupResamplers();
    }

    void setChannels(const std::vector<ChannelSub>& subs, int smpteCh) {
        uint64_t actLow = 0, actHigh = 0;
        uint64_t capLow = 0, capHigh = 0;

        for (const auto& s : subs) {
            if (s.index < 64) {
                actLow |= (1ULL << s.index);
                if (s.capture) capLow |= (1ULL << s.index);
            } else if (s.index < 128) {
                actHigh |= (1ULL << (s.index - 64));
                if (s.capture) capHigh |= (1ULL << (s.index - 64));
            }
        }
        if (smpteCh >= 0 && smpteCh < static_cast<int>(MAX_CHANNELS)) {
            if (smpteCh < 64) actLow |= (1ULL << smpteCh);
            else actHigh |= (1ULL << (smpteCh - 64));
        }

        smpteChannel_.store(smpteCh, std::memory_order_release);
        captureMaskLow_.store(capLow, std::memory_order_release);
        captureMaskHigh_.store(capHigh, std::memory_order_release);
        activeMaskLow_.store(actLow, std::memory_order_release);
        activeMaskHigh_.store(actHigh, std::memory_order_release);
    }

    const std::string& id() const { return id_; }
    const std::string& deviceName() const { return deviceName_; }
    unsigned int channelCount() const { return channelCount_; }
    unsigned int sampleRate() const { return sampleRate_; }
    RtAudio::Api api() const { return api_; }
    uint8_t sessionId() const { return sessionId_; }

private:
    std::string id_;
    RtAudio::Api api_;
    unsigned int rtDeviceId_;
    std::string deviceName_;
    uint8_t sessionId_ = 0;
    unsigned int channelCount_ = 0;
    unsigned int sampleRate_ = 48000;

    std::unique_ptr<RtAudio> rt_;
    std::atomic<bool> running_{false};
    std::atomic<int64_t> lastCallbackMs_{0};
    std::atomic<bool> coreAudioResetRequested_{false};
#ifdef __APPLE__
    AudioDeviceID coreAudioDevId_ = kAudioObjectUnknown;
    bool coreAudioListenersRegistered_ = false;

    static OSStatus coreAudioPropListener(AudioObjectID /*inObjectID*/,
                                            UInt32 /*inNumberAddresses*/,
                                            const AudioObjectPropertyAddress* /*inAddresses*/,
                                            void* inClientData) {
        auto* self = static_cast<AudioSession*>(inClientData);
        if (self) {
            self->coreAudioResetRequested_.store(true, std::memory_order_release);
        }
        return noErr;
    }

    void registerCoreAudioListeners() {
        AudioObjectPropertyAddress devsAddr = { kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
        UInt32 dataSize = 0;
        if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &devsAddr, 0, nullptr, &dataSize) != noErr || dataSize == 0) return;
        std::vector<AudioDeviceID> devIds(dataSize / sizeof(AudioDeviceID));
        if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &devsAddr, 0, nullptr, &dataSize, devIds.data()) != noErr) return;

        for (AudioDeviceID did : devIds) {
            CFStringRef nameRef = nullptr;
            UInt32 nameSize = sizeof(nameRef);
            AudioObjectPropertyAddress nameAddr = { kAudioObjectPropertyName, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
            if (AudioObjectGetPropertyData(did, &nameAddr, 0, nullptr, &nameSize, &nameRef) == noErr && nameRef) {
                char buf[256] = {};
                if (CFStringGetCString(nameRef, buf, sizeof(buf), kCFStringEncodingUTF8) && deviceName_ == buf) {
                    coreAudioDevId_ = did;
                }
                CFRelease(nameRef);
                if (coreAudioDevId_ != kAudioObjectUnknown) break;
            }
        }
        if (coreAudioDevId_ == kAudioObjectUnknown) return;

        AudioObjectPropertyAddress srAddr = { kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
        AudioObjectPropertyAddress aliveAddr = { kAudioDevicePropertyDeviceIsAlive, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
        AudioObjectAddPropertyListener(coreAudioDevId_, &srAddr, &AudioSession::coreAudioPropListener, this);
        AudioObjectAddPropertyListener(coreAudioDevId_, &aliveAddr, &AudioSession::coreAudioPropListener, this);
        coreAudioListenersRegistered_ = true;
    }

    void unregisterCoreAudioListeners() {
        if (!coreAudioListenersRegistered_ || coreAudioDevId_ == kAudioObjectUnknown) return;
        AudioObjectPropertyAddress srAddr = { kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
        AudioObjectPropertyAddress aliveAddr = { kAudioDevicePropertyDeviceIsAlive, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
        AudioObjectRemovePropertyListener(coreAudioDevId_, &srAddr, &AudioSession::coreAudioPropListener, this);
        AudioObjectRemovePropertyListener(coreAudioDevId_, &aliveAddr, &AudioSession::coreAudioPropListener, this);
        coreAudioListenersRegistered_ = false;
        coreAudioDevId_ = kAudioObjectUnknown;
    }
#endif

    std::atomic<uint64_t> activeMaskLow_{0};
    std::atomic<uint64_t> activeMaskHigh_{0};
    std::atomic<uint64_t> captureMaskLow_{0};
    std::atomic<uint64_t> captureMaskHigh_{0};
    std::atomic<int> smpteChannel_{-1};

    talkme::SpscRingBuffer<65536> spsc_[MAX_CHANNELS];
    SpeexResamplerState* resamplers_[MAX_CHANNELS];
    bool prevActive_[MAX_CHANNELS];
    std::vector<int16_t> pcmAccum_[MAX_CHANNELS];
    double rmsAccum_[MAX_CHANNELS];
    size_t rmsSamples_[MAX_CHANNELS];
    talkme::SmpteLtcDecoder ltcDecoder_;
    std::thread workerThread_;

    void cleanupResamplers() {
        for (size_t i = 0; i < MAX_CHANNELS; ++i) {
            if (resamplers_[i]) {
                speex_resampler_destroy(resamplers_[i]);
                resamplers_[i] = nullptr;
            }
        }
    }

    static int rtCallback(void* /*outputBuffer*/, void* inputBuffer, unsigned int nFrames,
                          double /*streamTime*/, RtAudioStreamStatus status, void* userData) {
        auto* self = static_cast<AudioSession*>(userData);
        if (!self || !self->running_.load(std::memory_order_relaxed) || !inputBuffer) return 0;

        if (status & RTAUDIO_INPUT_OVERFLOW) {
            // Non-blocking status note; keep RT path clean
        }

        self->lastCallbackMs_.store(nowMs(), std::memory_order_relaxed);
        const float* in = static_cast<const float*>(inputBuffer);
        const uint64_t maskLow = self->activeMaskLow_.load(std::memory_order_acquire);
        const uint64_t maskHigh = self->activeMaskHigh_.load(std::memory_order_acquire);

        // Non-interleaved layout: channel ch starts at in + ch * nFrames
        for (unsigned int ch = 0; ch < self->channelCount_; ++ch) {
            const bool isActive = (ch < 64)
                ? ((maskLow & (1ULL << ch)) != 0)
                : ((maskHigh & (1ULL << (ch - 64))) != 0);
            if (!isActive) continue;

            const float* chPtr = in + (static_cast<size_t>(ch) * nFrames);
            for (unsigned int i = 0; i < nFrames; ++i) {
                self->spsc_[ch].pushSample(chPtr[i]);
            }
        }
        return 0;
    }

    void workerLoop() {
#ifdef _WIN32
        CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
#endif
        std::vector<float> inBatch(2048);
        std::vector<float> resampled(2048);
        int64_t lastDropReportMs = nowMs();

        while (running_.load(std::memory_order_relaxed)) {
            bool didWork = false;
            const uint64_t actLow = activeMaskLow_.load(std::memory_order_acquire);
            const uint64_t actHigh = activeMaskHigh_.load(std::memory_order_acquire);
            const uint64_t capLow = captureMaskLow_.load(std::memory_order_acquire);
            const uint64_t capHigh = captureMaskHigh_.load(std::memory_order_acquire);
            const int smpteCh = smpteChannel_.load(std::memory_order_acquire);

            for (unsigned int ch = 0; ch < channelCount_; ++ch) {
                const bool isActive = (ch < 64) ? ((actLow & (1ULL << ch)) != 0) : ((actHigh & (1ULL << (ch - 64))) != 0);
                const bool isCapture = (ch < 64) ? ((capLow & (1ULL << ch)) != 0) : ((capHigh & (1ULL << (ch - 64))) != 0);

                // Transition 0 -> 1: reset SPSC, SpeexResampler memory, and 320-sample accumulator
                if (isActive && !prevActive_[ch]) {
                    spsc_[ch].clear();
                    if (resamplers_[ch]) speex_resampler_reset_mem(resamplers_[ch]);
                    pcmAccum_[ch].clear();
                    rmsAccum_[ch] = 0.0;
                    rmsSamples_[ch] = 0;
                }
                prevActive_[ch] = isActive;

                if (!isActive) continue;

                const size_t popped = spsc_[ch].popBatch(inBatch.data(), inBatch.size());
                if (popped == 0) continue;
                didWork = true;

                // 1. SMPTE LTC decoding at native hardware sampleRate (no 16kHz downsampling)
                if (static_cast<int>(ch) == smpteCh) {
                    ltcDecoder_.process(inBatch.data(), popped, [ch](const talkme::SmpteFrame& fr) {
                        std::ostringstream oss;
                        oss << "{\"event\":\"smpte-sync\",\"timecode\":\"" << fr.timecode
                            << "\",\"hours\":" << fr.hours
                            << ",\"minutes\":" << fr.minutes
                            << ",\"seconds\":" << fr.seconds
                            << ",\"frames\":" << fr.frames
                            << ",\"fps\":\"" << fr.fps << "\""
                            << ",\"isDropFrame\":" << (fr.isDropFrame ? "true" : "false")
                            << ",\"level\":\"" << fr.level << "\""
                            << ",\"peak\":" << fr.peak
                            << ",\"quality\":1.0,\"channel\":" << ch << "}";
                        emitJson(oss.str());
                    });
                }

                // 2. RMS telemetry (~20ms window at native sampleRate)
                for (size_t i = 0; i < popped; ++i) {
                    const double s = static_cast<double>(inBatch[i]);
                    rmsAccum_[ch] += s * s;
                }
                rmsSamples_[ch] += popped;
                const size_t rmsWindow = std::max<size_t>(sampleRate_ / 50, 256);
                if (rmsSamples_[ch] >= rmsWindow) {
                    const float rms = static_cast<float>(std::sqrt(rmsAccum_[ch] / static_cast<double>(rmsSamples_[ch])));
                    rmsAccum_[ch] = 0.0;
                    rmsSamples_[ch] = 0;
                    std::lock_guard<std::mutex> tcpLock(g_tcpMutex);
                    if (g_tcp.isConnected()) {
                        g_tcp.sendFrame(sessionId_, static_cast<uint16_t>(ch), 0x02, &rms, sizeof(float));
                    }
                }

                // 3. Polyphase resampling -> 16 kHz Int16 -> 320-sample TCP frames (0x01)
                if (isCapture && resamplers_[ch]) {
                    spx_uint32_t inLen = static_cast<spx_uint32_t>(popped);
                    spx_uint32_t outLen = static_cast<spx_uint32_t>(resampled.size());
                    speex_resampler_process_float(resamplers_[ch], 0, inBatch.data(), &inLen, resampled.data(), &outLen);

                    for (spx_uint32_t i = 0; i < outLen; ++i) {
                        float v = std::max(-1.0f, std::min(1.0f, resampled[i]));
                        int16_t s16 = static_cast<int16_t>(v < 0.0f ? v * 32768.0f : v * 32767.0f);
                        pcmAccum_[ch].push_back(s16);

                        if (pcmAccum_[ch].size() >= PCM_FRAME_SAMPLES_16K) {
                            std::lock_guard<std::mutex> tcpLock(g_tcpMutex);
                            if (g_tcp.isConnected()) {
                                g_tcp.sendFrame(
                                    sessionId_,
                                    static_cast<uint16_t>(ch),
                                    0x01,
                                    pcmAccum_[ch].data(),
                                    static_cast<uint32_t>(PCM_FRAME_SAMPLES_16K * sizeof(int16_t))
                                );
                            }
                            pcmAccum_[ch].erase(pcmAccum_[ch].begin(), pcmAccum_[ch].begin() + PCM_FRAME_SAMPLES_16K);
                        }
                    }
                }
            }

            // Watchdog: detect hot-unplug / clock freeze (>1.5s without RT callback) or CoreAudio rate/alive change
            const int64_t now = nowMs();
            if (coreAudioResetRequested_.exchange(false, std::memory_order_acquire) ||
                (now - lastCallbackMs_.load(std::memory_order_relaxed)) > WATCHDOG_TIMEOUT_MS) {
                emitJson("{\"event\":\"device-stalled\",\"deviceId\":\"" + jsonEscape(id_) + "\"}");
                lastCallbackMs_.store(now, std::memory_order_relaxed);
            }

            if ((now - lastDropReportMs) > 2000) {
                lastDropReportMs = now;
                for (unsigned int ch = 0; ch < channelCount_; ++ch) {
                    uint64_t d = spsc_[ch].takeDroppedCount();
                    if (d > 0) {
                        std::cerr << "[talkme-audio] SPSC overflow ch=" << ch << " dropped=" << d << "\n";
                    }
                }
            }

            if (!didWork) {
                std::this_thread::sleep_for(std::chrono::milliseconds(2));
            }
        }
    }
};

std::map<std::string, std::unique_ptr<AudioSession>> g_sessions;

std::string apiToString(RtAudio::Api api) {
    switch (api) {
        case RtAudio::WINDOWS_ASIO: return "asio";
        case RtAudio::WINDOWS_WASAPI: return "wasapi";
        case RtAudio::MACOSX_CORE: return "coreaudio";
        case RtAudio::LINUX_ALSA: return "alsa";
        default: return "native";
    }
}

struct ProbedDevice {
    std::string id;
    std::string name;
    std::string driver;
    unsigned int inputChannels = 0;
    unsigned int sampleRate = 48000;
};

static void probeApiInternal(RtAudio::Api api, const char* apiNameCStr, std::vector<ProbedDevice>& out) {
    const std::string apiName(apiNameCStr);
#if defined(_WIN32) && defined(TALKME_HAS_ASIO)
    if (api == RtAudio::WINDOWS_ASIO) {
        auto asioDevices = probeAsioDriversIsolated();
        for (const auto& ad : asioDevices) {
            ProbedDevice d;
            d.id = "native:asio:" + ad.name;
            d.name = ad.name;
            d.driver = "asio";
            d.inputChannels = ad.inputChannels;
            d.sampleRate = ad.sampleRate;
            out.push_back(std::move(d));
        }
        return;
    }
#endif
    RtAudio probe(api);
    auto ids = probe.getDeviceIds();
    for (unsigned int devId : ids) {
        RtAudio::DeviceInfo info = probe.getDeviceInfo(devId);
        if (info.inputChannels == 0) continue;
        ProbedDevice d;
        d.id = "native:" + apiName + ":" + info.name;
        d.name = info.name;
        d.driver = apiName;
        d.inputChannels = info.inputChannels;
        d.sampleRate = info.currentSampleRate > 0 ? info.currentSampleRate : info.preferredSampleRate;
        out.push_back(std::move(d));
    }
}

#ifdef _WIN32
static bool probeApiSeh(RtAudio::Api api, const char* apiName, std::vector<ProbedDevice>* out) {
    __try {
        probeApiInternal(api, apiName, *out);
        return true;
    } __except (EXCEPTION_EXECUTE_HANDLER) {
        return false;
    }
}
#endif

void handleListDevices() {
    std::ostringstream oss;
    oss << "{\"event\":\"devices\",\"devices\":[";
    bool first = true;

    std::vector<RtAudio::Api> apis;
    RtAudio::getCompiledApi(apis);

    for (RtAudio::Api api : apis) {
        if (api == RtAudio::RTAUDIO_DUMMY) continue;
        const std::string apiName = apiToString(api);

        // If an ASIO session is already active, return cached metadata without opening a second handle
        bool hasActiveSessionForApi = false;
        for (const auto& kv : g_sessions) {
            if (kv.second && kv.second->api() == api) {
                hasActiveSessionForApi = true;
                if (!first) oss << ",";
                first = false;
                oss << "{\"id\":\"" << jsonEscape(kv.second->id())
                    << "\",\"name\":\"" << jsonEscape(kv.second->deviceName())
                    << "\",\"driver\":\"" << apiName
                    << "\",\"inputChannels\":" << kv.second->channelCount()
                    << ",\"sampleRate\":" << kv.second->sampleRate()
                    << ",\"active\":true}";
            }
        }
        if (api == RtAudio::WINDOWS_ASIO && hasActiveSessionForApi) {
            continue;
        }

        std::vector<ProbedDevice> probed;
        try {
            std::cerr << "[talkme-audio] Probing API: " << apiName << "\n";
#ifdef _WIN32
            if (!probeApiSeh(api, apiName.c_str(), &probed)) {
                std::cerr << "[talkme-audio] SEH caught driver crash while probing " << apiName << "\n";
                continue;
            }
#else
            probeApiInternal(api, apiName.c_str(), probed);
#endif
            for (const auto& d : probed) {
                if (g_sessions.count(d.id)) continue; // Already emitted from active cache
                if (!first) oss << ",";
                first = false;
                oss << "{\"id\":\"" << jsonEscape(d.id)
                    << "\",\"name\":\"" << jsonEscape(d.name)
                    << "\",\"driver\":\"" << d.driver
                    << "\",\"inputChannels\":" << d.inputChannels
                    << ",\"sampleRate\":" << d.sampleRate
                    << ",\"active\":false}";
            }
        } catch (const std::exception& e) {
            std::cerr << "[talkme-audio] Probe skipped for " << apiName << ": " << e.what() << "\n";
        }
    }

    oss << "]}";
    emitJson(oss.str());
}

bool findRtDeviceById(const std::string& stableId, RtAudio::Api& outApi, unsigned int& outDevId, std::string& outName) {
    std::vector<RtAudio::Api> apis;
    RtAudio::getCompiledApi(apis);
    for (RtAudio::Api api : apis) {
        if (api == RtAudio::RTAUDIO_DUMMY) continue;
        const std::string apiName = apiToString(api);
        const std::string prefix = "native:" + apiName + ":";
        if (stableId.rfind(prefix, 0) != 0) continue; // Only probe the matching API!

        std::vector<ProbedDevice> probed;
#ifdef _WIN32
        if (!probeApiSeh(api, apiName.c_str(), &probed)) continue;
#else
        try { probeApiInternal(api, apiName.c_str(), probed); } catch (...) { continue; }
#endif
        for (size_t idx = 0; idx < probed.size(); ++idx) {
            if (probed[idx].id == stableId) {
                try {
                    RtAudio probe(api);
                    for (unsigned int devId : probe.getDeviceIds()) {
                        RtAudio::DeviceInfo info = probe.getDeviceInfo(devId);
                        if (info.inputChannels > 0 && ("native:" + apiName + ":" + info.name) == stableId) {
                            outApi = api;
                            outDevId = devId;
                            outName = info.name;
                            return true;
                        }
                    }
                } catch (...) {}
            }
        }
    }
    return false;
}

} // namespace

int main(int argc, char** argv) {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
#endif

    uint16_t tcpPort = 0;
    std::string sessionToken;
    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
#if defined(_WIN32) && defined(TALKME_HAS_ASIO)
        if (arg == "--probe-asio" && i + 1 < argc) {
            return runAsioSingleDriverProbeCli(argv[++i]);
        }
#endif
        if (arg == "--port" && i + 1 < argc) tcpPort = static_cast<uint16_t>(std::atoi(argv[++i]));
        else if (arg == "--token" && i + 1 < argc) sessionToken = argv[++i];
    }

    if (tcpPort > 0) {
        std::lock_guard<std::mutex> lock(g_tcpMutex);
        if (!g_tcp.connectToLocal(tcpPort, sessionToken)) {
            std::cerr << "[talkme-audio] Warning: failed to connect TCP 127.0.0.1:" << tcpPort << "\n";
        }
    }

    emitJson("{\"event\":\"ready\",\"asio\":"
#ifdef TALKME_HAS_ASIO
             "true"
#else
             "false"
#endif
             "}");

    std::string line;
    while (std::getline(std::cin, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty()) continue;

        const std::string cmd = extractJsonString(line, "cmd");
        if (cmd == "ping") {
            emitJson("{\"event\":\"pong\"}");
        } else if (cmd == "list-devices") {
            handleListDevices();
        } else if (cmd == "start") {
            const std::string devId = extractJsonString(line, "deviceId");
            if (g_sessions.count(devId)) {
                emitJson("{\"event\":\"started\",\"deviceId\":\"" + jsonEscape(devId) + "\"}");
                continue;
            }
            RtAudio::Api api = RtAudio::UNSPECIFIED;
            unsigned int rtDev = 0;
            std::string devName;
            if (!findRtDeviceById(devId, api, rtDev, devName)) {
                emitJson("{\"event\":\"error\",\"deviceId\":\"" + jsonEscape(devId) + "\",\"error\":\"device_not_found\"}");
                continue;
            }
            const int sidInt = extractJsonInt(line, "sessionId", 0);
            const uint8_t sid = static_cast<uint8_t>(std::max(0, std::min(254, sidInt)));
            auto sess = std::make_unique<AudioSession>(devId, api, rtDev, devName, sid);
            std::string err;
            if (!sess->start(err)) {
                emitJson("{\"event\":\"error\",\"deviceId\":\"" + jsonEscape(devId) + "\",\"error\":\"" + jsonEscape(err) + "\"}");
                continue;
            }
            const unsigned int ch = sess->channelCount();
            const unsigned int sr = sess->sampleRate();
            g_sessions[devId] = std::move(sess);
            emitJson("{\"event\":\"started\",\"deviceId\":\"" + jsonEscape(devId) + "\",\"channels\":" + std::to_string(ch) + ",\"sampleRate\":" + std::to_string(sr) + "}");
        } else if (cmd == "set-channels") {
            const std::string devId = extractJsonString(line, "deviceId");
            auto it = g_sessions.find(devId);
            if (it == g_sessions.end() || !it->second) {
                emitJson("{\"event\":\"error\",\"deviceId\":\"" + jsonEscape(devId) + "\",\"error\":\"session_not_open\"}");
                continue;
            }
            const auto subs = extractChannels(line);
            const int smpteCh = extractJsonInt(line, "smpteChannel", -1);
            it->second->setChannels(subs, smpteCh);
            emitJson("{\"event\":\"channels-updated\",\"deviceId\":\"" + jsonEscape(devId) + "\"}");
        } else if (cmd == "stop") {
            const std::string devId = extractJsonString(line, "deviceId");
            if (devId.empty()) {
                g_sessions.clear();
            } else {
                g_sessions.erase(devId);
            }
            emitJson("{\"event\":\"stopped\",\"deviceId\":\"" + jsonEscape(devId) + "\"}");
        }
    }

    // stdin EOF / broken pipe -> immediate clean driver release
    g_sessions.clear();
    g_tcp.disconnect();
    return 0;
}
