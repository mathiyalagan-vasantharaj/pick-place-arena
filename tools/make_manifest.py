"""List every model file the browser must load into models/manifest.json.

Run it again whenever you add or remove files under models/:
    python tools/make_manifest.py
"""
import json
from pathlib import Path

models = Path(__file__).resolve().parents[1] / "models"
files = sorted(str(p.relative_to(models)) for p in models.rglob("*") if p.suffix in {".xml", ".obj", ".stl"})
(models / "manifest.json").write_text(json.dumps(files, indent=0) + "\n")
print(f"{len(files)} files listed in {models / 'manifest.json'}")
