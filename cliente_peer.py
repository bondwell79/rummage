#!/usr/bin/env python3
"""Peer headless que conserva y replica el catalogo de rummage.

Uso:
    python cliente_peer.py
    python cliente_peer.py --relay https://relay.example
    python cliente_peer.py --state C:/ruta/privada/catalogo.json

La identidad y el catalogo se guardan fuera del repositorio por defecto.
"""

import argparse
import hashlib
import json
import math
import os
import re
import secrets
import signal
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


PEER_ID_RE = re.compile(r"^[a-f0-9]{24}$")
TOKEN_RE = re.compile(r"^[a-f0-9]{64}$")
CHUNK_SIZE = 16 * 1024
MAX_TRANSFER_CHARS = 64 * 1024 * 1024
MAX_TRANSFER_PARTS = MAX_TRANSFER_CHARS // CHUNK_SIZE
MAX_MESSAGE_RESPONSE_BYTES = 2 * 1024 * 1024
MAX_STATE_BYTES = 512 * 1024 * 1024
PRODUCT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000
DEFAULT_RELAY_URL = "https://rummage.website:443"


class RelayError(Exception):
    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


def default_state_path():
    if os.name == "nt":
        root = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
    else:
        root = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local" / "state"))
    return root / "rummage" / "cliente_peer.json"


def finite_number(value, default=0):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    try:
        return value if math.isfinite(value) else default
    except OverflowError:
        return default


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


