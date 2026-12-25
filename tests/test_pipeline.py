import gzip
import json
import shutil
import sys
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
import numpy as np
from shapely.geometry import Point, box

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'src'))
from download_meteo import VARIABLES, atomic_json, validate_daily
from predict_engine import build, load_rules, rain_weights, score_weather
from validate_output import validate
from regions import region_geometry, regions, weather_points
import package_site


def fixture():
    start = date(2026, 10, 8)
    dates = [(start + timedelta(days=i)).isoformat() for i in range(35)]
    daily = {'time': dates}
    for key, value in zip(VARIABLES, [3, 8, 18, 80, 15, 2]):
        daily[key] = [value] * 35
    return {
        'schema_version': 2,
        'timestamp': datetime.now(timezone.utc).isoformat(),
        'forecast_dates': dates[28:],
        'sampling_step_degrees': 0.08,
        'data': [{'lon': 2, 'lat': 42, 'elevation': 900, 'daily': daily}],
    }


def decode_cell_centers(grid):
    west, _, _, north = grid['bounds']
    cols, dx, dy = grid['cols'], grid['dx'], grid['dy']
    centers = []
    runs = grid['runs']
    for i in range(0, len(runs), 2):
        start, length = runs[i], runs[i + 1]
        for idx in range(start, start + length):
            r, c = divmod(idx, cols)
            centers.append((west + (c + 0.5) * dx, north - (r + 0.5) * dy))
    return centers


