"""Unix socket bridge to su_bridge Ruby plugin."""

from __future__ import annotations

import json
import socket
import threading
import time
from dataclasses import dataclass
from enum import Enum
from typing import Any


class ConnectionState(Enum):
    DISCONNECTED = "disconnected"
    CONNECTING = "connecting"
    CONNECTED = "connected"
    HANDSHAKE = "handshake"


@dataclass
class BridgeConfig:
    """Configuration for socket bridge."""

    socket_path: str = "/tmp/su_bridge.sock"
    connect_timeout: float = 5.0
    recv_timeout: float = 30.0
    long_recv_timeout: float = 180.0
    max_retries: int = 3
    retry_delay: float = 0.5
    ping_interval: float = 30.0
    ping_timeout: float = 5.0
    # Keep the TCP/Unix connection across requests (SuBridge keep-alive).
    persistent: bool = True


@dataclass
class PingResult:
    """Result of a ping operation."""

    success: bool
    latency_ms: float | None = None
    error: str | None = None


class SocketBridge:
    """Unix domain socket client to su_bridge with keep-alive support.

    Default construction returns a process-wide shared instance so MCP tools
    reuse one connection instead of reconnecting on every call.
    """

    _shared_instance: "SocketBridge | None" = None
    _shared_lock = threading.Lock()

    def __new__(cls, config: BridgeConfig | None = None):
        # Non-default configs get a private instance (tests / custom paths).
        if config is not None:
            return super().__new__(cls)
        with cls._shared_lock:
            if cls._shared_instance is None:
                instance = super().__new__(cls)
                instance._shared_ready = False  # type: ignore[attr-defined]
                cls._shared_instance = instance
            return cls._shared_instance

    def __init__(self, config: BridgeConfig | None = None):
        if config is None and getattr(self, "_shared_ready", False):
            return
        self._config = config or BridgeConfig()
        self._socket: socket.socket | None = None
        self._state = ConnectionState.DISCONNECTED
        self._last_pong_time: float | None = None
        self._recv_buffer = b""
        self._io_lock = threading.Lock()
        if config is None:
            self._shared_ready = True  # type: ignore[attr-defined]

    @property
    def state(self) -> ConnectionState:
        return self._state

    @property
    def is_connected(self) -> bool:
        return self._state == ConnectionState.CONNECTED and self._socket is not None

    def connect(self) -> None:
        """Connect to the su_bridge socket with retry logic."""
        if self.is_connected:
            return

        last_error: Exception | None = None
        for attempt in range(self._config.max_retries):
            try:
                self._state = ConnectionState.CONNECTING
                self._socket = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                self._socket.settimeout(self._config.connect_timeout)
                self._socket.connect(self._config.socket_path)
                self._socket.settimeout(self._config.recv_timeout)
                self._state = ConnectionState.CONNECTED
                self._last_pong_time = None
                self._recv_buffer = b""
                return
            except (socket.error, OSError) as error:
                last_error = error
                self._cleanup_socket()
                if attempt < self._config.max_retries - 1:
                    time.sleep(self._config.retry_delay)

        self._state = ConnectionState.DISCONNECTED
        raise ConnectionError(
            f"Failed to connect after {self._config.max_retries} attempts: {last_error}"
        )

    def disconnect(self, force: bool = False) -> None:
        """Disconnect from the socket.

        Persistent bridges ignore soft disconnects so MCP tool `finally` blocks
        do not tear down the shared keep-alive connection.
        """
        if self._config.persistent and not force:
            return
        self._state = ConnectionState.DISCONNECTED
        self._cleanup_socket()

    def _cleanup_socket(self) -> None:
        if self._socket:
            try:
                self._socket.close()
            except Exception:
                pass
            self._socket = None
        self._recv_buffer = b""

    def _recv_json_line(self) -> dict[str, Any]:
        assert self._socket is not None
        # Keep raw bytes until a full line arrives. Decoding each recv chunk
        # breaks when a 64KiB read splits a multi-byte UTF-8 character, which
        # made organize queries of Chinese entity names look like a lost receipt.
        while b"\n" not in self._recv_buffer:
            chunk = self._socket.recv(65536)
            if not chunk:
                raise ConnectionError("Empty response from server")
            self._recv_buffer += chunk

        line, self._recv_buffer = self._recv_buffer.split(b"\n", 1)
        text = line.decode("utf-8").strip()
        if not text:
            raise ConnectionError("Empty JSON line from server")
        return json.loads(text)

    def _send_once(self, data: dict[str, Any]) -> dict[str, Any]:
        if not self.is_connected:
            raise ConnectionError(f"Not connected (state: {self._state.value})")
        assert self._socket is not None
        self._socket.settimeout(self._timeout_for(data))
        message = json.dumps(data) + "\n"
        self._socket.sendall(message.encode("utf-8"))
        return self._recv_json_line()

    def _timeout_for(self, data: dict[str, Any]) -> float:
        method = str(data.get("method") or "")
        params = data.get("params") if isinstance(data.get("params"), dict) else {}
        operation = str(params.get("operation_type") or "")
        long_methods = {"execute_operations", "query_entities", "get_scene_info", "organize_project_entities"}
        long_ops = {
            "execute_operations",
            "query_entities",
            "get_scene_info",
            "organize_project_entities",
            "execute_project_model",
            "verify_scene_against_design_model",
        }
        if method in long_methods or operation in long_ops or method == "execute_operations":
            return self._config.long_recv_timeout
        if method == "execute_operation" and operation in {"query_entities"}:
            return self._config.long_recv_timeout
        return self._config.recv_timeout

    def send(self, data: dict[str, Any]) -> dict[str, Any]:
        """Send JSON-RPC request and receive one newline-delimited response."""
        with self._io_lock:
            self.connect()
            try:
                return self._send_once(data)
            except (socket.error, OSError, ConnectionError, TimeoutError, ValueError) as error:
                self._state = ConnectionState.DISCONNECTED
                self._cleanup_socket()
                # A write may already have changed the SketchUp model even if
                # its response was lost. Retrying execute_operation(s) here can
                # duplicate entities; only the side-effect-free ping is safe.
                if data.get("method") != "ping":
                    raise ConnectionError(
                        "SuBridge response was lost after sending the request; "
                        "execution outcome is unknown, so the write was not retried."
                    ) from error
                self.connect()
                return self._send_once(data)

    def ping(self) -> PingResult:
        start_time = time.monotonic()
        try:
            response = self.send(
                {
                    "jsonrpc": "2.0",
                    "method": "ping",
                    "params": {"timestamp": start_time},
                    "id": f"ping_{int(start_time * 1000)}",
                }
            )
            latency_ms = (time.monotonic() - start_time) * 1000
            if response.get("result", {}).get("status") == "pong":
                self._last_pong_time = time.monotonic()
                return PingResult(success=True, latency_ms=latency_ms)
            return PingResult(success=False, error="Invalid pong response")
        except Exception as error:
            return PingResult(success=False, error=str(error))

    def wait_for_connection(self, timeout: float = 10.0) -> bool:
        start_time = time.monotonic()
        while time.monotonic() - start_time < timeout:
            try:
                self.connect()
                result = self.ping()
                if result.success:
                    return True
            except Exception:
                pass
            time.sleep(0.5)
        return False

    def __enter__(self) -> "SocketBridge":
        self.connect()
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        self.disconnect()

    def __del__(self) -> None:
        try:
            self.disconnect(force=True)
        except Exception:
            pass


class SyncSocketBridge(SocketBridge):
    """Synchronous wrapper for SocketBridge with blocking operations."""

    def __init__(self, config: BridgeConfig | None = None):
        super().__init__(config or BridgeConfig(persistent=False))

    def send_and_wait(self, data: dict[str, Any], timeout: float | None = None) -> dict[str, Any]:
        self.connect()
        assert self._socket is not None
        self._socket.settimeout(timeout or self._timeout_for(data))
        request_id = data.get("id", f"req_{time.monotonic()}")
        data["id"] = request_id
        message = json.dumps(data) + "\n"
        self._socket.sendall(message.encode("utf-8"))
        return self._recv_json_line()


def create_bridge(socket_path: str = "/tmp/su_bridge.sock") -> SocketBridge:
    """Factory for a private (non-shared) bridge to a custom socket path."""
    return SocketBridge(BridgeConfig(socket_path=socket_path, persistent=True))
