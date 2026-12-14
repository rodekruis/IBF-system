# GeoServer compatibility smoke test

Run the same test against the old and proposed images before upgrading:

```sh
bash tests/geoserver/run.sh kartoza/geoserver:2.26.1
bash tests/geoserver/run.sh 'kartoza/geoserver:3.0.2--v2026.12.14@sha256:f9faa55dbc86639f8a7c3a1f001c8f6917bb74ef860ba75c78913bcca04f6722'
```

Requires Docker, Node.js 18 or newer, curl, GDAL (`gdal_translate` and
`gdalinfo`), internet access and several GB of free disk space. The test uses
Linux/amd64 images by default; Apple Silicon requires Docker's x86 emulation.
Set `GEOSERVER_PLATFORM=linux/arm64` to test the ARM GeoServer image instead.
The PostGIS fixture still uses linux/amd64.

The script copies the committed GeoServer workspace into a temporary directory,
extracts one Uganda flood raster from the documented raster archive, and starts
disposable GeoServer and PostGIS containers with synthetic vector fixtures.
It checks REST layer discovery and raster publication, both country-filtered PostGIS virtual layers,
and visible WMS output for the flood, buildings and roads layers. It removes its
containers, network and temporary files on exit, but leaves downloaded images.
It does not modify the application's `.env`, database or workspace.

This is a focused compatibility test, not a full dashboard or production-data
test. Verify the Java version and vulnerability status of an image separately.
