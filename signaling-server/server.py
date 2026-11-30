"""Bounded in-memory HTTP relay. Persistent catalog replicas belong to peers."""

import json
import os
import re
import secrets
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

PORT = int(os.environ.get("PORT", 8080))
HOST = "0.0.0.0"
MAX_PROCESS_MEMORY_BYTES = 512 * 1024 * 1024
MAX_BODY_BYTES = 512 * 1024
MAX_MESSAGE_BYTES = 128 * 1024
MAX_MESSAGE_NODES = 20_000
MAX_ACTIVE_PEERS = 1_000
MAX_CONCURRENT_REQUESTS = 8
REQUEST_TIMEOUT_SEC = 10
MAX_BATCH_MESSAGES = 4
MAX_QUEUE_MESSAGES = 10_000
MAX_TOTAL_QUEUE_MESSAGES = 20_000
MAX_QUEUE_BYTES = 192 * 1024 * 1024
MAX_TOTAL_QUEUE_BYTES = 256 * 1024 * 1024
MAX_POLL_MESSAGES = 100
MAX_POLL_BYTES = 1 * 1024 * 1024
PRESENCE_TTL_SEC = 15 * 60
QUEUE_TTL_SEC = 6 * 3600
MESSAGE_LEASE_SEC = 60
MESSAGE_OVERHEAD_BYTES = 1_024
PEER_ID_RE = re.compile(r"^[a-f0-9]{24}$", re.IGNORECASE)
TOKEN_RE = re.compile(r"^[a-f0-9]{64}$", re.IGNORECASE)
MESSAGE_ID_RE = re.compile(r"^[a-zA-Z0-9._:-]{1,128}$")
BITCOIN_TXID_RE = re.compile(r"^[a-f0-9]{64}$", re.IGNORECASE)
BITCOIN_ADDRESS_RE = re.compile(r"^(?:[13][a-km-zA-HJ-NP-Z1-9]{25,34}|bc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{11,71})$")
MAX_SATOSHIS = 21_000_000 * 100_000_000
MAX_BITCOIN_API_RESPONSE_BYTES = 2 * 1024 * 1024

peers = {}  # Active presence only.
queues = {}  # Recipient -> pending in-memory message records.
queue_bytes = {}
queue_keys = {}  # Recipient -> (sender, messageId) set for pending-message dedupe.
queued_bytes_total = 0
queued_message_count = 0
lock = threading.RLock()
_memory_job_handle = None


def estimate_message_memory(message):
    """Bound queued Python objects by a conservative recursive size estimate."""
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


