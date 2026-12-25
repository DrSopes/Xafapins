"""Validate deployable assets, including raster grid masks and date/array alignment."""
import argparse
import json
import math
from pathlib import Path
from download_meteo import ROOT


def validate_grid(grid, expected_count):
    assert grid.get('version') == 1
    cols, rows = grid['cols'], grid['rows']
    assert isinstance(cols, int) and cols > 0 and isinstance(rows, int) and rows > 0
    west, south, east, north = grid['bounds']
    assert west < east and south < north
    assert grid['dx'] > 0 and grid['dy'] > 0
    assert grid['cell_count'] == expected_count
    runs = grid['runs']
    assert len(runs) % 2 == 0
    total = 0
    cursor = -1
    limit = cols * rows
    for i in range(0, len(runs), 2):
        start, length = runs[i], runs[i + 1]
        assert isinstance(start, int) and isinstance(length, int)
        assert start >= 0 and length > 0 and start > cursor and start + length <= limit
        cursor = start + length - 1
        total += length
    assert total == expected_count


def validate(folder=ROOT/'web/data'):
    def read(name):
        return json.loads((Path(folder)/name).read_text(encoding='utf-8'))

    manifest, grid, env = read('manifest.json'), read('grid.json'), read('environment.json')
    count = manifest['cell_count']
    assert count > 0
    validate_grid(grid, count)
    assert env['dates'] == manifest['dates'] and len(env['days']) == len(env['dates'])
    if 'elevation' in env:
        elev = env['elevation']
        assert len(elev) == count and all(isinstance(v, (int, float)) and math.isfinite(v) for v in elev)
    for day in env['days']:
        for values in day.values():
            assert len(values) == count and all(isinstance(v, (int, float)) and math.isfinite(v) for v in values)
    for species in manifest['species']:
        data = read(species['id'] + '.json')
        assert data['dates'] == manifest['dates'] and len(data['scores']) == len(data['dates'])
        assert all(len(scores) == count and all(0 <= s <= 100 for s in scores) for scores in data['scores'])
    print(f'Validated {count} cells, {len(manifest["species"])} species and {len(manifest["dates"])} dates')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--all-spain', action='store_true')
    args = parser.parse_args()
    if args.all_spain:
        catalog = json.loads((ROOT/'web/data/spain.json').read_text(encoding='utf-8'))
        from regions import regions
        assert {r['id'] for r in catalog['regions']} == {f['properties']['id'] for f in regions()}
        dates = None
        for region in catalog['regions']:
            folder = ROOT/'web'/region['path']
            validate(folder)
            manifest = json.loads((folder/'manifest.json').read_text(encoding='utf-8'))
            assert manifest['region_id'] == region['id']
            assert manifest['cell_count'] == region['cell_count']
            assert dates is None or dates == manifest['dates']
            dates = manifest['dates']
            assert region['dates'] == dates
            assert set(region['overview']) == {s['id'] for s in manifest['species']}
            assert all(len(values) == len(dates) and all(0 <= v <= 100 for v in values) for values in region['overview'].values())
        print('Validated all 19 Spanish regions')
    else:
        validate()
