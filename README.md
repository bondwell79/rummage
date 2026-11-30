# rummage

**rummage** es un prototipo web de compraventa entre personas. Permite publicar y buscar anuncios, gestionar ofertas y compraventas, negociar por chat mientras un trato está pendiente o aceptado y valorar a otros usuarios. Cada navegador conserva una copia local y replica datos con otros peers; el servidor relay retransmite y encola temporalmente los mensajes, pero no mantiene una base de datos permanente del catálogo. El proyecto **no está aprobado ni preparado para producción**.

## Funcionalidades

- Catálogo con búsqueda y filtros por categoría, ciudad y precio.
- Publicación, edición y eliminación de anuncios con precio, descripción e imagen.
- Los anuncios caducan automáticamente a los 7 días en cada cliente y el borrado se replica entre peers.
- Documento PDF, ZIP, MD o TXT privado por anuncio; se entrega al comprador tras cerrar la venta.
- Perfil local con nombre, ciudad y avatar.
- Dirección de recepción Bitcoin para wallets externos, solicitudes de pago BIP21 y detección de pagos confirmados.
- Ofertas, seguimiento de compraventas, confirmación automática del pago Bitcoin o manual del vendedor, valoraciones y chat para negociar tratos pendientes o aceptados.
- Descubrimiento automático y retransmisión de mensajes mediante un servidor relay.
- Sincronización de anuncios, ofertas, mensajes y valoraciones entre peers.
- Instalación como aplicación web progresiva (PWA) en navegadores compatibles.

## Arquitectura

La aplicación es HTML, CSS y JavaScript sin framework ni paso de compilación. `index.html` carga la interfaz y los módulos `relay.js`, `store.js`, `replication.js` y `app.js`.

- `app.js` implementa la interfaz y las acciones de compraventa.
- `monedero.js` prepara solicitudes Bitcoin para un wallet externo y consulta mempool.space para verificar pagos; no genera, guarda ni exporta claves privadas.
- `store.js` persiste anuncios, valoraciones, ofertas y mensajes en **IndexedDB**. El perfil, el identificador local del peer y la configuración del servidor se guardan en **localStorage**.
- `store.js` conserva los adjuntos del vendedor y los documentos recibidos por separado de los anuncios públicos.
- `relay.js` implementa el transporte HTTP por relay; `replication.js` calcula versiones de snapshots, los vuelve a publicar cada 10 minutos y usa la fusión por ID/revisión de `store.js` para deduplicar el catálogo.
- `signaling-server/server.py` descubre peers y retransmite temporalmente mensajes por colas en RAM, con reintento por lease y confirmación del cliente. No persiste datos ni usa una base de datos; el contenido pasa por el servidor y no tiene cifrado de extremo a extremo.

## Comunicación mediante relay

### 1. Identidad y descubrimiento

Cada perfil de navegador crea un identificador aleatorio y un secreto aleatorio, conservados en `localStorage` bajo `rummage-peer-id` y `rummage-peer-token`. Al conectarse, registra ambos en el servidor (`POST /api/peer`); el servidor no devuelve el secreto y rechaza registrar el mismo ID con otras credenciales. Consulta `GET /api/peers` para detectar navegadores activos y envía heartbeats periódicos para mantener la presencia.

### 2. Cola de mensajes

Los datos de aplicación se envían al relay (`POST /api/messages`) y se encolan temporalmente en RAM por destinatario. Cada cliente consulta su cola (`GET /api/peer/:id/messages`) y confirma los mensajes procesados (`POST /api/peer/:id/ack`). Los mensajes sin confirmar se reintentan tras 60 segundos y las colas caducan tras 15 minutos; un reinicio del servidor las borra. Las copias duraderas viven en IndexedDB de los peers y vuelven a sincronizarse cuando se conectan. El servidor no usa WebRTC, STUN, TURN ni conexiones entrantes a los dispositivos.

El servidor es parte del transporte de todos los mensajes, incluidos snapshots, imágenes, tratos, valoraciones y chat. TLS protege el trayecto cliente-servidor si se configura HTTPS, pero el servidor puede leer y alterar el contenido; no hay cifrado de extremo a extremo.

### 3. Sincronización y persistencia

Al descubrir un peer y cada 10 minutos, `replication.js` publica una instantánea dirigida. También publica tras cambios locales, omitiendo versiones que ya envió recientemente. El receptor fusiona los registros en IndexedDB; productos se deduplican por ID y se resuelven por revisión/fecha de actualización, mientras que valoraciones y mensajes se deduplican por su ID.

Las fotos seleccionadas se reescalan y convierten a WebP en el navegador: anuncios hasta 1280 px/768 KiB y avatares hasta 384 px/192 KiB (archivo de entrada máximo 5 MiB). Las instantáneas se dividen en fragmentos de 16 KiB, se agrupan en lotes y están limitadas a 64 MiB por transferencia. Los tratos y mensajes de chat se filtran por el ID declarado del peer y su participación; ese ID no está vinculado a una identidad verificada. El catálogo y las valoraciones se difunden a los peers activos. Al volver un peer, la sincronización entre las réplicas recupera sus datos; los mensajes ya encolados solo viven en RAM y caducan en 15 minutos.