class PipelineTests(unittest.TestCase):
    def test_half_km_cells_are_independently_built_and_validated(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            atomic_json(folder/'weather.json', fixture())
            with patch('predict_engine.boundary', return_value=box(1.95, 41.95, 2.05, 42.05)):
                build(step_km=1, weather_path=folder/'weather.json', output=folder/'coarse')
                build(weather_path=folder/'weather.json', output=folder/'fine')
            validate(folder/'fine')
            coarse = json.loads((folder/'coarse/manifest.json').read_text())
            fine = json.loads((folder/'fine/manifest.json').read_text())
            self.assertEqual(fine['cell_size_km'], 0.5)
            self.assertGreater(fine['cell_count'], coarse['cell_count'] * 3)

    def test_spain_has_19_regions_and_islands_and_cities(self):
        self.assertEqual(len(regions()), 19)
        for code, lon, lat in [('ES51', 2.17, 41.39), ('ES53', 2.65, 39.57), ('ES70', -16.25, 28.46), ('ES63', -5.32, 35.89), ('ES64', -2.95, 35.29)]:
            self.assertTrue(region_geometry(code).buffer(0.02).covers(Point(lon, lat)))

    def test_tiny_regions_keep_weather_samples(self):
        for code in ['ES63', 'ES64', 'ES53', 'ES70']:
            self.assertGreater(len(weather_points(.16, region_geometry(code))), 0)

    def test_weather_gap_refuses_distant_extrapolation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'weather.json'
            atomic_json(path, fixture())
            with patch('predict_engine.boundary', return_value=box(-16, 28, -15.99, 28.01)):
                with self.assertRaisesRegex(ValueError, '60 km'):
                    build(weather_path=path)

    def test_null_weather_is_rejected(self):
        item = fixture()['data'][0]
        item['daily']['precipitation_sum'][2] = None
        with self.assertRaises(ValueError):
            validate_daily(item)

    def test_misaligned_dates_rejected(self):
        with self.assertRaises(ValueError):
            validate_daily(fixture()['data'][0], ['2026-01-01'])

    def test_missing_calendar_day_rejected(self):
        item = fixture()['data'][0]
        item['daily']['time'][-1] = '2026-11-13'
        with self.assertRaises(ValueError):
            validate_daily(item)

    def test_atomic_write_keeps_previous_data_on_serialization_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'weather.json'
            atomic_json(path, {'valid': True})
            with self.assertRaises(ValueError):
                atomic_json(path, {'invalid': float('nan')})
            self.assertEqual(json.loads(path.read_text()), {'valid': True})

    def test_species_are_distinct_and_valid(self):
        rules = load_rules()
        self.assertEqual(len(rules), 24)
        self.assertNotEqual(rules['lactarius_deliciosus'], rules['lactarius_sanguifluus'])
        for rule in rules.values():
            self.assertTrue(all(1 <= m <= 12 for m in rule['months']))
            self.assertLessEqual(rule['meteo_triggers']['rain_window_days'], 28)
            self.assertLess(rule['altitude_min'], rule['altitude_max'])

    def test_drought_frost_season_and_altitude_reduce_score(self):
        rule = load_rules()['lactarius_deliciosus']

        def score(rain=75, temp=13, frost=0, z=800, month=10, wb=30, rh=80, wind=12, tmin=6):
            return score_weather(
                np.array([rain]), np.array([temp]), np.array([frost]), np.array([z]),
                rule, month, water_balance=np.array([wb]), humidity=np.array([rh]),
                wind=np.array([wind]), temp_min=np.array([tmin]),
            )[0]

        self.assertEqual(score(), 100)
        self.assertEqual(score(rain=0), 0)
        self.assertEqual(score(temp=40), 0)
        # Significant frost penalty (4 frost days on frost_penalty_days=4 drops score sharply)
        self.assertLess(score(frost=4), 40)
        self.assertLess(score(frost=5), score(frost=2))
        # Severe hard freeze reduces score further
        self.assertLess(score(frost=2, tmin=-8), score(frost=2, tmin=0))
        # Dry wind + negative water balance + low humidity reduce score
        self.assertLess(score(wb=-40, rh=35, wind=50), 60)
        # Shoulder month (August) sits between in-season (October) and off-season (March)
        self.assertGreater(score(month=8), score(month=3))
        self.assertLess(score(month=8), score(month=10))
        self.assertEqual(score(z=3000), 0)

    def test_rain_weights_preserve_scale_and_downweight_immediate_days(self):
        w = rain_weights(18)
        self.assertAlmostEqual(float(w.sum()), 18.0, places=6)
        self.assertLess(w[-1], w[0])

    def test_end_to_end_dates_clipping_and_antecedent_rain(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            weather = fixture()
            # A storm on the first forecast day must not enter that day's antecedent window.
            weather['data'][0]['daily']['precipitation_sum'][28] = 100
            atomic_json(folder/'weather.json', weather)
            region = box(1.99, 41.99, 2.02, 42.02)
            with patch('predict_engine.boundary', return_value=region):
                build(weather_path=folder/'weather.json', output=folder/'out')
            validate(folder/'out')
            grid = json.loads((folder/'out/grid.json').read_text())
            centers = decode_cell_centers(grid)
            self.assertEqual(len(centers), grid['cell_count'])
            self.assertTrue(all(region.covers(Point(lon, lat)) for lon, lat in centers))
            env = json.loads((folder/'out/environment.json').read_text())
            self.assertIn('elevation', env)
            self.assertNotIn('elevation', env['days'][0])
            self.assertEqual(env['days'][0]['rain_21d'][0], 63)
            self.assertEqual(env['days'][1]['rain_21d'][0], 160)
            self.assertEqual(env['days'][0]['rain_day'][0], 100)
            self.assertEqual(len(env['days']), 7)

    def test_empty_and_legacy_weather_fail_by_default(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'weather.json'
            for payload in [{'data': []}, {'data': [{'lat': 42, 'lon': 2}]}]:
                atomic_json(path, payload)
                with self.assertRaises(ValueError):
                    build(weather_path=path)

    def test_stale_weather_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'weather.json'
            weather = fixture()
            weather['timestamp'] = '2000-01-01T00:00:00+00:00'
            atomic_json(path, weather)
            with self.assertRaises(ValueError):
                build(weather_path=path)

    def test_15_historical_days_keep_full_antecedent_windows(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            weather = fixture()
            start = date(2026, 9, 23)
            dates = [(start + timedelta(days=i)).isoformat() for i in range(50)]
            weather['history_days'] = 43
            weather['forecast_dates'] = dates[43:]
            daily = weather['data'][0]['daily']
            daily['time'] = dates
            for key, value in zip(VARIABLES, [3, 8, 18, 80, 15, 2]):
                daily[key] = [value] * 50
            # The first displayed historical day must exclude its own rain.
            daily['precipitation_sum'][28] = 100
            atomic_json(folder/'weather.json', weather)
            with patch('predict_engine.boundary', return_value=box(1.99, 41.99, 2.01, 42.01)):
                build(weather_path=folder/'weather.json', output=folder/'out')
            validate(folder/'out')
            manifest = json.loads((folder/'out/manifest.json').read_text())
            env = json.loads((folder/'out/environment.json').read_text())
            self.assertEqual(manifest['historical_days'], 15)
            self.assertEqual(manifest['forecast_start'], dates[43])
            self.assertEqual(manifest['dates'], dates[28:])
            self.assertEqual(len(env['days']), 22)
            self.assertEqual(env['days'][0]['rain_21d'][0], 63)
            self.assertEqual(env['days'][1]['rain_21d'][0], 160)

    def test_packaged_data_is_compressed_and_photos_are_included(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            web = root/'web'
            web.mkdir()
            source = Path(__file__).resolve().parents[1]/'web'
            for name in package_site.WEB_ASSETS:
                if (source/name).exists():
                    shutil.copy2(source/name, web/name)
                else:
                    (web/name).write_text('// stub\n', encoding='utf-8')
            shutil.copytree(source/'images', web/'images')
            atomic_json(root/'weather.json', fixture())
            with patch('predict_engine.boundary', return_value=box(1.99, 41.99, 2.01, 42.01)):
                build(weather_path=root/'weather.json', output=web/'data/regions/ES51', region_id='ES51')
            atomic_json(web/'data/spain.json', {'regions': [{'id': 'ES51', 'path': 'data/regions/ES51'}]})
            atomic_json(web/'data/spain-regions.geojson', {'type': 'FeatureCollection', 'features': []})
            with patch.object(package_site, 'ROOT', root), patch.object(package_site, 'regions', return_value=[{'properties': {'id': 'ES51'}}]):
                package_site.package()
            packed = root/'dist/data/regions/ES51/environment.json.gz'
            packed_grid = root/'dist/data/regions/ES51/grid.json.gz'
            self.assertTrue(packed_grid.exists())
            with gzip.open(packed, 'rt', encoding='utf-8') as stream:
                env = json.load(stream)
            self.assertEqual(len(env['days']), 7)
            self.assertFalse((packed.parent/'environment.json').exists())
            first = packed.read_bytes()
            with patch.object(package_site, 'ROOT', root), patch.object(package_site, 'regions', return_value=[{'properties': {'id': 'ES51'}}]):
                package_site.package()
            self.assertEqual(first, packed.read_bytes())
            self.assertEqual(first[4:8], b'\x00' * 4)
            photos = json.loads((root/'dist/species-photos.json').read_text(encoding='utf-8'))
            self.assertEqual(len(photos), 24)
            self.assertTrue(all((root/'dist'/p['image']).exists() and p['author'] and p['license'] for p in photos.values()))


if __name__ == '__main__':
    unittest.main()
