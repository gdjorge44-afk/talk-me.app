#pragma once
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#pragma comment(lib, "ws2_32.lib")
using SocketHandle = SOCKET;
constexpr SocketHandle INVALID_SOCK = INVALID_SOCKET;
#else
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <unistd.h>
using SocketHandle = int;
constexpr SocketHandle INVALID_SOCK = -1;
#endif

namespace talkme {

class TcpBinaryClient {
public:
    TcpBinaryClient() {
#ifdef _WIN32
        WSADATA wsa;
        WSAStartup(MAKEWORD(2, 2), &wsa);
#endif
    }

    ~TcpBinaryClient() {
        disconnect();
#ifdef _WIN32
        WSACleanup();
#endif
    }

    bool connectToLocal(uint16_t port, const std::string& token) {
        disconnect();
        if (port == 0) return false;

        sock_ = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (sock_ == INVALID_SOCK) return false;

        int flag = 1;
        setsockopt(sock_, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&flag), sizeof(flag));

        sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_port = htons(port);
        inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);

        if (connect(sock_, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
            disconnect();
            return false;
        }

        // Send initial handshake frame (sessionId = 0xFF, tipo = 0x00, canalId = 0xFFFF, payload = token)
        if (!sendFrame(0xFF, 0xFFFF, 0x00, token.data(), static_cast<uint32_t>(token.size()))) {
            disconnect();
            return false;
        }
        return true;
    }

    void disconnect() {
        if (sock_ != INVALID_SOCK) {
#ifdef _WIN32
            closesocket(sock_);
#else
            close(sock_);
#endif
            sock_ = INVALID_SOCK;
        }
    }

    bool isConnected() const { return sock_ != INVALID_SOCK; }

    // Header: [uint8 sessionId][uint16 LE canalId][uint8 tipo][uint32 LE longitud][payload]
    bool sendFrame(uint8_t sessionId, uint16_t channelId, uint8_t type, const void* payload, uint32_t length) {
        if (sock_ == INVALID_SOCK) return false;

        uint8_t header[8];
        header[0] = sessionId;
        header[1] = static_cast<uint8_t>(channelId & 0xFF);
        header[2] = static_cast<uint8_t>((channelId >> 8) & 0xFF);
        header[3] = type;
        header[4] = static_cast<uint8_t>(length & 0xFF);
        header[5] = static_cast<uint8_t>((length >> 8) & 0xFF);
        header[6] = static_cast<uint8_t>((length >> 16) & 0xFF);
        header[7] = static_cast<uint8_t>((length >> 24) & 0xFF);

        if (!sendAll(header, 8)) {
            disconnect();
            return false;
        }
        if (length > 0 && payload != nullptr) {
            if (!sendAll(reinterpret_cast<const uint8_t*>(payload), length)) {
                disconnect();
                return false;
            }
        }
        return true;
    }

private:
    SocketHandle sock_ = INVALID_SOCK;

    bool sendAll(const uint8_t* data, size_t len) {
        size_t sent = 0;
        while (sent < len) {
#ifdef _WIN32
            int n = send(sock_, reinterpret_cast<const char*>(data + sent), static_cast<int>(len - sent), 0);
#else
            ssize_t n = send(sock_, data + sent, len - sent, 0);
#endif
            if (n <= 0) return false;
            sent += static_cast<size_t>(n);
        }
        return true;
    }
};

} // namespace talkme
