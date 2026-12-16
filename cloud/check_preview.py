"""Check the exact approved projection embedded in a self-contained review page."""
import hashlib
import json
from pathlib import Path
import sys


def verify(catalog, html):
    marker = '<script type="application/json" id="catalog-data">'
    if html.count(marker) != 1 or 'data-preview="private"' in html:
        raise ValueError("unexpected template")
    payload = json.loads(html.split(marker)[1].split('</script>', 1)[0])
    if not isinstance(payload, list) or payload != catalog:
        raise ValueError("catalog mismatch")
    fields = {'title','author','language','translator','isbn','publisher','year','edition','genre','topics','access'}
    for book in payload:
        if set(book) != fields or any(set(p) != {'city','states'} for p in book['access']):
            raise ValueError("unexpected public fields")
    if 'await fetch("./catalog.json"' in html or '__HAMKETAB_PUBLIC_JSON__' in html:
        raise ValueError("preview incomplete")
    return len(payload)


if __name__ == '__main__':
    try:
        catalog = json.loads(Path(sys.argv[1]).read_bytes())
        page = Path(sys.argv[2]).read_bytes()
        count = verify(catalog, page.decode('utf-8'))
    except Exception:
        sys.exit('Review page verification failed')
    print(f'Verified review page with {count} books / SHA-256 {hashlib.sha256(page).hexdigest()}')
