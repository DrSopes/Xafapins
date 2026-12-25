"""Build compact raster grid masks and dated species suitability arrays."""
import argparse
import json
import math
from datetime import datetime, timezone, date
from pathlib import Path
import numpy as np
import yaml
import shapely
from scipy.spatial import cKDTree
from download_meteo import ROOT, VARIABLES, atomic_json, boundary, validate_daily
from regions import regions


def load_rules():
    return yaml.safe_load((ROOT/'config/species_rules.yaml').read_text(encoding='utf-8'))


def rain_weights(window):
    """Weight antecedent rainfall: days 4..window full weight, days 1..3 reduced lag weight."""
    weights = np.ones(window, dtype=float)
    recent = min(3, window)
    weights[-recent:] = 0.5
    return weights * (window / weights.sum())


def encode_mask_runs(flat_mask):
    """Run-length encode a 1D boolean mask as [start0, len0, start1, len1, ...]."""
    padded = np.concatenate(([False], flat_mask, [False]))
    changes = np.flatnonzero(padded[1:] != padded[:-1])
    starts = changes[0::2]
    lengths = changes[1::2] - starts
    runs = np.empty(starts.size * 2, dtype=int)
    runs[0::2] = starts
    runs[1::2] = lengths
    return runs.tolist()


def build_grid(region, step_km):
    """Build a compact regular raster grid mask clipped to the region geometry."""
    shapely.prepare(region)
    west, south, east, north = region.bounds
    latitude = region.centroid.y
    dy = step_km / 111.32
    dx = step_km / (111.32 * math.cos(math.radians(latitude)))
    cols = max(1, math.ceil((east - west) / dx))
    rows = max(1, math.ceil((north - south) / dy))
    grid_east = west + cols * dx
    grid_north = south + rows * dy

    xs = west + (np.arange(cols) + 0.5) * dx
    ys = grid_north - (np.arange(rows) + 0.5) * dy
    grid_x, grid_y = np.meshgrid(xs, ys)
    mask = shapely.contains_xy(region, grid_x, grid_y)

    # Guarantee at least one active cell for every polygon component (e.g. small islands).
    parts = list(region.geoms) if region.geom_type == 'MultiPolygon' else [region]
    for part in parts:
        pw, ps, pe, pn = part.bounds
        c0 = max(0, int((pw - west) // dx))
        c1 = min(cols, int(math.ceil((pe - west) / dx)) + 1)
        r0 = max(0, int((grid_north - pn) // dy))
        r1 = min(rows, int(math.ceil((grid_north - ps) / dy)) + 1)
        if not np.any(mask[r0:r1, c0:c1]):
            pt = part.representative_point()
            c = min(cols - 1, max(0, int((pt.x - west) / dx)))
            r = min(rows - 1, max(0, int((grid_north - pt.y) / dy)))
            mask[r, c] = True

    active_r, active_c = np.nonzero(mask)
    centers = np.column_stack((xs[active_c], ys[active_r]))
    grid_meta = {
        'version': 1,
        'bounds': [round(west, 6), round(south, 6), round(grid_east, 6), round(grid_north, 6)],
        'cols': int(cols),
        'rows': int(rows),
        'dx': dx,
        'dy': dy,
        'cell_count': int(active_r.size),
        'runs': encode_mask_runs(mask.ravel()),
    }
    return grid_meta, centers


def score_weather(rain, temperature, frost, elevation, rule, month,
                  water_balance=None, humidity=None, wind=None, temp_min=None):
    """Uncalibrated weather/season suitability index (0-100). Habitat is not invented."""
    trigger = rule['meteo_triggers']
    wet = np.clip(rain / trigger['rain_optimal_mm'], 0, 1)

    low, optimum, high = (trigger[k] for k in
        ['temp_min_celsius', 'temp_optimal_celsius', 'temp_max_celsius'])
    thermal = np.clip(np.minimum((temperature - low) / (optimum - low),
                                 (high - temperature) / (high - optimum)), 0, 1)

    # Reaching frost_penalty_days imposes a 65% penalty; sustained freezes drop to 0.
    frost_ratio = frost / max(trigger['frost_penalty_days'], 1)
    freeze = np.clip(1 - 0.65 * frost_ratio, 0, 1)
    if temp_min is not None:
        hard_freeze = np.clip(1 - np.maximum(0, (low - 4) - temp_min) / 6, 0.1, 1)
        freeze = freeze * hard_freeze

    # Combine water balance (rain - ET0), recent relative humidity, and desiccating wind.
    if water_balance is not None and humidity is not None and wind is not None:
        wb_factor = np.clip((water_balance + 45) / 55, 0.45, 1.0)
        rh_factor = np.clip((humidity - 30) / 40, 0.40, 1.0)
        wind_factor = np.clip(1 - np.maximum(0, wind - 22) / 50, 0.45, 1.0)
        moisture = 0.45 * wb_factor + 0.30 * rh_factor + 0.25 * wind_factor
    else:
        moisture = 1.0

    altitude = np.clip(np.minimum((elevation - rule['altitude_min'] + 300) / 300,
                                  (rule['altitude_max'] + 300 - elevation) / 300), 0, 1)

    months = rule['months']
    prev_month = 12 if month == 1 else month - 1
    next_month = 1 if month == 12 else month + 1
    if month in months:
        season = 1.0
    elif prev_month in months or next_month in months:
        season = 0.5
    else:
        season = 0.15

    return np.rint(100 * wet * moisture * thermal * freeze * altitude * season).astype(int)


def build(step_km=0.5, weather_path=None, output=None, allow_legacy=False, region_id=None):
    if not 0.5 <= step_km <= 5:
        raise ValueError('Cell size must be between 0.5 and 5 km')
    output = Path(output or ROOT/'web/data')
    weather = json.loads(Path(weather_path or ROOT/'data/meteo_spain_latest.json').read_text(encoding='utf-8'))
    rows = weather['data']
    if not rows:
        raise ValueError('No weather locations; refusing to publish')
    legacy = weather.get('schema_version') != 2
    if legacy and not allow_legacy:
        raise ValueError('Legacy snapshot: refresh weather or explicitly use --allow-legacy for a historical preview')
    if not legacy:
        dates = validate_daily(rows[0])
        for row in rows[1:]:
            validate_daily(row, dates)
        history_days = weather.get('history_days', 28)
        forecast_dates = weather['forecast_dates']
        if history_days < 28 or not forecast_dates or forecast_dates != dates[history_days:]:
            raise ValueError('Forecast dates must follow the complete antecedent history')
        historical_days = min(15, history_days - 28)
        forecast_start = forecast_dates[0]
        forecast_dates = dates[history_days - historical_days:]
        stamp = datetime.fromisoformat(weather['timestamp'])
        if (datetime.now(timezone.utc) - stamp).total_seconds() > 48 * 3600:
            raise ValueError('Weather is older than 48 hours; refresh before publishing')
    else:
        forecast_dates = [weather['timestamp'][:10]]
        forecast_start = forecast_dates[0]
        historical_days = 0
    if region_id and weather.get('region_id', 'ES') not in ['ES', region_id]:
        raise ValueError('Weather coverage does not match the requested region')

    region = boundary(region_id) if region_id else boundary()
    grid_meta, centers = build_grid(region, step_km)
    cell_count = grid_meta['cell_count']
    latitude = region.centroid.y

    xy = np.array([[r['lon'], r['lat']] for r in rows], dtype=float)
    scale = np.array([math.cos(math.radians(latitude)), 1.0])
    distances, indices = cKDTree(xy * scale).query(centers * scale, k=min(4, len(rows)))
    if len(rows) == 1:
        distances, indices = distances[:, None], indices[:, None]
    if np.max(distances[:, 0]) * 111.32 > 60:
        raise ValueError('Weather coverage has a gap exceeding 60 km; refusing extrapolation')
    weights = 1.0 / np.maximum(distances, 1e-9) ** 2
    weights /= weights.sum(axis=1)[:, None]

    def interpolate(station_values):
        return np.sum(np.asarray(station_values, dtype=float)[indices] * weights, axis=1)

    rules = load_rules()
    products = {key: [] for key in rules}
    environment_days = []
    elevation = interpolate([r.get('elevation', 0) for r in rows])

    if not legacy:
        daily_matrix = {
            var: np.array([r['daily'][var] for r in rows], dtype=float)
            for var in VARIABLES
        }
        species_windows = sorted({rule['meteo_triggers']['rain_window_days'] for rule in rules.values()})
        window_weights = {w: rain_weights(w) for w in species_windows}

    for target in forecast_dates:
        if legacy:
            rain = interpolate([r['rain_past_21d'] for r in rows])
            temp = interpolate([(r['t_min_avg'] + r['t_max_avg']) / 2 for r in rows])
            frost = interpolate([r['frost_days'] for r in rows])
            env = {'rain_21d': rain.round(1).tolist(), 'temperature': temp.round(1).tolist()}
            environment_days.append(env)
            month = date.fromisoformat(target).month
            for key, rule in rules.items():
                z = np.full(cell_count, (rule['altitude_min'] + rule['altitude_max']) / 2)
                products[key].append(score_weather(rain, temp, frost, z, rule, month).tolist())
        else:
            index = dates.index(target)
            if index < 28:
                raise ValueError('28 days of antecedent weather are required')

            def aggregate(key, window, mode='mean', include_today=False):
                end = index + 1 if include_today else index
                chunk = daily_matrix[key][:, end - window:end]
                if mode == 'sum':
                    station_agg = chunk.sum(axis=1)
                elif mode == 'frost':
                    station_agg = (chunk <= 0).sum(axis=1)
                elif mode == 'min':
                    station_agg = chunk.min(axis=1)
                else:
                    station_agg = chunk.mean(axis=1)
                return interpolate(station_agg)

            rain = aggregate('precipitation_sum', 21, 'sum')
            et0_21 = aggregate('et0_fao_evapotranspiration', 21, 'sum')
            temp = (aggregate('temperature_2m_min', 7) + aggregate('temperature_2m_max', 7)) / 2
            temp_min_7d = aggregate('temperature_2m_min', 7, 'min')
            frost = aggregate('temperature_2m_min', 7, 'frost')
            humidity_day = aggregate('relative_humidity_2m_mean', 1, include_today=True)
            wind_day = aggregate('wind_speed_10m_max', 1, include_today=True)
            humidity_3d = aggregate('relative_humidity_2m_mean', 3, include_today=True)
            wind_3d = aggregate('wind_speed_10m_max', 3, include_today=True)

            env = {
                'rain_21d': rain.round(1).tolist(),
                'rain_day': aggregate('precipitation_sum', 1, 'sum', True).round(1).tolist(),
                'temperature': temp.round(1).tolist(),
                'humidity': humidity_day.round(1).tolist(),
                'wind': wind_day.round(1).tolist(),
                'water_balance': (rain - et0_21).round(1).tolist(),
                'frost': frost.round(1).tolist(),
            }
            environment_days.append(env)

            # Precompute weighted rainfall and water balance per distinct rain window.
            weighted_rain_by_window = {}
            wb_by_window = {}
            for w in species_windows:
                rain_chunk = daily_matrix['precipitation_sum'][:, index - w:index]
                et0_chunk = daily_matrix['et0_fao_evapotranspiration'][:, index - w:index]
                weighted_rain_by_window[w] = interpolate(rain_chunk @ window_weights[w])
                wb_by_window[w] = interpolate(rain_chunk.sum(axis=1) - et0_chunk.sum(axis=1))

            month = date.fromisoformat(target).month
            for key, rule in rules.items():
                w = rule['meteo_triggers']['rain_window_days']
                scores = score_weather(
                    weighted_rain_by_window[w], temp, frost, elevation, rule, month,
                    water_balance=wb_by_window[w], humidity=humidity_3d, wind=wind_3d,
                    temp_min=temp_min_7d,
                )
                products[key].append(scores.tolist())

    env_payload = {'dates': forecast_dates, 'days': environment_days}
    layers = list(environment_days[0])
    if not legacy:
        env_payload['elevation'] = np.rint(elevation).astype(int).tolist()
        layers.append('elevation')

    atomic_json(output/'grid.json', grid_meta)
    atomic_json(output/'environment.json', env_payload)
    for key, scores in products.items():
        atomic_json(output/f'{key}.json', {'dates': forecast_dates, 'scores': scores})

    manifest = {
        'schema_version': 3,
        'generated_at': datetime.now(timezone.utc).isoformat(),
        'region_id': region_id,
        'bounds': list(region.bounds),
        'weather_timestamp': weather['timestamp'],
        'legacy_snapshot': legacy,
        'dates': forecast_dates,
        'cell_count': cell_count,
        'cell_size_km': step_km,
        'forecast_start': forecast_start,
        'historical_days': historical_days,
        'visual_grid_m': 250,
        'weather_sampling_degrees': weather.get('sampling_step_degrees', 0.08),
        'weather_source': weather.get('source', 'Original snapshot; daily series unavailable'),
        'model': 'Uncalibrated weather/season index (lagged rain, rain-ET0 water balance, humidity/wind desiccation, temperature, frost severity, altitude); not probability of occurrence',
        'missing_predictors': ['measured soil pH', 'host-tree species', 'local terrain DEM'],
        'species': [{'id': key, **rule} for key, rule in rules.items()],
        'layers': layers,
    }
    atomic_json(output/'manifest.json', manifest)
    print(f'Built {region_id or "test"}: {cell_count} cells, {len(rules)} species, {len(forecast_dates)} dates', flush=True)
    overview = {
        key: [round(sum(day) / len(day), 1) for day in scores]
        for key, scores in products.items()
    }
    return manifest, overview


def build_spain(step_km=0.5):
    catalog = []
    region_features = regions()
    for feature in region_features:
        region_id = feature['properties']['id']
        output = ROOT/'web/data/regions'/region_id
        manifest, overview = build(step_km=step_km, output=output, region_id=region_id)
        catalog.append({
            **feature['properties'],
            'bounds': manifest['bounds'],
            'cell_count': manifest['cell_count'],
            'path': f'data/regions/{region_id}',
            'overview': overview,
            'dates': manifest['dates'],
        })
    atomic_json(ROOT/'web/data/spain.json', {
        'regions': catalog,
        'boundary_source': 'Eurostat GISCO NUTS 2024 1:1M',
        'timezone': 'Europe/Madrid',
    })
    atomic_json(ROOT/'web/data/spain-regions.geojson', {
        'type': 'FeatureCollection',
        'features': region_features,
    })


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cell-km', type=float, default=0.5)
    parser.add_argument('--allow-legacy', action='store_true')
    parser.add_argument('--all-spain', action='store_true')
    parser.add_argument('--region')
    args = parser.parse_args()
    if args.all_spain:
        build_spain(args.cell_km)
    else:
        build(step_km=args.cell_km, allow_legacy=args.allow_legacy, region_id=args.region)