Cada anuncio puede tener un PDF, ZIP, MD o TXT de hasta 10 MiB. El archivo queda en IndexedDB del vendedor, no aparece en el catálogo ni en snapshots públicos. Cuando el trato pasa a `closed`, el vendedor lo incluye únicamente en la sincronización dirigida a ese comprador; el comprador lo guarda en su IndexedDB y lo puede descargar desde Compraventas cerradas. El archivo pasa en texto claro por el relay durante la entrega y no debe contener información que requiera confidencialidad frente al servidor.

## Ejecución

Sirve el directorio raíz como archivos estáticos con cualquier servidor web. No hay dependencias de frontend ni comando de build. Para conectar navegadores en equipos distintos, la aplicación necesita acceso a un servidor relay alcanzable por ambos. El cliente toma la URL del primer servidor de `Store.getSignalingServers()` en `store.js`.

La aplicación incluye un manifiesto y un service worker para poder instalarse desde navegadores compatibles. Para habilitar la instalación debe servirse por HTTPS (o desde `localhost` durante el desarrollo); el navegador mostrará su opción de instalación y, cuando la admita, el botón «Instalar app». El service worker conserva en caché la interfaz para abrirla sin conexión, pero el relay y la sincronización requieren conexión a Internet.

Para ejecutar el servidor Python en desarrollo:

```bash
python signaling-server/server.py
```

El servidor escucha en `0.0.0.0:8787` por defecto y no crea archivos de datos. El proceso impone un límite del SO de 512 MiB: Job Object en Windows y límite de espacio virtual en Linux. Limita además a 8 peticiones concurrentes, 1.000 peers activos, 20.000 mensajes pendientes y 256 MiB estimados para las colas temporales. Las colas se pierden al reiniciar; las réplicas de usuario son la fuente duradera. No debe exponerse directamente a Internet.

## Seguridad y preparación para producción

**Estado: no listo para producción.** Esta es una revisión estática del código, no una auditoría independiente ni una garantía de seguridad. No hay suite automatizada de pruebas ni análisis de dependencias configurados.

- El relay recibe el contenido en texto claro después de terminar TLS y lo mantiene temporalmente en RAM hasta su confirmación o caducidad; puede inspeccionarlo o alterarlo. No guarda copias en disco ni ofrece cifrado de extremo a extremo.
- El servidor no implementa autenticación de cuentas, autorización de contenido ni límites de frecuencia. El secreto local protege las rutas de un peer, pero no verifica una identidad humana. `Access-Control-Allow-Origin: *` permite llamadas desde cualquier origen y **CORS no es un control de acceso**.
- Un cliente puede enviar datos falsos o provocar consumo de memoria, ancho de banda, CPU y almacenamiento local. Los límites actuales por cola/globales no sustituyen cuotas ni rate limiting por IP o usuario. El descubrimiento y la difusión por polling producen tráfico creciente con el número de peers.
- El comprador puede marcar el trato como cerrado en su propia copia, pero el navegador del vendedor consulta `POST /api/bitcoin/verify` antes de aceptar por sincronización ese cierre Bitcoin. El endpoint stateless consulta mempool.space por HTTPS; no almacena tratos ni puede saber si los parámetros corresponden al trato. El vendedor usa la dirección, importe y hora de aceptación fijados localmente, y rechaza `txid` ya usados que consten en su copia; este control no se comparte entre dispositivos del vendedor. La verificación requiere una confirmación. La confirmación manual sigue siendo una declaración del vendedor para pagos por otros medios. El relay y mempool.space pueden ver la dirección y el `txid` consultados; la verificación depende de su disponibilidad. No uses el sistema como si ofreciera protección de una plataforma de confianza.
- La aplicación guarda datos en el navegador y no ofrece recuperación, borrado remoto ni controles de acceso por cuenta. Los datos compartidos pueden permanecer en otros navegadores incluso después de borrarlos localmente.

Antes de una salida real, como mínimo:

- Configura el endpoint con HTTPS y sirve también la web exclusivamente por HTTPS. El límite de memoria POSIX es de espacio de direcciones; en Linux de producción aplica también `MemoryMax=512M` con systemd/cgroup para limitar RSS y memoria del contenedor.
- Para varias instancias, añade un relay compartido con cuotas y rate limiting por IP/peer, límites de ancho de banda, validación estricta y métricas/alertas sin registrar mensajes privados. Mantén el catálogo en las réplicas de usuario.
- Define un modelo de identidad y autorización criptográficamente verificable; no confíes en el `peerId` anunciado por un cliente para decidir quién puede leer o modificar datos.
- Restringe CORS a los orígenes publicados cuando sea posible, añade cabeceras de seguridad y despliega detrás de infraestructura mantenida con TLS, firewall y protección contra abuso.
- Añade pruebas automatizadas de protocolo, validación de mensajes, sincronización/privacidad, retención de colas y regresión XSS; ejecuta análisis de dependencias y una auditoría independiente.
- Revisa privacidad, retención, moderación, protección al consumidor y obligaciones legales aplicables al mercado donde se publique.

## Límites del modelo

- Los datos permanentes se almacenan en los navegadores, no en una base de datos central. La disponibilidad depende de peers que tengan los datos y se conecten para compartirlos.
- Presencia y mensajes pendientes del relay solo viven en memoria y caducan tras 15 minutos; un reinicio los elimina. Los datos duraderos son las copias locales replicadas entre peers.
- Todo el tráfico de sincronización pasa por el relay; el coste de ancho de banda y memoria crece con el número de peers y el tamaño de los datos replicados.
- La aplicación no implementa cuentas o autenticación centralizadas. El identificador local distingue peers, pero no constituye por sí mismo una verificación de identidad.
