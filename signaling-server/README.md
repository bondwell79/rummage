# Servidor relay rummage

`server.py` implementa el descubrimiento de peers y la retransmisión de mensajes por HTTP. Requiere Python 3.10 o posterior y no tiene dependencias externas. El cliente no establece conexiones directas con otros peers: publica mensajes en una cola por destinatario y consulta su propia cola.

## Ejecución local

Desde la raíz del proyecto:

```bash
python signaling-server/server.py
```

Escucha por defecto en `0.0.0.0:8787`. Se puede cambiar el puerto con `PORT`. No crea base de datos ni persiste contenido: presencia y colas viven en RAM y caducan tras 15 minutos. Los clientes consultan cada 2 segundos y confirman mensajes procesados; un mensaje sin confirmar vuelve a entregarse después de 60 segundos. Reiniciar el proceso elimina las colas; las copias del catálogo permanecen en IndexedDB de los peers.

## API

| Método y ruta | Descripción |
|---|---|
| `POST /api/peer` | Registrar presencia usando `peerId` y secreto aleatorio local |
| `GET /api/peers?exclude=:peerId` | Consultar peers presentes |
| `POST /api/peer/:peerId/heartbeat` | Renovar presencia (requiere `X-Peer-Token`) |
| `GET /api/peer/:peerId/messages` | Obtener un lease de hasta 100 mensajes o 1 MiB (requiere `X-Peer-Token`) |
| `POST /api/messages` | Encolar hasta 4 mensajes para un destinatario (requiere `X-Peer-Token`) |
| `POST /api/peer/:peerId/ack` | Confirmar hasta 100 mensajes procesados (requiere `X-Peer-Token`) |
| `DELETE /api/peer/:peerId` | Retirar presencia (requiere `X-Peer-Token`) |
| `POST /api/bitcoin/verify` | Verificar en mempool.space un `txid`, `address`, `satoshis`, `minConfirmations` y `notBefore` (requiere `X-Peer-Id` y `X-Peer-Token`); no persiste datos |
| `GET /health` | Estado básico, peers y cantidad de mensajes en cola |

Ejemplo de cuerpo para `POST /api/bitcoin/verify`:

```json
{"txid":"<64 caracteres hexadecimales>","address":"<dirección Bitcoin>","satoshis":10000,"minConfirmations":1,"notBefore":1700000000}
```

La respuesta incluye `valid`, `confirmations` y `receivedSatoshis`. `notBefore` es una marca Unix en segundos; la transacción debe haberse confirmado en un bloque con esa hora o posterior. La ruta consulta mempool.space por HTTPS; devuelve `502` si el explorador no está disponible. Es una verificación stateless: no conoce ni certifica el trato, ni impide por sí sola reutilizar un `txid` en varios tratos. El vendedor debe verificar con sus propios términos aceptados y no confiar en el resultado que le envíe el comprador.

Los mensajes individuales tienen un límite de 128 KiB y 20.000 nodos JSON. Cada cola admite hasta 10.000 mensajes o 192 MiB estimados; el límite agregado es de 20.000 mensajes y 256 MiB estimados. El proceso limita a 512 MiB la memoria comprometida mediante Windows Job Object; en Linux usa `RLIMIT_AS` y en producción debe complementarse con `MemoryMax=512M` de systemd/cgroup para limitar RSS. También limita solicitudes a 512 KiB, peers activos a 1.000, concurrencia a 8 y timeout de socket a 10 segundos.

## Seguridad y operación

Este servidor **no está preparado para exponerse directamente a Internet ni para producción multiinstancia**. Los límites reducen el crecimiento local, pero no implementa cuentas, autenticación de identidad, autorización de contenido ni rate limiting por IP. El secreto aleatorio se crea y conserva en el cliente y protege las operaciones del peer registrado, pero no verifica la identidad humana; CORS abierto tampoco es control de acceso. La aplicación y el servidor intercambian contenido en texto claro salvo que el despliegue esté detrás de HTTPS, y el relay puede leer los mensajes mientras están en cola. No hay cifrado de extremo a extremo. El contenido no se escribe a disco.

Para pruebas, colócalo detrás de un proxy inverso mantenido, configura HTTPS y límites de conexión/tamaño, monitoriza memoria y ancho de banda, y restringe el acceso de red. Antes de producción se requiere diseñar y probar controles de identidad, autorización, cuotas, validación y antiabuso.
