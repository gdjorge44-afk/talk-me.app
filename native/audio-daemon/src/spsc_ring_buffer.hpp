#pragma once
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <array>
#include <algorithm>

namespace talkme {

// Lock-free Single-Producer Single-Consumer ring buffer (power of 2)
// Capacity: 65536 float samples (256 KB) per channel (~682ms @ 96kHz, ~1.36s @ 48kHz)
template <size_t Capacity = 65536>
class SpscRingBuffer {
    static_assert((Capacity & (Capacity - 1)) == 0, "Capacity must be a power of 2");

public:
    SpscRingBuffer() : writeIdx_(0), readIdx_(0), droppedFrames_(0) {
        buffer_.fill(0.0f);
    }

    // Called ONLY by Real-Time audio callback thread. Never blocks, never allocates.
    inline bool pushSample(float sample) noexcept {
        const size_t w = writeIdx_.load(std::memory_order_relaxed);
        const size_t r = readIdx_.load(std::memory_order_acquire);
        if ((w - r) >= Capacity) {
            droppedFrames_.fetch_add(1, std::memory_order_relaxed);
            return false;
        }
        buffer_[w & (Capacity - 1)] = sample;
        writeIdx_.store(w + 1, std::memory_order_release);
        return true;
    }

    // Called ONLY by worker thread.
    size_t popBatch(float* out, size_t maxCount) noexcept {
        const size_t r = readIdx_.load(std::memory_order_relaxed);
        const size_t w = writeIdx_.load(std::memory_order_acquire);
        const size_t avail = w - r;
        const size_t toRead = std::min(avail, maxCount);
        for (size_t i = 0; i < toRead; ++i) {
            out[i] = buffer_[(r + i) & (Capacity - 1)];
        }
        readIdx_.store(r + toRead, std::memory_order_release);
        return toRead;
    }

    // Called ONLY by worker thread on 0 -> 1 channel reactivation.
    void clear() noexcept {
        const size_t w = writeIdx_.load(std::memory_order_acquire);
        readIdx_.store(w, std::memory_order_release);
    }

    uint64_t takeDroppedCount() noexcept {
        return droppedFrames_.exchange(0, std::memory_order_relaxed);
    }

private:
    std::array<float, Capacity> buffer_;
    alignas(64) std::atomic<size_t> writeIdx_;
    alignas(64) std::atomic<size_t> readIdx_;
    alignas(64) std::atomic<uint64_t> droppedFrames_;
};

} // namespace talkme
