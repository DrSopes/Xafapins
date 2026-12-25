"""Stage only the current application and validated Spain data for GitHub Pages."""
import gzip
import json
import os
import shutil
from pathlib import Path
from download_meteo import ROOT
from regions import regions

WEB_ASSETS = [
    'index.html',
    'app.js',
    'app.css',
    'environment-layers.js',
    'grid-renderer.js',
    'visual-grid.js',
    'tile-cache-sw.js',
    'species-photos.json',
]


def package():
    web = ROOT/'web'
    catalog = json.loads((web/'data/spain.json').read_text(encoding='utf-8'))
    expected = {f['properties']['id'] for f in regions()}
    if {r['id'] for r in catalog['regions']} != expected:
        raise ValueError('Incomplete Spain catalogue')
    output = ROOT/'dist'
    if output.is_symlink() or output.resolve().parent != ROOT.resolve():
        raise ValueError('Build directory must be the real project-local dist folder')
    if output.exists():
        shutil.rmtree(output)
    output.mkdir()
    for name in WEB_ASSETS:
        shutil.copy2(web/name, output/name)
    shutil.copytree(web/'images', output/'images')
    (output/'data/regions').mkdir(parents=True)
    for name in ['spain.json', 'spain-regions.geojson']:
        shutil.copy2(web/'data'/name, output/'data'/name)
    for region in catalog['regions']:
        region_id = region['id']
        if region_id not in expected or region['path'] != f'data/regions/{region_id}':
            raise ValueError('Invalid region output path')
        source = web/'data/regions'/region_id
        manifest = json.loads((source/'manifest.json').read_text(encoding='utf-8'))
        destination = output/'data/regions'/region_id
        destination.mkdir()
        names = ['manifest.json', 'environment.json', 'grid.json'] + [s['id'] + '.json' for s in manifest['species']]
        for name in names:
            if Path(name).name != name:
                raise ValueError('Invalid species filename')
            # Explicit gzip files keep the 22-day national artifact small on Pages.
            # The browser decompresses these; no custom HTTP headers are needed.
            if name == 'manifest.json':
                shutil.copy2(source/name, destination/name)
            else:
                # Stable gzip headers keep unchanged assets byte-identical across builds.
                with open(source/name, 'rb') as original, open(destination/(name + '.gz'), 'wb') as target:
                    with gzip.GzipFile(filename='', mode='wb', fileobj=target, compresslevel=9, mtime=0) as compressed:
                        shutil.copyfileobj(original, compressed)
    (output/'.nojekyll').touch()
    files = sorted((p for p in output.rglob('*') if p.is_file()), key=lambda p: p.stat().st_size, reverse=True)
    total = sum(p.stat().st_size for p in files)
    report = [f'Pages artifact ready: {len(expected)} regions, {total/1e6:.1f} MB, {len(files)} files',
              '', 'Largest published files:']
    report.extend(f'- {p.relative_to(output).as_posix()}: {p.stat().st_size/1e6:.2f} MB' for p in files[:10])
    print('\n'.join(report), flush=True)
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as summary:
            summary.write('## Pages artifact\n\n' + '\n'.join(report) + '\n')
    if total >= 1_000_000_000:
        raise ValueError('Pages output exceeds 1 GB; reduce grid density')


if __name__ == '__main__':
    package()
