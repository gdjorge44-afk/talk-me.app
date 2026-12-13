cmake_minimum_required(VERSION 3.16)
project(talkme_audio_daemon VERSION 1.0.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_C_STANDARD 11)

if(MSVC)
    set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
endif()

if(APPLE AND NOT CMAKE_OSX_ARCHITECTURES)
    set(CMAKE_OSX_ARCHITECTURES "arm64;x86_64" CACHE STRING "Build universal macOS binary" FORCE)
endif()

# Optional Steinberg ASIO SDK injection (kept outside the repository)
set(ASIO_SDK_DIR "" CACHE PATH "Path to Steinberg ASIO SDK root")

set(RTAUDIO_SOURCES
    third_party/rtaudio/RtAudio.cpp
)

set(SPEEX_SOURCES
    third_party/speexdsp/resample.c
)

set(DAEMON_SOURCES
    src/main.cpp
    ${RTAUDIO_SOURCES}
    ${SPEEX_SOURCES}
)

if(WIN32 AND ASIO_SDK_DIR AND EXISTS "${ASIO_SDK_DIR}/common/asio.cpp")
    message(STATUS "[Talk.me Audio] Enabling Steinberg ASIO support from: ${ASIO_SDK_DIR}")
    list(APPEND DAEMON_SOURCES
        "src/asio_isolated_prober.cpp"
        "third_party/rtaudio/iasiothiscallresolver.cpp"
        "${ASIO_SDK_DIR}/common/asio.cpp"
        "${ASIO_SDK_DIR}/host/asiodrivers.cpp"
        "${ASIO_SDK_DIR}/host/pc/asiolist.cpp"
    )
    set(TALKME_HAS_ASIO ON)
else()
    message(STATUS "[Talk.me Audio] Building without ASIO SDK (WASAPI / CoreAudio / ALSA)")
    set(TALKME_HAS_ASIO OFF)
endif()

add_executable(talkme-audio-daemon ${DAEMON_SOURCES})

target_include_directories(talkme-audio-daemon PRIVATE
    src
    third_party/rtaudio
    third_party/speexdsp
)

if(TALKME_HAS_ASIO)
    target_include_directories(talkme-audio-daemon PRIVATE
        "${ASIO_SDK_DIR}"
        "${ASIO_SDK_DIR}/common"
        "${ASIO_SDK_DIR}/host"
        "${ASIO_SDK_DIR}/host/pc"
    )
    target_compile_definitions(talkme-audio-daemon PRIVATE __WINDOWS_ASIO__=1 TALKME_HAS_ASIO=1)
endif()

target_compile_definitions(talkme-audio-daemon PRIVATE
    OUTSIDE_SPEEX=1
    FLOATING_POINT=1
    RANDOM_PREFIX=talkme_
    NOMINMAX=1
)

if(WIN32)
    target_compile_definitions(talkme-audio-daemon PRIVATE
        __WINDOWS_WASAPI__=1
        _CRT_SECURE_NO_WARNINGS=1
    )
    target_link_libraries(talkme-audio-daemon PRIVATE
        winmm ole32 ksuser mfplat mfuuid wmcodecdspuuid ws2_32 avrt
    )
elseif(APPLE)
    target_compile_definitions(talkme-audio-daemon PRIVATE __MACOSX_CORE__=1)
    target_link_libraries(talkme-audio-daemon PRIVATE
        "-framework CoreAudio"
        "-framework CoreFoundation"
        "-framework AudioToolbox"
        "-framework AudioUnit"
        pthread
    )
else()
    target_compile_definitions(talkme-audio-daemon PRIVATE __LINUX_ALSA__=1)
    target_link_libraries(talkme-audio-daemon PRIVATE asound pthread)
endif()
