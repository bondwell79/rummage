# Servidor relay rummage

`server.py` implementa el descubrimiento de peers y la retransmisión de mensajes por HTTP. Requiere Python 3.10 o posterior y no tiene dependencias externas. El cliente no establece conexiones directas con otros peers: publica mensajes en una cola por destinatario y consulta su propia cola.

## Ejecución local

Desde la raíz del proyecto:

```bash
python signaling-server/server.py
```

Escucha por defecto en `0.0.0.0:8787`. Se puede cambiar el puerto con la variable de entorno `PORT`. Presencia y colas se guardan en memoria, son volátiles y caducan tras 15 minutos. Los clientes consultan cada 2 segundos.

## API

| Método y ruta | Descripción |
|---|---|
| `POST /api/peer` | Registrar presencia usando `peerId` y secreto aleatorio local |
| `GET /api/peers?exclude=:peerId` | Consultar peers presentes |
| `POST /api/peer/:peerId/heartbeat` | Renovar presencia (requiere `X-Peer-Token`) |
| `GET /api/peer/:peerId/messages` | Leer y retirar hasta 100 mensajes o 1 MiB de la cola (requiere `X-Peer-Token`) |
| `POST /api/messages` | Encolar hasta 4 mensajes para un destinatario (requiere `X-Peer-Token`) |
| `DELETE /api/peer/:peerId` | Retirar presencia (requiere `X-Peer-Token`) |
| `GET /health` | Estado básico, peers y cantidad de mensajes en cola |

Los mensajes individuales tienen un límite de 128 KiB y 20.000 nodos JSON. Cada cola admite hasta 10.000 mensajes o 192 MiB contabilizados como memoria Python estimada, lo que ocurra primero; el límite agregado es de 20.000 mensajes y 256 MiB estimados. El cuerpo de solicitud se limita a 512 KiB, hay un máximo de 1.000 peers activos y 16 solicitudes concurrentes, con timeout de socket de 10 segundos. La estimación de objetos limita la cola, pero no constituye una medición exacta del RSS del proceso.

## Seguridad y operación

Este servidor **no está preparado para exponerse directamente a Internet ni para producción**. Los límites reducen el crecimiento local, pero no implementa cuentas, autenticación de identidad, autorización de contenido ni rate limiting por IP. El secreto aleatorio se crea y conserva en el cliente y protege las operaciones del peer registrado, pero no verifica la identidad humana; CORS abierto tampoco es control de acceso. La aplicación y el servidor intercambian contenido en texto claro salvo que el despliegue esté detrás de HTTPS, y el relay puede leer todo el contenido retransmitido. No hay cifrado de extremo a extremo. La presencia y las colas son volátiles, pertenecen a un solo proceso y no se comparten entre instancias.

Para pruebas, colócalo detrás de un proxy inverso mantenido, configura HTTPS y límites de conexión/tamaño, monitoriza memoria y ancho de banda, y restringe el acceso de red. Antes de producción se requiere diseñar y probar controles de identidad, autorización, cuotas, validación y antiabuso.
