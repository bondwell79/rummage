"""HTTP relay for rummage peers. Messages are queued in memory per recipient."""

import json
import os
import re
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

PORT = int(os.environ.get("PORT", 8787))
HOST = "0.0.0.0"
TTL_SEC = 15 * 60
MAX_BODY_BYTES = 512 * 1024
MAX_QUEUE_BYTES = 192 * 1024 * 1024
MAX_TOTAL_QUEUE_BYTES = 256 * 1024 * 1024
MAX_ACTIVE_PEERS = 1_000
MAX_QUEUE_MESSAGES = 10_000
MAX_TOTAL_QUEUE_MESSAGES = 20_000
MAX_POLL_MESSAGES = 100
MAX_POLL_BYTES = 1 * 1024 * 1024
MAX_BATCH_MESSAGES = 4
MAX_CONCURRENT_REQUESTS = 16
REQUEST_TIMEOUT_SEC = 10
MESSAGE_OVERHEAD_BYTES = 1_024
MAX_MESSAGE_NODES = 20_000
PEER_ID_RE = re.compile(r"^[a-f0-9]{24}$", re.IGNORECASE)
TOKEN_RE = re.compile(r"^[a-f0-9]{64}$", re.IGNORECASE)

peers = {}  # peerId -> {token, lastSeen}
queues = {}  # peerId -> [{from, message, queuedAt}]
queue_bytes = {}  # peerId -> estimated retained object bytes
queued_bytes_total = 0
queued_message_count = 0
lock = threading.Lock()


def estimate_message_memory(message):
    """Approximate retained Python object size and reject pathological trees."""
    stack = [message]
    total = 0
    nodes = 0
    while stack:
        value = stack.pop()
        nodes += 1
        if nodes > MAX_MESSAGE_NODES:
            return None
        total += sys.getsizeof(value)
        if isinstance(value, dict):
            stack.extend(value.keys())
            stack.extend(value.values())
        elif isinstance(value, (list, tuple)):
            stack.extend(value)
    return total + MESSAGE_OVERHEAD_BYTES


def clean_expired():
    global queued_bytes_total
    global queued_message_count
    while True:
        time.sleep(60)
        now = time.time()
        with lock:
            for peer_id, peer in list(peers.items()):
                if now - peer["lastSeen"] > TTL_SEC:
                    del peers[peer_id]
            for peer_id, queue in list(queues.items()):
                queue[:] = [item for item in queue if now - item["queuedAt"] <= TTL_SEC]
                queue_bytes[peer_id] = sum(item["accountedSize"] for item in queue)
                if not queue:
                    queues.pop(peer_id, None)
                    queue_bytes.pop(peer_id, None)
            queued_bytes_total = sum(queue_bytes.values())
            queued_message_count = sum(len(queue) for queue in queues.values())


class BoundedThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128

    def __init__(self, server_address, handler_class):
        self.request_slots = threading.BoundedSemaphore(MAX_CONCURRENT_REQUESTS)
        super().__init__(server_address, handler_class)

    def get_request(self):
        request, client_address = super().get_request()
        request.settimeout(REQUEST_TIMEOUT_SEC)
        return request, client_address

    def process_request(self, request, client_address):
        if not self.request_slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.request_slots.release()
            self.shutdown_request(request)
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.request_slots.release()


