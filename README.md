# Waymark

Civic road-routing and incident-reporting web application built with HTML, CSS, JavaScript, Leaflet, OpenStreetMap, Nominatim, and OSRM.

See [GUIDE.md](GUIDE.md) for a simple walkthrough of how the website works and a step-by-step explanation of Dijkstra's algorithm in the Graph Lab.

## Quick Start (Local Python Server — Zero Dependencies)

Requires Python 3.10+ (uses built-in `http.server` and `sqlite3`):

```bash
python server.py
```

Then open http://127.0.0.1:8000 in your browser. Road incident reports and uploaded photos are stored in `routewise.db` and `uploads/`.

## PHP + MySQL Setup (Optional)

1. Import `schema.sql` into MySQL/MariaDB to create the `routewise` database and `reports` table.
2. Configure `DB_HOST`, `DB_USER`, `DB_PASS`, and `DB_NAME` environment variables (defaults: `localhost`, `root`, empty password, `routewise`).
3. Serve the project root with PHP/Apache/Nginx (for example `php -S 127.0.0.1:8000`).

## Static Hosting (GitHub Pages)

When served statically without PHP or `server.py`, Waymark automatically falls back to saving road reports in browser `localStorage`.