def enforce_process_memory_limit():
    """Ask the OS to cap this process; fail closed if the cap cannot be applied."""
    global _memory_job_handle
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        class BasicLimitInformation(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_longlong),
                ("PerJobUserTimeLimit", ctypes.c_longlong),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class IoCounters(ctypes.Structure):
            _fields_ = [(name, ctypes.c_ulonglong) for name in (
                "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                "ReadTransferCount", "WriteTransferCount", "OtherTransferCount",
            )]

        class ExtendedLimitInformation(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", BasicLimitInformation),
                ("IoInfo", IoCounters),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        kernel32.CreateJobObjectW.restype = ctypes.c_void_p
        kernel32.SetInformationJobObject.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        kernel32.SetInformationJobObject.restype = wintypes.BOOL
        kernel32.GetCurrentProcess.restype = ctypes.c_void_p
        kernel32.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.restype = wintypes.BOOL

        job = kernel32.CreateJobObjectW(None, None)
        if not job:
            raise OSError(ctypes.get_last_error(), "CreateJobObjectW failed")
        limits = ExtendedLimitInformation()
        limits.BasicLimitInformation.LimitFlags = 0x00000100  # per-process committed memory
        limits.ProcessMemoryLimit = MAX_PROCESS_MEMORY_BYTES
        if not kernel32.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            error = ctypes.get_last_error()
            kernel32.CloseHandle(job)
            raise OSError(error, "SetInformationJobObject failed")
        if not kernel32.AssignProcessToJobObject(job, kernel32.GetCurrentProcess()):
            error = ctypes.get_last_error()
            kernel32.CloseHandle(job)
            raise OSError(error, "No se pudo aplicar el límite de memoria al proceso")
        _memory_job_handle = job
        return

    if not sys.platform.startswith("linux"):
        raise RuntimeError("En este sistema configure un límite de memoria externo de 512 MiB")
    try:
        import resource
        address_space_limit = resource.RLIMIT_AS
    except (ImportError, AttributeError) as error:
        raise RuntimeError("Este sistema requiere un límite de memoria externo (cgroup/Job Object)") from error

    with open("/proc/self/statm", "r", encoding="ascii") as statm:
        virtual_pages = int(statm.read().split()[0])
    virtual_bytes = virtual_pages * os.sysconf("SC_PAGE_SIZE")
    if virtual_bytes > MAX_PROCESS_MEMORY_BYTES:
        raise RuntimeError(f"El proceso ya ocupa {virtual_bytes} bytes virtuales; supera el límite configurado")
    soft, hard = resource.getrlimit(address_space_limit)
    limit = MAX_PROCESS_MEMORY_BYTES if hard == resource.RLIM_INFINITY else min(MAX_PROCESS_MEMORY_BYTES, hard)
    current_soft = limit if soft == resource.RLIM_INFINITY else min(soft, limit)
    resource.setrlimit(address_space_limit, (current_soft, limit))


def clean_expired():
    global queued_bytes_total
    global queued_message_count
    while True:
        time.sleep(60)
        now = time.time()
        with lock:
            for peer_id, peer in list(peers.items()):
                if now - peer["lastSeen"] > PRESENCE_TTL_SEC:
                    del peers[peer_id]
            for recipient, queue in list(queues.items()):
                remaining = [item for item in queue if now - item["createdAt"] <= QUEUE_TTL_SEC]
                if remaining:
                    queues[recipient] = remaining
                    queue_bytes[recipient] = sum(item["accountedSize"] for item in remaining)
                    queue_keys[recipient] = {(item["from"], item["id"]) for item in remaining}
                else:
                    queues.pop(recipient, None)
                    queue_bytes.pop(recipient, None)
                    queue_keys.pop(recipient, None)
            queued_bytes_total = sum(queue_bytes.values())
            queued_message_count = sum(len(queue) for queue in queues.values())


def fetch_mempool_json(path):
    request = urllib.request.Request(
        f"https://mempool.space/api{path}",
        headers={"Accept": "application/json", "User-Agent": "rummage-relay/1.0"},
    )
    with urllib.request.urlopen(request, timeout=8) as response:
        raw = response.read(MAX_BITCOIN_API_RESPONSE_BYTES + 1)
    if len(raw) > MAX_BITCOIN_API_RESPONSE_BYTES:
        raise ValueError("respuesta del explorador demasiado grande")
    return json.loads(raw.decode("utf-8"))


def fetch_mempool_text(path):
    request = urllib.request.Request(
        f"https://mempool.space/api{path}",
        headers={"Accept": "text/plain", "User-Agent": "rummage-relay/1.0"},
    )
    with urllib.request.urlopen(request, timeout=8) as response:
        raw = response.read(64)
    return raw.decode("ascii").strip()


def verify_bitcoin_payment(txid, address, satoshis, min_confirmations, not_before, fetch_json=None, fetch_text=None):
    fetch_json = fetch_json or fetch_mempool_json
    fetch_text = fetch_text or fetch_mempool_text
    try:
        transaction = fetch_json(f"/tx/{txid.lower()}")
    except urllib.error.HTTPError as error:
        if error.code == 404:
            error.close()
            return {"valid": False, "confirmations": 0, "receivedSatoshis": 0}
        raise

    if not isinstance(transaction, dict):
        raise ValueError("respuesta de transacción no válida")
    reported_txid = transaction.get("txid")
    if (not isinstance(reported_txid, str) or reported_txid.lower() != txid.lower() or
            not isinstance(transaction.get("status"), dict)):
        raise ValueError("respuesta de transacción no válida")
    status = transaction["status"]
    block_height = status.get("block_height")
    if status.get("confirmed") is not True or type(block_height) is not int or block_height < 0:
        return {"valid": False, "confirmations": 0, "receivedSatoshis": 0}
    block_time = status.get("block_time")
    if type(block_time) is not int or block_time < not_before:
        return {"valid": False, "confirmations": 0, "receivedSatoshis": 0}

    try:
        tip_height = int(fetch_text("/blocks/tip/height"))
    except (TypeError, ValueError) as error:
        raise ValueError("altura de bloque no válida") from error
    if tip_height < 0:
        raise ValueError("altura de bloque no válida")
    confirmations = max(0, tip_height - block_height + 1)

    outputs = transaction.get("vout")
    if not isinstance(outputs, list):
        raise ValueError("salidas de transacción no válidas")
    received_satoshis = 0
    for output in outputs:
        if not isinstance(output, dict) or output.get("scriptpubkey_address") != address:
            continue
        value = output.get("value")
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            raise ValueError("importe de salida no válido")
        received_satoshis += value
        if received_satoshis > MAX_SATOSHIS:
            raise ValueError("importe recibido superior al máximo de Bitcoin")

    return {
        "valid": confirmations >= min_confirmations and received_satoshis >= satoshis,
        "confirmations": confirmations,
        "receivedSatoshis": received_satoshis,
    }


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
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Peer-Id, X-Peer-Token")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (ConnectionResetError, BrokenPipeError, TimeoutError):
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
            raw = self.rfile.read(length)
            if len(raw) != length:
                return None
            return json.loads(raw.decode("utf-8")) if length else {}
        except (json.JSONDecodeError, UnicodeDecodeError, RecursionError, TimeoutError):
            return None

    def _authorized(self, peer_id):
        peer = peers.get(peer_id)
        return peer and secrets.compare_digest(peer["token"], self.headers.get("X-Peer-Token", ""))

    def log_message(self, format, *args):
        pass

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionResetError, BrokenPipeError, TimeoutError):
            self.close_connection = True

    def do_OPTIONS(self):
        self._send(204, {})

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            with lock:
                stats = {
                    "status": "ok", "peers": len(peers),
                    "queuedMessages": queued_message_count,
                    "accountedQueueBytes": queued_bytes_total,
                    "processMemoryLimitBytes": MAX_PROCESS_MEMORY_BYTES,
                    "queuePersistence": "memory-only",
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
                peers[peer_id]["lastSeen"] = time.time()
                batch = []
                response_bytes = 0
                now = time.time()
                for item in queues.get(peer_id, []):
                    if item["leaseUntil"] > now:
                        continue
                    if batch and response_bytes + item["size"] > MAX_POLL_BYTES:
                        break
                    item["leaseUntil"] = now + MESSAGE_LEASE_SEC
                    batch.append({"from": item["from"], "id": item["id"], "message": item["message"]})
                    response_bytes += item["size"]
                    if len(batch) >= MAX_POLL_MESSAGES:
                        break
                result = {"messages": batch}
            return self._send(200, result)

        return self._send(404, {"error": "ruta no encontrada"})

    def do_POST(self):
        global queued_bytes_total
        global queued_message_count
        path = urlparse(self.path).path
        body = self._read_json()
        if body is None or not isinstance(body, dict):
            return self._send(400, {"error": "JSON no válido o solicitud demasiado grande"})

        if path == "/api/bitcoin/verify":
            peer_id = self.headers.get("X-Peer-Id", "").lower()
            with lock:
                if not PEER_ID_RE.fullmatch(peer_id) or not self._authorized(peer_id):
                    return self._send(403, {"error": "peer no autorizado"})
                peers[peer_id]["lastSeen"] = time.time()
            txid = body.get("txid")
            address = body.get("address")
            satoshis = body.get("satoshis")
            min_confirmations = body.get("minConfirmations")
            not_before = body.get("notBefore")
            if (not isinstance(txid, str) or not BITCOIN_TXID_RE.fullmatch(txid) or
                    not isinstance(address, str) or not BITCOIN_ADDRESS_RE.fullmatch(address) or
                    not isinstance(satoshis, int) or isinstance(satoshis, bool) or
                    not 1 <= satoshis <= MAX_SATOSHIS or
                    not isinstance(min_confirmations, int) or isinstance(min_confirmations, bool) or
                    not 1 <= min_confirmations <= 1000 or
                    not isinstance(not_before, int) or isinstance(not_before, bool) or
                    not 0 <= not_before <= int(time.time()) + 60):
                return self._send(400, {"error": "parámetros de verificación no válidos"})
            try:
                result = verify_bitcoin_payment(txid, address, satoshis, min_confirmations, not_before)
            except (urllib.error.URLError, TimeoutError, OSError, ValueError, json.JSONDecodeError):
                return self._send(502, {"error": "no se pudo verificar con el explorador Bitcoin"})
            return self._send(200, result)

        if path == "/api/peer":
            peer_id, token = body.get("peerId", ""), body.get("token", "")
            if (not isinstance(peer_id, str) or not PEER_ID_RE.fullmatch(peer_id) or
                    not isinstance(token, str) or not TOKEN_RE.fullmatch(token)):
                return self._send(400, {"error": "peerId o token no válido"})
            peer_id, token = peer_id.lower(), token.lower()
            with lock:
                current = peers.get(peer_id)
                if current and not secrets.compare_digest(current["token"], token):
                    return self._send(403, {"error": "peerId ya registrado con otras credenciales"})
                if not current and len(peers) >= MAX_ACTIVE_PEERS:
                    return self._send(503, {"error": "límite de peers activos alcanzado"})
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

        match = re.fullmatch(r"/api/peer/([a-fA-F0-9]{24})/ack", path)
        if match:
            peer_id = match.group(1).lower()
            acknowledgements = body.get("messages")
            if (not isinstance(acknowledgements, list) or len(acknowledgements) > MAX_POLL_MESSAGES or
                    any(not isinstance(item, dict) or not isinstance(item.get("from"), str) or
                        not PEER_ID_RE.fullmatch(item["from"]) or not isinstance(item.get("id"), str) or
                        not MESSAGE_ID_RE.fullmatch(item["id"]) for item in acknowledgements)):
                return self._send(400, {"error": "confirmación no válida"})
            ack_keys = {(item["from"].lower(), item["id"]) for item in acknowledgements}
            with lock:
                if not self._authorized(peer_id):
                    return self._send(403, {"error": "peer no autorizado"})
                queue = queues.get(peer_id, [])
                remaining = [item for item in queue if (item["from"], item["id"]) not in ack_keys]
                removed = len(queue) - len(remaining)
                removed_bytes = sum(item["accountedSize"] for item in queue if (item["from"], item["id"]) in ack_keys)
                if remaining:
                    queues[peer_id] = remaining
                    queue_bytes[peer_id] = sum(item["accountedSize"] for item in remaining)
                    queue_keys[peer_id] = {(item["from"], item["id"]) for item in remaining}
                else:
                    queues.pop(peer_id, None)
                    queue_bytes.pop(peer_id, None)
                    queue_keys.pop(peer_id, None)
                queued_bytes_total -= removed_bytes
                queued_message_count -= removed
            return self._send(200, {"acknowledged": removed})

        if path not in ("/api/message", "/api/messages"):
            return self._send(404, {"error": "ruta no encontrada"})

        sender, recipient = body.get("from", ""), body.get("to", "")
        raw_messages = body.get("messages") if path == "/api/messages" else [body.get("message")]
        if (not isinstance(sender, str) or not PEER_ID_RE.fullmatch(sender) or
                not isinstance(recipient, str) or not PEER_ID_RE.fullmatch(recipient) or
                not isinstance(raw_messages, list) or not raw_messages or
                len(raw_messages) > MAX_BATCH_MESSAGES):
            return self._send(400, {"error": "mensaje no válido"})

        sender, recipient = sender.lower(), recipient.lower()
        messages, seen = [], set()
        for item in raw_messages:
            if path == "/api/messages":
                if not isinstance(item, dict) or not isinstance(item.get("message"), dict):
                    return self._send(400, {"error": "mensaje no válido"})
                message_id, message = item.get("id"), item["message"]
                if not isinstance(message_id, str) or not MESSAGE_ID_RE.fullmatch(message_id):
                    return self._send(400, {"error": "id de mensaje no válido"})
            else:
                message_id, message = secrets.token_hex(16), item
                if not isinstance(message, dict):
                    return self._send(400, {"error": "mensaje no válido"})
            if message_id in seen:
                continue
            seen.add(message_id)
            payload = json.dumps(message, separators=(",", ":"), ensure_ascii=False)
            size = len(payload.encode("utf-8"))
            accounted_size = estimate_message_memory(message)
            if size > MAX_MESSAGE_BYTES:
                return self._send(413, {"error": "mensaje demasiado grande"})
            if accounted_size is None:
                return self._send(413, {"error": "mensaje con estructura demasiado grande"})
            messages.append({
                "from": sender, "id": message_id, "message": message,
                "createdAt": 0, "leaseUntil": 0, "size": size, "accountedSize": accounted_size,
            })

        now = time.time()
        with lock:
            if not self._authorized(sender):
                return self._send(403, {"error": "peer no autorizado"})
            queue = queues.get(recipient, [])
            keys = queue_keys.get(recipient, set())
            new_messages = [item for item in messages if (sender, item["id"]) not in keys]
            if not new_messages:
                return self._send(202, {"queued": 0, "duplicates": len(messages)})
            added_bytes = sum(item["accountedSize"] for item in new_messages)
            if (len(queue) + len(new_messages) > MAX_QUEUE_MESSAGES or
                    queue_bytes.get(recipient, 0) + added_bytes > MAX_QUEUE_BYTES or
                    queued_message_count + len(new_messages) > MAX_TOTAL_QUEUE_MESSAGES or
                    queued_bytes_total + added_bytes > MAX_TOTAL_QUEUE_BYTES):
                return self._send(429, {"error": "límite de cola alcanzado"})
            for item in new_messages:
                item["createdAt"] = now
            queue.extend(new_messages)
            queues[recipient] = queue
            queue_keys[recipient] = keys | {(sender, item["id"]) for item in new_messages}
            queue_bytes[recipient] = queue_bytes.get(recipient, 0) + added_bytes
            queued_bytes_total += added_bytes
            queued_message_count += len(new_messages)
            peers[sender]["lastSeen"] = now
        return self._send(202, {"queued": len(new_messages), "duplicates": len(messages) - len(new_messages)})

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
    enforce_process_memory_limit()
    threading.Thread(target=clean_expired, daemon=True).start()
    server = BoundedThreadingHTTPServer((HOST, PORT), RelayHandler)
    print(f"[rummage-relay] Escuchando en http://{HOST}:{PORT}")
    print("[rummage-relay] Solo colas temporales en memoria; sin almacenamiento en disco.")
    print(f"[rummage-relay] Límite del proceso: {MAX_PROCESS_MEMORY_BYTES} bytes")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[rummage-relay] Servidor detenido.")
        server.server_close()
