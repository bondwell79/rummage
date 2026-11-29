# rummage

**rummage** es un prototipo web de compraventa entre personas. Permite publicar y buscar anuncios, gestionar ofertas y compraventas, valorar a otros usuarios y conversar sobre una compraventa cerrada. Cada navegador conserva una copia local y replica datos con otros peers; el servidor relay retransmite y encola temporalmente los mensajes, pero no mantiene una base de datos permanente del catálogo. El proyecto **no está aprobado ni preparado para producción**.

## Funcionalidades

- Catálogo con búsqueda y filtros por categoría, ciudad y precio.
- Publicación, edición y eliminación de anuncios con precio, descripción e imagen.
- Perfil local con nombre, ciudad y avatar.
- Ofertas, seguimiento de compraventas, valoraciones y chat asociado a una compraventa cerrada.
- Descubrimiento automático y retransmisión de mensajes mediante un servidor relay.
- Sincronización de anuncios, ofertas, mensajes y valoraciones entre peers.

## Arquitectura

La aplicación es HTML, CSS y JavaScript sin framework ni paso de compilación. `index.html` carga la interfaz y los módulos `relay.js`, `store.js` y `app.js`.

- `app.js` implementa la interfaz y las acciones de compraventa.
- `store.js` persiste anuncios, valoraciones, ofertas y mensajes en **IndexedDB**. El perfil, el identificador local del peer y la configuración del servidor se guardan en **localStorage**.
- `relay.js` implementa el cliente del relay HTTP. No crea conexiones directas entre navegadores.
- `signaling-server/server.py` descubre peers y retransmite mensajes mediante colas temporales en memoria. El contenido pasa por el servidor y no tiene cifrado de extremo a extremo.

## Comunicación mediante relay

### 1. Identidad y descubrimiento

Cada perfil de navegador crea un identificador aleatorio y un secreto aleatorio, conservados en `localStorage` bajo `rummage-peer-id` y `rummage-peer-token`. Al conectarse, registra ambos en el servidor (`POST /api/peer`); el servidor no devuelve el secreto y rechaza registrar el mismo ID con otras credenciales. Consulta `GET /api/peers` para detectar navegadores activos y envía heartbeats periódicos para mantener la presencia.

### 2. Cola de mensajes

Los datos de aplicación se envían al relay (`POST /api/messages`), donde se agregan a una cola por destinatario. Cada cliente consulta y vacía su cola (`GET /api/peer/:id/messages`); los mensajes para peers desconectados pueden quedar en memoria hasta 15 minutos. Las cargas grandes se dividen en fragmentos y se envían en lotes. El servidor no usa WebRTC, STUN, TURN ni conexiones entrantes a los dispositivos.

El servidor es parte del transporte de todos los mensajes, incluidos snapshots, imágenes, tratos, valoraciones y chat. TLS protege el trayecto cliente-servidor si se configura HTTPS, pero el servidor puede leer y alterar el contenido; no hay cifrado de extremo a extremo.

### 3. Sincronización y persistencia

Al descubrir un peer, el cliente envía un saludo por el relay y después una instantánea dirigida. Las modificaciones posteriores difunden snapshots a los peers activos. El receptor fusiona los registros en IndexedDB y devuelve cambios cuando corresponde; anuncios y tratos se comparan por revisión y fecha de actualización, y valoraciones y mensajes se incorporan por identificador único.

Las instantáneas grandes se dividen en fragmentos de 16 KiB, se agrupan en lotes y están limitadas a 64 MiB por transferencia. Los tratos y mensajes de chat se filtran por el ID declarado del peer y su participación; ese ID no está vinculado a una identidad verificada. El catálogo y las valoraciones se difunden a los peers activos. Si un navegador no está conectado, conserva sus datos localmente y puede recibir mensajes puestos en cola al volver mientras no hayan caducado.

## Ejecución

Sirve el directorio raíz como archivos estáticos con cualquier servidor web. No hay dependencias de frontend ni comando de build. Para conectar navegadores en equipos distintos, la aplicación necesita acceso a un servidor relay alcanzable por ambos. El cliente toma la URL del primer servidor de `Store.getSignalingServers()` en `store.js`.

Para ejecutar el servidor Python en desarrollo:

```bash
python signaling-server/server.py
```

El servidor escucha en `0.0.0.0:8787` por defecto y admite cambiar el puerto mediante `PORT`. El proceso limita por defecto a 1.000 peers activos, 16 peticiones concurrentes, 20.000 mensajes globales y 256 MiB estimados para las colas. Esos límites ayudan a contener memoria, pero no convierten el servidor en apto para producción: es un proceso HTTP en memoria, no persiste colas y no comparte estado entre instancias. No debe exponerse directamente a Internet.

## Seguridad y preparación para producción

**Estado: no listo para producción.** Esta es una revisión estática del código, no una auditoría independiente ni una garantía de seguridad. No hay suite automatizada de pruebas ni análisis de dependencias configurados.

- El relay recibe el contenido en texto claro después de terminar TLS, lo conserva temporalmente en memoria y puede inspeccionarlo o alterarlo. No hay cifrado de extremo a extremo.
- El servidor no implementa autenticación de cuentas, autorización de contenido ni límites de frecuencia. El secreto local protege las rutas de un peer, pero no verifica una identidad humana. `Access-Control-Allow-Origin: *` permite llamadas desde cualquier origen y **CORS no es un control de acceso**.
- Un cliente puede enviar datos falsos o provocar consumo de memoria, ancho de banda, CPU y almacenamiento local. Los límites actuales por cola/globales no sustituyen cuotas ni rate limiting por IP o usuario. El descubrimiento y la difusión por polling producen tráfico creciente con el número de peers.
- Alias, fotos, anuncios, ofertas y valoraciones no son verificados. No uses el sistema para pagos ni transacciones de valor como si tuviera protección de una plataforma de confianza.
- La aplicación guarda datos en el navegador y no ofrece recuperación, borrado remoto ni controles de acceso por cuenta. Los datos compartidos pueden permanecer en otros navegadores incluso después de borrarlos localmente.

Antes de una salida real, como mínimo:

- Configura el endpoint con HTTPS y sirve también la web exclusivamente por HTTPS.
- Sustituye las colas en memoria por un almacén compartido con cuotas y rate limiting por IP/peer, límites globales de memoria y ancho de banda, validación estricta de esquemas y métricas/alertas sin registrar mensajes privados.
- Define un modelo de identidad y autorización criptográficamente verificable; no confíes en el `peerId` anunciado por un cliente para decidir quién puede leer o modificar datos.
- Restringe CORS a los orígenes publicados cuando sea posible, añade cabeceras de seguridad y despliega detrás de infraestructura mantenida con TLS, firewall y protección contra abuso.
- Añade pruebas automatizadas de protocolo, validación de mensajes, sincronización/privacidad, retención de colas y regresión XSS; ejecuta análisis de dependencias y una auditoría independiente.
- Revisa privacidad, retención, moderación, protección al consumidor y obligaciones legales aplicables al mercado donde se publique.

## Límites del modelo

- Los datos permanentes se almacenan en los navegadores, no en una base de datos central. La disponibilidad depende de peers que tengan los datos y se conecten para compartirlos.
- La presencia y las colas del relay se guardan en memoria y caducan tras 15 minutos. Las colas son volátiles y se pierden al reiniciar el proceso.
- Todo el tráfico de sincronización pasa por el relay; el coste de ancho de banda y memoria crece con el número de peers y el tamaño de los datos replicados.
- La aplicación no implementa cuentas o autenticación centralizadas. El identificador local distingue peers, pero no constituye por sí mismo una verificación de identidad.
