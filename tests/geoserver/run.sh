#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "Usage: bash tests/geoserver/run.sh kartoza/geoserver:TAG" >&2
  exit 2
fi

root="$(cd "$(dirname "$0")/../.." && pwd)"
test_dir="$(mktemp -d "${TMPDIR:-/tmp}/ibf-geoserver-test.XXXXXX")"
suffix="$(basename "$test_dir")"
network="$suffix"
db="$suffix-db"
server="$suffix-server"
network_created=false
db_created=false
server_created=false
cleanup() {
  if $server_created; then docker rm -f "$server" >/dev/null || echo "Could not remove $server" >&2; fi
  if $db_created; then docker rm -fv "$db" >/dev/null || echo "Could not remove $db" >&2; fi
  if $network_created; then docker network rm "$network" >/dev/null || echo "Could not remove $network" >&2; fi
  rm -rf "$test_dir"
}
trap cleanup EXIT

mkdir -p "$test_dir/raster-files/output/flood_extents"
cp -R "$root/services/API-service/geoserver-volume/geoserver-layers" "$test_dir/layers"
sed \
  -e 's|<entry key="database">[^<]*</entry>|<entry key="database">${DB_DATABASE}</entry>|g' \
  -e 's|<entry key="host">[^<]*</entry>|<entry key="host">${DB_HOST}</entry>|g' \
  -e 's|<entry key="port">[^<]*</entry>|<entry key="port">${DB_PORT}</entry>|g' \
  -e 's|<entry key="user">[^<]*</entry>|<entry key="user">${DB_USERNAME}</entry>|g' \
  -e 's|<entry key="passwd">[^<]*</entry>|<entry key="passwd">${DB_PASSWORD}</entry>|g' \
  "$root/services/API-service/geoserver-volume/geoserver-layers/postgis_db/datastore.xml" \
  > "$test_dir/layers/postgis_db/datastore.xml"
cat > "$test_dir/geoserver-environment.properties" <<'EOF'
DB_HOST=ibf-baseline-db
DB_PORT=5432
DB_DATABASE=ibf
DB_USERNAME=ibf
DB_PASSWORD=ibf-test-only
EOF
gdal_translate -q \
  '/vsizip//vsicurl/https://510ibfsystem.blob.core.windows.net/rasters/raster-files.zip/raster-files/output/flood_extents/flood_extent_3-day_UGA.tif' \
  "$test_dir/raster-files/output/flood_extents/flood_extent_3-day_UGA.tif"
ln "$test_dir/raster-files/output/flood_extents/flood_extent_3-day_UGA.tif" \
  "$test_dir/raster-files/output/flood_extents/smoke_flood.tif"

docker network create "$network" >/dev/null
network_created=true
docker run -d --name "$db" --platform linux/amd64 --network "$network" \
  --network-alias ibf-baseline-db -e POSTGRES_USER=ibf \
  -e POSTGRES_PASSWORD=ibf-test-only -e POSTGRES_DB=ibf \
  postgis/postgis:16-3.4 >/dev/null
db_created=true
for i in $(seq 1 60); do
  if docker exec -e PGPASSWORD=ibf-test-only "$db" psql -h 127.0.0.1 -U ibf -d ibf -tAc \
    "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'postgis')" 2>/dev/null | grep -qx t; then break; fi
  if [ "$i" -eq 60 ]; then docker logs "$db"; exit 1; fi
  sleep 2
done
docker exec -i "$db" psql -U ibf -d ibf -v ON_ERROR_STOP=1 <<'EOF'
CREATE SCHEMA "IBF-app";
CREATE TABLE "IBF-app".buildings_exposure_per_lead_time (id integer, "countryCodeISO3" text, geom geometry(Geometry,4326), exposed boolean);
CREATE TABLE "IBF-app".roads_exposure_per_lead_time (id integer, "countryCodeISO3" text, geom geometry(Geometry,4326), exposed boolean, highway text);
INSERT INTO "IBF-app".buildings_exposure_per_lead_time VALUES
  (1, 'MWI', ST_GeomFromText('POLYGON((33.9 -13.1,34.1 -13.1,34.1 -12.9,33.9 -12.9,33.9 -13.1))',4326), true),
  (2, 'UGA', ST_GeomFromText('POLYGON((33.9 -13.1,34.1 -13.1,34.1 -12.9,33.9 -12.9,33.9 -13.1))',4326), true);
INSERT INTO "IBF-app".roads_exposure_per_lead_time VALUES
  (1, 'MWI', ST_GeomFromText('LINESTRING(33.9 -13,34.1 -13)',4326), true, 'primary'),
  (2, 'UGA', ST_GeomFromText('LINESTRING(33.9 -13,34.1 -13)',4326), true, 'primary');
EOF

docker run -d --name "$server" --platform "${GEOSERVER_PLATFORM:-linux/amd64}" --network "$network" \
  -p 127.0.0.1::8080 -e GEOSERVER_ADMIN_PASSWORD=ibf-test-only \
  -e 'CATALINA_OPTS="-DALLOW_ENV_PARAMETRIZATION=true"' \
  -e PROXY_BASE_URL=http://localhost/geoserver -e GEOSERVER_CSRF_DISABLED=true \
  --mount "type=bind,src=$test_dir/layers,dst=/opt/geoserver/data_dir/workspaces/ibf-system" \
  --mount "type=bind,src=$test_dir/raster-files,dst=/opt/geoserver/data_dir/workspaces/ibf-system/ibf-pipeline" \
  --mount "type=bind,src=$test_dir/geoserver-environment.properties,dst=/opt/geoserver/data_dir/geoserver-environment.properties" \
  "$1" >/dev/null
server_created=true
port="$(docker port "$server" 8080 | sed -n 's/^127\.0\.0\.1://p')"
if [ -z "$port" ]; then echo "Could not determine GeoServer port" >&2; exit 1; fi
for i in $(seq 1 90); do
  if curl -fsS --max-time 3 "http://127.0.0.1:$port/geoserver/web/" -o /dev/null 2>/dev/null; then break; fi
  if [ "$i" -eq 90 ]; then docker logs "$server"; exit 1; fi
  sleep 3
done
GEOSERVER_URL="http://127.0.0.1:$port/geoserver" \
  GEOSERVER_ADMIN_PASSWORD=ibf-test-only node --test "$root/tests/geoserver/smoke.test.mjs"