class ClientePeer:
    def __init__(self, relay_url, state_path, poll_interval=2.0, publish_interval=600.0):
        parsed = urllib.parse.urlparse(relay_url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError("La URL del relay debe comenzar con http:// o https://")
        self.relay_url = relay_url.rstrip("/") + "/"
        self.state_path = Path(state_path).expanduser()
        self.poll_interval = max(0.5, poll_interval)
        self.publish_interval = max(10.0, publish_interval)
        self.stop_event = threading.Event()
        self.registered = False
        self.known_peers = set()
        self.products = {}
        self.transfers = {}
        self.last_heartbeat = 0.0
        self.last_publish = 0.0
        self.peer_id = ""
        self.token = ""
        self.load_state()

    def load_state(self):
        if not self.state_path.exists():
            self.peer_id = secrets.token_hex(12)
            self.token = secrets.token_hex(32)
            return
        if self.state_path.stat().st_size > MAX_STATE_BYTES:
            raise ValueError(f"El archivo de estado supera {MAX_STATE_BYTES} bytes")
        try:
            state = json.loads(self.state_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ValueError(f"No se pudo leer el estado {self.state_path}: {error}") from error
        peer_id = state.get("peerId") if isinstance(state, dict) else None
        token = state.get("token") if isinstance(state, dict) else None
        if not isinstance(peer_id, str) or not PEER_ID_RE.fullmatch(peer_id):
            peer_id = secrets.token_hex(12)
        if not isinstance(token, str) or not TOKEN_RE.fullmatch(token):
            token = secrets.token_hex(32)
        self.peer_id = peer_id.lower()
        self.token = token.lower()
        saved_products = state.get("products", []) if isinstance(state, dict) else []
        if isinstance(saved_products, list):
            for product in saved_products:
                if isinstance(product, dict) and isinstance(product.get("id"), str):
                    self.products[product["id"]] = product

    def save_state(self):
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        state = {
            "peerId": self.peer_id,
            "token": self.token,
            "products": sorted(self.products.values(), key=lambda product: product.get("id", "")),
        }
        encoded = json_bytes(state)
        if len(encoded) > MAX_STATE_BYTES:
            raise ValueError(f"El catalogo supera el limite local de {MAX_STATE_BYTES} bytes")
        temporary_path = self.state_path.with_name(self.state_path.name + ".tmp")
        try:
            with temporary_path.open("wb") as output:
                output.write(encoded)
                output.flush()
                os.fsync(output.fileno())
            if os.name != "nt":
                os.chmod(temporary_path, 0o600)
            os.replace(temporary_path, self.state_path)
            if os.name != "nt":
                os.chmod(self.state_path, 0o600)
        finally:
            try:
                temporary_path.unlink()
            except FileNotFoundError:
                pass

    def request(self, method, path, payload=None, authenticated=True):
        headers = {"Accept": "application/json"}
        data = None
        if payload is not None:
            data = json_bytes(payload)
            headers["Content-Type"] = "application/json"
        if authenticated:
            headers["X-Peer-Token"] = self.token
        url = urllib.parse.urljoin(self.relay_url, path.lstrip("/"))
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                raw = response.read(MAX_MESSAGE_RESPONSE_BYTES + 1)
                if len(raw) > MAX_MESSAGE_RESPONSE_BYTES:
                    raise RelayError("Respuesta del relay demasiado grande", response.status)
                return json.loads(raw.decode("utf-8")) if raw else {}
        except urllib.error.HTTPError as error:
            try:
                raw = error.read(MAX_MESSAGE_RESPONSE_BYTES)
                try:
                    body = json.loads(raw.decode("utf-8")) if raw else {}
                except (UnicodeDecodeError, json.JSONDecodeError):
                    body = {}
                message = body.get("error") if isinstance(body, dict) else None
                raise RelayError(message or f"El relay respondio HTTP {error.code}", error.code) from error
            finally:
                error.close()
        except (urllib.error.URLError, TimeoutError, OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
            raise RelayError(f"No se pudo completar {method} {path}: {error}") from error

    def register(self):
        try:
            result = self.request("POST", "/api/peer", {
                "peerId": self.peer_id,
                "token": self.token,
            }, authenticated=False)
        except RelayError as error:
            if error.status != 403:
                raise
            self.peer_id = secrets.token_hex(12)
            self.token = secrets.token_hex(32)
            self.save_state()
            result = self.request("POST", "/api/peer", {
                "peerId": self.peer_id,
                "token": self.token,
            }, authenticated=False)
        if result.get("peerId") != self.peer_id:
            raise RelayError("El relay no confirmo el registro del peer")
        self.registered = True
        self.known_peers.clear()
        self.last_heartbeat = time.time()
        self.save_state()
        print(f"[cliente_peer] Registrado como {self.peer_id} en {self.relay_url}", flush=True)

    def update_products(self, incoming):
        if not isinstance(incoming, list):
            return False
        changed = False
        for product in incoming:
            if not isinstance(product, dict):
                continue
            product_id = product.get("id")
            if not isinstance(product_id, str) or not product_id or len(product_id) > 256:
                continue
            try:
                json_bytes(product)
            except (TypeError, ValueError, RecursionError):
                continue
            existing = self.products.get(product_id)
            if existing is None:
                self.products[product_id] = product
                changed = True
                continue
            incoming_revision = finite_number(product.get("revision"), 0)
            current_revision = finite_number(existing.get("revision"), 0)
            incoming_updated = finite_number(product.get("updatedAt") or product.get("timestamp"), 0)
            current_updated = finite_number(existing.get("updatedAt") or existing.get("timestamp"), 0)
            if incoming_revision > current_revision or (
                incoming_revision == current_revision and incoming_updated > current_updated
            ):
                self.products[product_id] = product
                changed = True
        return changed

    def expire_products(self):
        now_ms = int(time.time() * 1000)
        changed = False
        for product in self.products.values():
            if product.get("deleted"):
                continue
            expires_at = finite_number(product.get("expiresAt"), None)
            if expires_at is None:
                expires_at = finite_number(product.get("timestamp"), 0) + PRODUCT_LIFETIME_MS
            if expires_at > now_ms:
                continue
            revision = finite_number(product.get("revision"), 0)
            updated_at = finite_number(product.get("updatedAt") or product.get("timestamp"), 0)
            product["deleted"] = True
            product["revision"] = revision + 1
            product["updatedAt"] = max(now_ms, updated_at + 1)
            changed = True
        return changed

    def current_snapshot(self):
        return {
            "products": sorted(self.products.values(), key=lambda product: product.get("id", "")),
            "reviews": [],
            "deals": [],
            "messages": [],
        }

    def snapshot_digest(self, snapshot):
        return hashlib.sha256(json_bytes(snapshot)).hexdigest()

    def send_batch(self, peer_id, records):
        self.request("POST", "/api/messages", {
            "from": self.peer_id,
            "to": peer_id,
            "messages": [{"id": message_id, "message": message} for message_id, message in records],
        })

    def send_to_peer(self, peer_id, message):
        if peer_id == self.peer_id:
            return
        body = json.dumps(message, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        if len(body) > MAX_TRANSFER_CHARS:
            raise ValueError("El snapshot supera el limite de transferencia de 64 MiB")
        transfer_id = message.get("replicationId") or secrets.token_hex(12)
        if len(body) <= CHUNK_SIZE:
            self.send_batch(peer_id, [(transfer_id, message)])
            return
        total = math.ceil(len(body) / CHUNK_SIZE)
        if total > MAX_TRANSFER_PARTS:
            raise ValueError("El snapshot requiere demasiados fragmentos")
        records = []
        for index in range(total):
            records.append((f"{transfer_id}:{index}", {
                "type": "sync-chunk",
                "transferId": transfer_id,
                "index": index,
                "total": total,
                "data": body[index * CHUNK_SIZE:(index + 1) * CHUNK_SIZE],
            }))
            if len(records) == 4:
                self.send_batch(peer_id, records)
                records = []
        if records:
            self.send_batch(peer_id, records)

    def publish_to(self, peer_id):
        if peer_id == self.peer_id:
            return
        snapshot = self.current_snapshot()
        digest = self.snapshot_digest(snapshot)
        bucket = int(time.time() // self.publish_interval)
        self.send_to_peer(peer_id, {
            "type": "sync",
            "replicationId": f"{digest}.{bucket}",
            "data": snapshot,
        })

    def publish(self, exclude=None):
        for peer_id in sorted(self.known_peers):
            if peer_id == exclude:
                continue
            try:
                self.publish_to(peer_id)
            except (RelayError, ValueError) as error:
                print(f"[cliente_peer] No se pudo sincronizar con {peer_id}: {error}", file=sys.stderr, flush=True)

    def accept_sync(self, sender, message):
        data = message.get("data")
        if not isinstance(data, dict):
            return False
        changed = self.update_products(data.get("products", []))
        if self.expire_products():
            changed = True
        if changed:
            self.save_state()
            print(f"[cliente_peer] Catalogo actualizado: {len(self.products)} productos", flush=True)
            self.publish(exclude=sender)
        return changed

    def ack_record(self, sender, message_id):
        if not isinstance(sender, str) or not PEER_ID_RE.fullmatch(sender):
            return None
        if not isinstance(message_id, str) or not message_id:
            return None
        return {"from": sender.lower(), "id": message_id}

    def process_message(self, item):
        sender = item.get("from") if isinstance(item, dict) else None
        message_id = item.get("id") if isinstance(item, dict) else None
        message = item.get("message") if isinstance(item, dict) else None
        ack = self.ack_record(sender, message_id)
        if ack is None or not isinstance(message, dict) or sender == self.peer_id:
            return [ack] if ack else []
        if message.get("type") == "sync-chunk":
            return self.process_chunk(sender, message, ack)
        if message.get("type") == "sync":
            self.accept_sync(sender, message)
        elif message.get("type") == "hello":
            self.publish_to(sender)
        return [ack]

    def process_chunk(self, sender, message, ack):
        index = message.get("index")
        total = message.get("total")
        transfer_id = message.get("transferId")
        data = message.get("data")
        if (not isinstance(index, int) or isinstance(index, bool) or
                not isinstance(total, int) or isinstance(total, bool) or
                not 0 <= index < total <= MAX_TRANSFER_PARTS or
                not isinstance(transfer_id, str) or not transfer_id or len(transfer_id) > 96 or
                not isinstance(data, str) or len(data.encode("utf-8")) > CHUNK_SIZE * 4):
            return [ack]
        key = (sender, transfer_id)
        transfer = self.transfers.get(key)
        if transfer is None:
            transfer = {"parts": [None] * total, "acks": {}, "size": 0, "created": time.time()}
            self.transfers[key] = transfer
        if len(transfer["parts"]) != total:
            self.transfers.pop(key, None)
            return [*transfer["acks"].values(), ack]
        transfer["acks"][ack["id"]] = ack
        if transfer["parts"][index] is not None:
            return []
        transfer["parts"][index] = data
        transfer["size"] += len(data)
        if transfer["size"] > MAX_TRANSFER_CHARS:
            self.transfers.pop(key, None)
            return list(transfer["acks"].values())
        if any(part is None for part in transfer["parts"]):
            return []
        self.transfers.pop(key, None)
        try:
            assembled = json.loads("".join(transfer["parts"]))
            if not isinstance(assembled, dict) or assembled.get("type") != "sync":
                return list(transfer["acks"].values())
            self.accept_sync(sender, assembled)
        except (json.JSONDecodeError, UnicodeDecodeError, RelayError, OSError, ValueError) as error:
            print(f"[cliente_peer] Fragmentos invalidos de {sender}: {error}", file=sys.stderr, flush=True)
        return list(transfer["acks"].values())

    def expire_transfers(self):
        cutoff = time.time() - 120
        for key, transfer in list(self.transfers.items()):
            if transfer["created"] < cutoff:
                self.transfers.pop(key, None)

    def acknowledge(self, acknowledgements):
        for offset in range(0, len(acknowledgements), 100):
            self.request("POST", f"/api/peer/{self.peer_id}/ack", {
                "messages": acknowledgements[offset:offset + 100],
            })

    def poll_once(self):
        peers = self.request("GET", f"/api/peers?exclude={self.peer_id}")
        current_peers = {
            peer.get("peerId", "").lower()
            for peer in peers
            if isinstance(peer, dict) and isinstance(peer.get("peerId"), str) and
            PEER_ID_RE.fullmatch(peer.get("peerId", "")) and peer.get("peerId", "").lower() != self.peer_id
        }
        new_peers = current_peers - self.known_peers
        self.known_peers = current_peers
        for peer_id in sorted(new_peers):
            print(f"[cliente_peer] Peer activo: {peer_id}", flush=True)
            self.publish_to(peer_id)
        if new_peers:
            self.last_publish = time.time()

        result = self.request("GET", f"/api/peer/{self.peer_id}/messages")
        acknowledgements = []
        for item in result.get("messages", []) if isinstance(result, dict) else []:
            try:
                acknowledgements.extend(self.process_message(item))
            except (RelayError, OSError, ValueError) as error:
                print(f"[cliente_peer] Error procesando mensaje: {error}", file=sys.stderr, flush=True)
        self.expire_transfers()
        self.acknowledge([item for item in acknowledgements if item])

        now = time.time()
        if now - self.last_heartbeat >= 30:
            self.request("POST", f"/api/peer/{self.peer_id}/heartbeat", {})
            self.last_heartbeat = now
        if now - self.last_publish >= self.publish_interval:
            self.publish()
            self.last_publish = now

    def run(self):
        self.expire_products()
        self.save_state()
        print(f"[cliente_peer] Catalogo local: {len(self.products)} productos", flush=True)
        while not self.stop_event.is_set():
            try:
                if not self.registered:
                    self.register()
                self.poll_once()
            except RelayError as error:
                print(f"[cliente_peer] Relay no disponible: {error}", file=sys.stderr, flush=True)
                if error.status == 403:
                    self.registered = False
            except (OSError, ValueError) as error:
                print(f"[cliente_peer] Error: {error}", file=sys.stderr, flush=True)
            self.stop_event.wait(self.poll_interval)

    def stop(self):
        self.stop_event.set()

    def unregister(self):
        if not self.registered:
            return
        try:
            self.request("DELETE", f"/api/peer/{self.peer_id}")
            print("[cliente_peer] Peer desconectado", flush=True)
        except RelayError as error:
            print(f"[cliente_peer] No se pudo retirar presencia: {error}", file=sys.stderr, flush=True)
        self.registered = False


def parse_args():
    parser = argparse.ArgumentParser(description="Peer headless para conservar y replicar productos de rummage")
    parser.add_argument(
        "--relay",
        default=os.environ.get("RUMMAGE_RELAY_URL", DEFAULT_RELAY_URL),
        help=f"URL base del relay (por defecto: {DEFAULT_RELAY_URL} o RUMMAGE_RELAY_URL)",
    )
    parser.add_argument("--state", type=Path, default=default_state_path(), help="Archivo privado para identidad y catalogo")
    parser.add_argument("--poll-interval", type=float, default=2.0, help="Segundos entre consultas (minimo 0.5)")
    parser.add_argument("--publish-interval", type=float, default=600.0, help="Segundos entre snapshots anti-entropia")
    return parser.parse_args()


def main():
    args = parse_args()
    client = ClientePeer(args.relay, args.state, args.poll_interval, args.publish_interval)
    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, lambda _signum, _frame: client.stop())
    try:
        client.run()
    finally:
        client.save_state()
        client.unregister()


if __name__ == "__main__":
    main()
