#!/usr/bin/env python3
"""
Builds GoneTube release artifacts from gonetube/manifest.json:
  - docs/gonetube-v<version>.zip
  - docs/gonetube.zip (latest alias)
  - docs/version.json (read automatically by docs/index.html)
  - docs/Code.gs
"""
import json
import os
import shutil
import zipfile

ROOT = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(ROOT, 'gonetube')
DOCS = os.path.join(ROOT, 'docs')

with open(os.path.join(SRC, 'manifest.json'), 'r', encoding='utf-8') as f:
    version = json.load(f)['version']

zip_name = f'gonetube-v{version}.zip'
zip_path = os.path.join(DOCS, zip_name)
latest_path = os.path.join(DOCS, 'gonetube.zip')

# Remove older versioned zips in docs/ so only the current release zip stays
for fn in os.listdir(DOCS):
    if fn.startswith('gonetube-v') and fn.endswith('.zip') and fn != zip_name:
        os.remove(os.path.join(DOCS, fn))

with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk(SRC):
        dirs[:] = [d for d in dirs if d != 'tests']
        for fn in sorted(files):
            if fn == 'AGENTS.md':
                continue
            full = os.path.join(root, fn)
            zf.write(full, os.path.relpath(full, ROOT))

shutil.copy2(zip_path, latest_path)
shutil.copy2(os.path.join(SRC, 'google-sheets', 'Code.gs'), os.path.join(DOCS, 'Code.gs'))

with open(os.path.join(DOCS, 'version.json'), 'w', encoding='utf-8') as f:
    json.dump({'version': version, 'zipFile': zip_name}, f, indent=2)
    f.write('\n')

print(f'Built GoneTube v{version}: docs/{zip_name}, docs/gonetube.zip, docs/version.json')
