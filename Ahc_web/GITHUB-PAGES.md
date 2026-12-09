# Publicar en GitHub Pages

El workflow de GitHub Pages está en la raíz del repositorio (`.github/workflows/deploy-pages.yml`), fuera de `Ahc_web`, porque GitHub solo detecta workflows en esa ubicación. Publica la web al actualizar `main` y programa la actualización de calendarios y PDF cada 15 minutos (GitHub puede retrasar las ejecuciones programadas).

GitHub Pages sirve archivos estáticos. La publicación toma el calendario oficial sincronizado y genera un PDF en catalán y castellano para cada jornada y liga. Los PDF incluyen todos los clubes del grupo, marcadores, descansos, partidos pendientes y los horarios y pistas publicados. Los enlaces mantienen su ruta y se renuevan en cada publicación.

Al consultar un equipo, el navegador también comprueba sus resultados en el PDF oficial de iSquad si han pasado al menos cinco minutos desde la última consulta de ese equipo. Mientras la página está visible, repite la comprobación cada cinco minutos. La web puede mostrar marcadores nuevos antes de que GitHub Pages vuelva a generar sus PDF descargables.

## Sincronización desde Windows

La tarea `Amics Handbol - Sincronizar iSquad` lee el portal público de iSquad con Edge minimizado al iniciar sesión y cada 15 minutos. Actualiza el calendario, los marcadores, los horarios, las pistas, las actas de partidos finalizados, las clasificaciones, las plantillas y las estadísticas que muestra la web. El equipo debe estar encendido, conectado y con la sesión de Windows iniciada. El sincronizador sube la copia a `isquad-data` cuando detecta cambios y renueva las fechas de verificación al cabo de 30 minutos. GitHub Actions publica esas revisiones automáticamente.

La tarea utiliza la cuenta de GitHub que ya tiene configurada Git Credential Manager. Puede ejecutarse a mano con `npm run sync:isquad` desde `amics-handbol-la-canonja`. El Programador de tareas de Windows muestra la última y la próxima ejecución. El registro queda en `tmp/isquad-windows/run.log`.

Para generar el sitio localmente, ejecuta `npm ci` y `npm run build:pages` con Node.js 22.13 o superior desde `Ahc_web/amics-handbol-la-canonja`. El resultado incluye los archivos `dist/pdfs/` y sus enlaces en `dist/api/data.json`. La publicación de Cloudflare Worker sigue disponible con `npm run deploy` y consulta los datos en directo; la vía alternativa de exportaciones y los PDF se procesan en la compilación de Pages.

La consulta al portal HTML público de iSquad se identifica con el nombre y la URL de la web del club. Consulta primero el grupo conocido de cada equipo y espacia las peticiones. Si iSquad devuelve un 429, espera según su indicación y detiene la consulta HTML si vuelve a rechazarla. De ahí se obtienen los resultados, las actas que iSquad enlaza públicamente, los horarios, las pistas y la clasificación.

Si el portal HTML de iSquad no está disponible, Pages lee los PDF oficiales de cada grupo y actualiza los marcadores de todos los partidos. Usa el torneo de la última copia válida de cada equipo y valida que coincidan las jornadas, el recuento de partidos y los cruces del club. Los PDF oficiales no incluyen actas, horas, pistas, plantillas ni clasificación: se mantienen los últimos datos conocidos, con una fecha separada para los horarios, pistas y clasificación. `dist/api/league-details.json` guarda los detalles públicos de los partidos para futuras actualizaciones.

Cada publicación combina la rama `isquad-data` con la copia pública y conserva las fechas verificadas por equipo, aun cuando los resultados y los detalles lleguen en momentos distintos. Cuando un grupo lleva más de 15 minutos sin verificar, GitHub Actions consulta iSquad y recurre a los PDF oficiales para los marcadores pendientes de comprobación. Si las fuentes están inaccesibles, la web conserva la última copia válida y reintenta en la siguiente ejecución. La web actualiza automáticamente la galería de Instagram y conserva la última versión disponible ante un fallo.

El resumen de cada ejecución de GitHub Actions indica cuántos equipos se consultaron y cuándo se verificó la copia que se publica. Cuando las tres primeras consultas de PDF fallan al resolver el host o establecer la conexión, la compilación conserva la copia verificada y vuelve a intentar la sincronización en la siguiente ejecución.

Para permitir esa alternativa en una compilación local de PowerShell: `$env:AHC_USE_PUBLISHED_SNAPSHOT = '1'; npm run build:pages`.
