import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const baseUrl = process.env.GEOSERVER_URL;
const password = process.env.GEOSERVER_ADMIN_PASSWORD;
assert.ok(baseUrl && password, 'Set GEOSERVER_URL and GEOSERVER_ADMIN_PASSWORD');

async function request(path, params, headers = {}, options = {}) {
  const url = new URL(`${baseUrl}${path}`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  const { expectedStatus = 200, ...fetchOptions } = options;
  const response = await fetch(url, { ...fetchOptions, headers, signal: AbortSignal.timeout(60000) });
  assert.equal(response.status, expectedStatus, `${url}: ${response.status}`);
  return response;
}

test('authenticated REST API exposes the configured stores and layers', async () => {
  const headers = {
    Authorization: `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`,
  };
  const stores = await (await request('/rest/workspaces/ibf-system/coveragestores.json', {}, headers)).json();
  const layers = await (await request('/rest/workspaces/ibf-system/layers.json', {}, headers)).json();
  assert.ok(stores.coverageStores.coverageStore.some(({ name }) => name === 'flood_extent_3-day_UGA'));
  for (const name of ['flood_extent_3-day_UGA', 'buildings', 'roads']) {
    assert.ok(layers.layers.layer.some((layer) => layer.name === name), `Missing layer ${name}`);
  }
});

test('REST API can publish and style a raster layer', async () => {
  const headers = {
    Authorization: `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`,
    'Content-Type': 'application/json',
  };
  await request('/rest/workspaces/ibf-system/coveragestores', {}, headers, {
    method: 'POST', expectedStatus: 201,
    body: JSON.stringify({ coverageStore: {
      name: 'smoke_flood', workspace: 'ibf-system', enabled: true, type: 'GeoTIFF',
      url: 'file:workspaces/ibf-system/ibf-pipeline/output/flood_extents/smoke_flood.tif',
    } }),
  });
  await request('/rest/workspaces/ibf-system/coveragestores/smoke_flood/coverages', {}, headers, {
    method: 'POST', expectedStatus: 201,
    body: JSON.stringify({ coverage: { name: 'smoke_flood', title: 'smoke_flood', nativeName: 'smoke_flood' } }),
  });
  await request('/rest/layers/smoke_flood', {}, headers, {
    method: 'PUT',
    body: JSON.stringify({ layer: { defaultStyle: { name: 'ibf-system:flood_extent' } } }),
  });
  const layer = await (await request('/rest/layers/ibf-system:smoke_flood.json', {}, headers)).json();
  assert.equal(layer.layer.defaultStyle.name, 'ibf-system:flood_extent');
});

for (const layer of ['buildings', 'roads']) {
  test(`${layer} PostGIS virtual layer filters by country`, async () => {
    for (const [country, id] of [['MWI', 1], ['UGA', 2]]) {
      const response = await request('/ibf-system/wfs', {
        service: 'WFS', version: '1.0.0', request: 'GetFeature',
        typeName: `ibf-system:${layer}`, outputFormat: 'application/json',
        viewparams: `countryCodeISO3:${country}`,
      });
      assert.match(response.headers.get('content-type'), /json/);
      const data = await response.json();
      assert.equal(data.features.length, 1);
      assert.equal(data.features[0].properties.id, id);
      assert.equal(data.features[0].properties.countryCodeISO3, country);
    }
  });
}

for (const [layer, bbox, viewparams] of [
  ['flood_extent_3-day_UGA', '29.5725,-1.4808,35.0008,4.2308', 'countryCodeISO3:UGA'],
  ['buildings', '33.5,-13.5,34.5,-12.5', 'countryCodeISO3:MWI'],
  ['roads', '33.5,-13.5,34.5,-12.5', 'countryCodeISO3:MWI'],
]) {
  test(`${layer} WMS returns a nonblank PNG`, async () => {
    const response = await request('/ibf-system/wms', {
      service: 'WMS', version: '1.1.0', request: 'GetMap',
      layers: `ibf-system:${layer}`, styles: '', srs: 'EPSG:4326', bbox,
      width: '256', height: '256', format: 'image/png', transparent: 'true', viewparams,
    });
    assert.match(response.headers.get('content-type'), /^image\/png/);
    const dir = mkdtempSync(join(tmpdir(), 'ibf-geoserver-map-'));
    try {
      const png = join(dir, 'map.png');
      writeFileSync(png, Buffer.from(await response.arrayBuffer()));
      let info = JSON.parse(execFileSync('gdalinfo', ['-json', png], { encoding: 'utf8' }));
      if (info.bands[0].colorInterpretation === 'Palette') {
        const vrt = join(dir, 'rgba.vrt');
        execFileSync('gdal_translate', ['-q', '-of', 'VRT', '-expand', 'rgba', png, vrt]);
        info = JSON.parse(execFileSync('gdalinfo', ['-json', '-stats', vrt], { encoding: 'utf8' }));
      } else {
        info = JSON.parse(execFileSync('gdalinfo', ['-json', '-stats', png], { encoding: 'utf8' }));
      }
      const alpha = info.bands.find((band) => band.colorInterpretation === 'Alpha');
      assert.ok(alpha && alpha.maximum > 0, 'Map must contain visible pixels');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
