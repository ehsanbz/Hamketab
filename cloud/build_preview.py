"""Build an inventory-free preview template for the private cloud project."""
import argparse
import re
import subprocess
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("destination", type=Path)
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
with NamedTemporaryFile(dir=args.destination.parent, suffix=".json", delete_on_close=False) as file:
    empty = Path(file.name)
    file.write(b'[]')
    file.close()
    subprocess.run([sys.executable, "-B", str(root / "preview.py"), str(empty),
                    str(args.destination)], check=True)
html = args.destination.read_text(encoding="utf-8")
html, count = re.subn(r'(<script type="application/json" id="catalog-data">)\[\s*\](</script>)',
                      r'\1__HAMKETAB_PUBLIC_JSON__\2', html)
if count != 1:
    raise ValueError("Cloud preview template requires an empty catalog")
args.destination.write_text(html, encoding="utf-8")