class RelayHandler(BaseHTTPRequestHandler):
    def _send(self, status_code, payload):
        body = b"" if status_code == 204 else json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Peer-Token")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (ConnectionResetError, BrokenPipeError):
            pass

    def _read_json(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
        except ValueError:
            return None
        if length < 0 or length > MAX_BODY_BYTES:
            self.close_connection = True
            return None
        try:
            return json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
        except (json.JSONDecodeError, UnicodeDecodeError, RecursionError):
            return None

    def _authorized(self, peer_id):
        peer = peers.get(peer_id)
        return peer and secrets.compare_digest(peer["token"], self.headers.get("X-Peer-Token", ""))

    def log_message(self, format, *args):
        pass

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionResetError, BrokenPipeError):
            pass

    def do_OPTIONS(self):
        self._send(204, {})

    def do_GET(self):
        global queued_bytes_total
        global queued_message_count
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            with lock:
                stats = {
                    "status": "ok",
                    "peers": len(peers),
                    "queuedMessages": queued_message_count,
                    "accountedQueueBytes": queued_bytes_total,
                }
            return self._send(200, stats)

        if parsed.path == "/api/peers":
            excluded = parse_qs(parsed.query).get("exclude", [None])[0]
            with lock:
                result = [{"peerId": peer_id} for peer_id in peers if peer_id != excluded]
            return self._send(200, result)

        match = re.fullmatch(r"/api/peer/([a-fA-F0-9]{24})/messages", parsed.path)
        if match:
            peer_id = match.group(1).lower()
            with lock:
                if not self._authorized(peer_id):
                    return self._send(403, {"error": "peer no autorizado"})
                peer = peers[peer_id]
                peer["lastSeen"] = time.time()
                queue = queues.get(peer_id, [])
                batch = []
                response_bytes = 0
                for item in queue[:MAX_POLL_MESSAGES]:
                    if batch and response_bytes + item["size"] > MAX_POLL_BYTES:
                        break
                    batch.append(item)
                    response_bytes += item["size"]
                remaining = queue[len(batch):]
                if remaining:
                    queues[peer_id] = remaining
                else:
                    queues.pop(peer_id, None)
                removed_bytes = sum(item["accountedSize"] for item in batch)
                remaining_bytes = max(0, queue_bytes.get(peer_id, 0) - removed_bytes)
                if remaining:
                    queue_bytes[peer_id] = remaining_bytes
                else:
                    queue_bytes.pop(peer_id, None)
                queued_bytes_total -= removed_bytes
                queued_message_count -= len(batch)
                result = {"messages": [{"from": item["from"], "message": item["message"]} for item in batch]}
            return self._send(200, result)

        return self._send(404, {"error": "ruta no encontrada"})

    def do_POST(self):
        global queued_bytes_total
        global queued_message_count
        path = urlparse(self.path).path
        body = self._read_json()
        if body is None or not isinstance(body, dict):
            return self._send(400, {"error": "JSON no válido o solicitud demasiado grande"})

        if path == "/api/peer":
            peer_id = body.get("peerId", "")
            token = body.get("token", "")
            if (not isinstance(peer_id, str) or not PEER_ID_RE.fullmatch(peer_id) or
                    not isinstance(token, str) or not TOKEN_RE.fullmatch(token)):
                return self._send(400, {"error": "peerId o token no válido"})
            peer_id = peer_id.lower()
            with lock:
                current = peers.get(peer_id)
                if current and not secrets.compare_digest(current["token"], token.lower()):
                    return self._send(403, {"error": "peerId ya registrado con otras credenciales"})
                if not current and len(peers) >= MAX_ACTIVE_PEERS:
                    return self._send(503, {"error": "límite de peers activos alcanzado"})
                token = token.lower()
                peers[peer_id] = {"token": token, "lastSeen": time.time()}
            return self._send(201, {"peerId": peer_id})

        match = re.fullmatch(r"/api/peer/([a-fA-F0-9]{24})/heartbeat", path)
        if match:
            peer_id = match.group(1).lower()
            with lock:
                if not self._authorized(peer_id):
                    return self._send(403, {"error": "peer no autorizado"})
                peers[peer_id]["lastSeen"] = time.time()
            return self._send(200, {"ok": True})

        if path in ("/api/message", "/api/messages"):
            sender = body.get("from", "")
            recipient = body.get("to", "")
            message_list = body.get("messages") if path == "/api/messages" else [body.get("message")]
            if (not isinstance(sender, str) or not PEER_ID_RE.fullmatch(sender) or
                    not isinstance(recipient, str) or not PEER_ID_RE.fullmatch(recipient) or
                    not isinstance(message_list, list) or not message_list or
                    len(message_list) > MAX_BATCH_MESSAGES or
                    any(not isinstance(message, dict) for message in message_list)):
                return self._send(400, {"error": "mensaje no válido"})
            sender, recipient = sender.lower(), recipient.lower()
            encoded_messages = []
            for message in message_list:
                size = len(json.dumps(message, separators=(",", ":")).encode("utf-8"))
                accounted_size = estimate_message_memory(message)
                if accounted_size is None:
                    return self._send(413, {"error": "mensaje con estructura demasiado grande"})
                encoded_messages.append((message, size, accounted_size))
            if any(size > 128 * 1024 for _, size, _ in encoded_messages):
                return self._send(413, {"error": "mensaje demasiado grande"})
            with lock:
                if not self._authorized(sender):
                    return self._send(403, {"error": "peer no autorizado"})
                queue = queues.get(recipient, [])
                queued_size = queue_bytes.get(recipient, 0)
                total_size = sum(accounted_size for _, _, accounted_size in encoded_messages)
                if (len(queue) + len(encoded_messages) > MAX_QUEUE_MESSAGES or
                        queued_size + total_size > MAX_QUEUE_BYTES or
                        queued_bytes_total + total_size > MAX_TOTAL_QUEUE_BYTES or
                        queued_message_count + len(encoded_messages) > MAX_TOTAL_QUEUE_MESSAGES):
                    return self._send(429, {"error": "cola del destinatario llena"})
                queued_at = time.time()
                queue.extend({"from": sender, "message": message, "queuedAt": queued_at,
                              "size": size, "accountedSize": accounted_size}
                             for message, size, accounted_size in encoded_messages)
                queues[recipient] = queue
                queue_bytes[recipient] = queued_size + total_size
                queued_bytes_total += total_size
                queued_message_count += len(encoded_messages)
                peers[sender]["lastSeen"] = time.time()
            return self._send(202, {"queued": len(encoded_messages)})

        return self._send(404, {"error": "ruta no encontrada"})

    def do_DELETE(self):
        match = re.fullmatch(r"/api/peer/([a-fA-F0-9]{24})", urlparse(self.path).path)
        if not match:
            return self._send(404, {"error": "ruta no encontrada"})
        peer_id = match.group(1).lower()
        with lock:
            if not self._authorized(peer_id):
                return self._send(403, {"error": "peer no autorizado"})
            peers.pop(peer_id, None)
        return self._send(200, {"ok": True})


if __name__ == "__main__":
    threading.Thread(target=clean_expired, daemon=True).start()
    server = BoundedThreadingHTTPServer((HOST, PORT), RelayHandler)
    print(f"[rummage-relay] Escuchando en http://{HOST}:{PORT}")
    print("[rummage-relay] API: POST /api/peer, GET /api/peers, GET /api/peer/:id/messages, POST /api/messages")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[rummage-relay] Servidor detenido.")
        server.server_close()
