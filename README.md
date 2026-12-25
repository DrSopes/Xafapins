# Xafapins · App feta per Dr.Sopes

Visor orientativo de meteorología y setas para las 19 regiones de España. Interfaz en catalán, 24 especies y selector de mapa base (OpenStreetMap, IGN Topográfico con curvas de nivel, IGN PNOA Ortofoto y OpenTopoMap).

## Cambios de esta versión

- **Malla raster compacta (RLE) + renderizado en Canvas**: sustituye los GeoJSON de cientos de miles de polígonos por una rejilla regular comprimida (`grid.json.gz`, ~3–7 KB por comunidad autónoma a 500 m), con corrección exacta de proyección Web Mercator y consulta de celdas en O(1). El cambio de día y especie es instantáneo y el build nacional pasa de minutos a segundos.
- **Modelo meteorológico mejorado** (sigue siendo un índice orientativo 0–100 sin calibración de campo): incorpora lluvia antecedente ponderada por desfase biológico, balance hídrico (`pluja − ET₀`), penalización por viento seco y humedad baja de los últimos 3 días, severidad de heladas (incluyendo heladas fuertes) y transición suave en meses colindantes de temporada.
- **Superposición simultánea de capas y mejor UX**: ahora se pueden combinar condiciones meteorológicas con bosque (MITECO) o pH (SoilGrids) con opacidades independientes; incluye slider temporal con botones anterior/siguiente/reproducir, pin y popup al clicar un punto (con botón para consultar bosque y pH a la vez), filtro de especies en temporada, sugerencias para municipios homónimos y enlaces compartibles por URL (`#hash`).
- **Caché de teselas LRU + fallback offline (`stale-if-error`)**: el Service Worker cachea MITECO, SoilGrids e ICGC, conserva las teselas más usadas y sirve copia en caché si el servidor externo falla temporalmente.
- Retícula **visual de 250 m** al acercarse (zoom 12 o superior), generada solo para el área visible. El cálculo permanece a **500 m**; ni la retícula ni la interpolación añaden precisión a la meteorología original.
- **11 opciones de bosque** más oculto (MITECO) y **pH superficial 0–5 cm** (SoilGrids, resolución nominal de 250 m).
- **15 días anteriores + 7 días de previsión** y **24 fotos locales** con créditos y licencias en PHOTO_CREDITS.md.

## Rendimiento

Teselas ambientales de 512 px: cubren cuatro veces el área de pantalla de las anteriores, reduciendo el número de solicitudes a igual zoom. Se limita la cobertura a España y se conserva el detalle máximo anterior. Una caché local del navegador guarda hasta 128 imágenes válidas durante siete días; no almacena errores ni datos meteorológicos. Funciona en GitHub Pages (HTTPS) y localhost; si no hay almacenamiento disponible, se consulta directamente al proveedor. El primer acceso sigue dependiendo del servidor externo.

Las celdas de predicción pasan de 1 km a 500 m: aproximadamente cuatro veces más celdas, con más trabajo de generación y más datos regionales. Cada centro se interpola por separado; esto no mejora la resolución original de Open-Meteo.

Las capas se conservan al ocultarlas; mostrar de nuevo una misma capa no reinicia su fuente. Se limita el zoom de solicitud de teselas para no pedir detalle inútil al servidor. Solo se consulta el punto de la capa ambiental activa (una petición, sin los dos percentiles adicionales de pH). Los resultados válidos se reutilizan durante diez minutos, con un máximo de 200 puntos en memoria. Los fallos no se guardan. Seleccionar bosque o pH ya no descarga índices de especies innecesariamente.

Los datos regionales publicados se comprimen con gzip y el navegador los descomprime; solo se descarga la región activa y la especie seleccionada. Las fotos están incluidas en el sitio, sin consultas a Wikimedia durante el uso. La retícula se dibuja solo para la vista cercana actual.

La primera carga de MITECO/SoilGrids sigue dependiendo del proveedor y de la conexión. No se ha medido una mejora porcentual ni se garantiza un tiempo de respuesta. Un salto adicional requeriría un servicio propio de teselas precalculadas y caché, con infraestructura fuera del sitio estático.

## Meteorología e interpretación

Se descargan **43 días previos**: 28 para completar los antecedentes de la primera fecha histórica y 15 para mostrar. Cada fecha usa su ventana antecedente de lluvia (según especie, hasta 25 días), temperatura y heladas. La lluvia del propio día queda fuera de su acumulado antecedente; los días futuros incorporan previsiones anteriores de la misma serie. El índice meteorológico y estacional de 0–100 no es una probabilidad y no está calibrado con trabajo de campo. Bosque y pH se consultan independientemente y aún no ponderan ese índice.

Open-Meteo aporta meteorología modelizada, no medidas locales. El muestreo de descarga sigue siendo 0,16° y la interpolación usa cuatro vecinos; las celdas de 500 m no equivalen a observaciones de 500 m. Fechas en Europe/Madrid, incluidas Canarias. Los límites administrativos son generalizados (GISCO 1:1M). El pH estimado no es una medida local y las respuestas vacías se mantienen como desconocidas.

## Ejecutar y probar

Python 3.12+, las dependencias de requirements.txt y conexión para descargar meteorología y usar mapas. Node se usa para las pruebas.

```sh
pip install -r requirements.txt
python src/download_meteo.py --grid-step 0.16 --forecast-days 7
python src/predict_engine.py --cell-km 0.5 --all-spain
python src/validate_output.py --all-spain
python src/package_site.py
python -m http.server 8000 --bind 127.0.0.1 --directory dist
```

Usa un navegador moderno con DecompressionStream (Chrome, Edge, Firefox o Safari actualizados). Para desarrollo también se puede servir web con sus datos sin comprimir. No abrir index.html mediante file://.

```sh
python -m unittest discover -s tests -v
node --test tests/*.test.cjs
node --check web/app.js
node --check web/environment-layers.js
node --check web/visual-grid.js
```

## Subir a GitHub

Extrae el ZIP y reemplaza los archivos en la raíz de tu repositorio, incluyendo **.github** y **web/images**. No subas el ZIP como sustituto del código. GitHub Pages debe usar GitHub Actions. El workflow conserva el cálculo de 500 m, regenera los 22 días, valida y comprime antes de desplegar. No publiques web/data ni dist en el repositorio. Las actualizaciones fallidas no sustituyen la web publicada. Consulta GITHUB_SETUP.md.

## Fuentes

- [OpenStreetMap](https://www.openstreetmap.org/copyright), © colaboradores.
- [MITECO](https://www.miteco.gob.es/es/biodiversidad/temas/inventarios-nacionales/mapa-forestal-espana.html), Mapa Forestal de España.
- [ISRIC SoilGrids](https://soilgrids.org), CC BY 4.0.
- [Open-Meteo](https://open-meteo.com/en/docs), CC BY 4.0; el servicio público tiene condiciones y límites de uso.
- ICGC: capas opcionales de coberturas del suelo en Cataluña.
- Eurostat GISCO / © EuroGeographics: límites administrativos.
- Wikimedia Commons: fotografías y licencias individuales en PHOTO_CREDITS.md.
- [Canal Salut](https://canalsalut.gencat.cat/ca/salut-a-z/i/intoxicacio-bolets/): información de seguridad enlazada desde el aviso.
