#pragma once
#include <array>
#include <cmath>
#include <cstdint>
#include <deque>
#include <functional>
#include <iomanip>
#include <sstream>
#include <string>

namespace talkme {

struct SmpteFrame {
    std::string timecode;
    int hours = 0;
    int minutes = 0;
    int seconds = 0;
    int frames = 0;
    std::string fps = "25";
    bool isDropFrame = false;
    float peak = 0.0f;
    std::string level = "optimal";
};

// Direct C++17 port of public/js/workers/smpte-processor.js (Zero-LGPL)
class SmpteLtcDecoder {
public:
    explicit SmpteLtcDecoder(uint32_t sampleRate = 48000) {
        reset(sampleRate);
    }

    void reset(uint32_t sampleRate) {
        sampleRate_ = sampleRate > 0 ? sampleRate : 48000;
        lastState_ = false;
        samplesSinceLastTransition_ = 0;
        bitBuffer_.clear();
        isWaitingForSecondHalf_ = false;
        samplesPerBit_ = 0.0;
        peak_ = 0.0f;
        smoothedPeak_ = 0.0f;
        dcOffset_ = 0.0f;
        telemetrySamples_ = 0;
    }

    template <typename Callback>
    void process(const float* samples, size_t count, Callback&& onTimecode) {
        constexpr float MIN_NOISE_FLOOR = 0.008f;
        for (size_t i = 0; i < count; ++i) {
            const float raw = samples[i];
            dcOffset_ = (dcOffset_ * 0.995f) + (raw * 0.005f);
            const float sample = raw - dcOffset_;
            const float absSample = std::fabs(sample);
            if (absSample > peak_) peak_ = absSample;
            smoothedPeak_ = std::max(absSample, smoothedPeak_ * 0.9995f);

            const float threshold = std::max(MIN_NOISE_FLOOR, std::min(0.12f, smoothedPeak_ * 0.25f));
            bool currentState = lastState_;
            if (sample > threshold) currentState = true;
            else if (sample < -threshold) currentState = false;

            if (currentState != lastState_) {
                handleTransition(samplesSinceLastTransition_, onTimecode);
                samplesSinceLastTransition_ = 0;
                lastState_ = currentState;
            } else {
                samplesSinceLastTransition_++;
            }

            telemetrySamples_++;
            if (telemetrySamples_ >= (sampleRate_ / 12)) { // ~80ms
                telemetrySamples_ = 0;
                if (peak_ < MIN_NOISE_FLOOR) {
                    bitBuffer_.clear();
                    isWaitingForSecondHalf_ = false;
                }
                peak_ = 0.0f;
            }
        }
    }

private:
    uint32_t sampleRate_ = 48000;
    bool lastState_ = false;
    uint32_t samplesSinceLastTransition_ = 0;
    std::deque<uint8_t> bitBuffer_;
    bool isWaitingForSecondHalf_ = false;
    double samplesPerBit_ = 0.0;
    float peak_ = 0.0f;
    float smoothedPeak_ = 0.0f;
    float dcOffset_ = 0.0f;
    uint32_t telemetrySamples_ = 0;

    template <typename Callback>
    void handleTransition(uint32_t duration, Callback&& onTimecode) {
        if (samplesPerBit_ <= 0.0) {
            samplesPerBit_ = static_cast<double>(sampleRate_) / (25.0 * 80.0);
        }
        const double maxExpected = std::max(150.0, samplesPerBit_ * 3.0);
        if (static_cast<double>(duration) > maxExpected) {
            bitBuffer_.clear();
            isWaitingForSecondHalf_ = false;
            return;
        }

        const bool isShort = static_cast<double>(duration) < (samplesPerBit_ * 0.75);
        if (isShort) {
            if (isWaitingForSecondHalf_) {
                pushBit(1, onTimecode);
                isWaitingForSecondHalf_ = false;
                samplesPerBit_ = (samplesPerBit_ * 0.95) + (static_cast<double>(duration) * 2.0 * 0.05);
            } else {
                isWaitingForSecondHalf_ = true;
            }
        } else {
            pushBit(0, onTimecode);
            isWaitingForSecondHalf_ = false;
            samplesPerBit_ = (samplesPerBit_ * 0.95) + (static_cast<double>(duration) * 0.05);
        }
    }

    template <typename Callback>
    void pushBit(uint8_t bit, Callback&& onTimecode) {
        bitBuffer_.push_back(bit);
        if (bitBuffer_.size() > 80) bitBuffer_.pop_front();
        if (checkSync()) {
            decodeFrame(onTimecode);
        }
    }

    bool checkSync() const {
        if (bitBuffer_.size() < 80) return false;
        static const uint8_t fwd[16] = {0,0,1,1,1,1,1,1,1,1,1,1,1,1,0,1};
        static const uint8_t rev[16] = {1,0,1,1,1,1,1,1,1,1,1,1,1,1,0,0};
        bool matchFwd = true, matchRev = true;
        const size_t base = bitBuffer_.size() - 16;
        for (size_t i = 0; i < 16; ++i) {
            if (bitBuffer_[base + i] != fwd[i]) matchFwd = false;
            if (bitBuffer_[base + i] != rev[i]) matchRev = false;
        }
        return matchFwd || matchRev;
    }

    int getInt(size_t start, size_t len) const {
        int val = 0;
        for (size_t i = 0; i < len; ++i) {
            if (bitBuffer_[start + i]) val |= (1 << i);
        }
        return val;
    }

    template <typename Callback>
    void decodeFrame(Callback&& onTimecode) {
        SmpteFrame fr;
        fr.frames = getInt(0, 4) + getInt(8, 2) * 10;
        fr.seconds = getInt(16, 4) + getInt(24, 3) * 10;
        fr.minutes = getInt(32, 4) + getInt(40, 3) * 10;
        fr.hours = getInt(48, 4) + getInt(56, 2) * 10;
        fr.isDropFrame = (bitBuffer_[10] != 0);
        fr.peak = peak_;

        if (samplesPerBit_ > 0.0) {
            const double rawFps = static_cast<double>(sampleRate_) / (samplesPerBit_ * 80.0);
            if (rawFps >= 23.0 && rawFps <= 24.5) fr.fps = "24";
            else if (rawFps > 24.5 && rawFps <= 26.5) fr.fps = "25";
            else fr.fps = fr.isDropFrame ? "30DF" : "30";
        } else {
            fr.fps = fr.isDropFrame ? "30DF" : (fr.frames >= 25 ? "30" : "25");
        }

        if (fr.peak > 0.92f) fr.level = "clip";
        else if (fr.peak < 0.08f) fr.level = "low";
        else fr.level = "optimal";

        std::ostringstream oss;
        oss << std::setfill('0') << std::setw(2) << fr.hours << ':'
            << std::setw(2) << fr.minutes << ':'
            << std::setw(2) << fr.seconds << (fr.isDropFrame ? ';' : ':')
            << std::setw(2) << fr.frames;
        fr.timecode = oss.str();

        onTimecode(fr);
    }
};

} // namespace talkme
