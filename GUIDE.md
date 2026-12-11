# Waymark — Simple Project & Algorithm Guide

## 1. How the Website Works (Big Picture)

Waymark is a **smart navigation & community road-reporting web app** built with a simple, fast stack:
- **Frontend**: `index.html`, `index.css`, and `index.js` running **Leaflet** (the interactive map).
- **External Map APIs**:
  - **OpenStreetMap** provides the street map tiles.
  - **Nominatim** converts place names you type into `(latitude, longitude)` coordinates (and converts map clicks back into street names).
  - **OSRM** calculates real-world driving routes and turn-by-turn directions between your origin and destination.
- **Backend & Real-Time Sync**:
  - `server.py` (Python + SQLite `routewise.db`) serves the website, stores road reports & uploaded photos (`uploads/`), verifies admin logins, and pushes live updates to all open browser tabs using **Server-Sent Events** (`GET /api/events.php`).
  - Equivalent PHP + MySQL endpoints live in `api/` + `schema.sql` if you deploy to Apache/XAMPP.

### Core User Flows
1. **Directions & Trips**: Pick an origin (`A`) and destination (`B`) → click **Calculate route** → OSRM draws the blue driving path and warns you if any active road report is within `300 m`. Click **Start trip** for a live timer, then **End & save** to store the trip in **Trips** (`localStorage`).
2. **Reporting an Incident**: Open the **Report** tab → pick a category (e.g., *Accident*, *Flooding*) → write a short description → click **Pick on map** (or **Use current GPS**) → optionally attach a photo → click **Publish road report**.
3. **Authenticity & Admin Moderation**:
   - Regular visitors in the **Incidents** tab can vote **Confirm active** or **Vote cleared** (one vote per browser per report) and delete only their own reports.
   - Only an authorized moderator signed into the **Admin Console** (`BIN@ADMN_123`) can officially mark reports **Verified**, **Pending verification**, or **Resolved**, add an **Official Moderator Note**, or delete any report.
   - Every change updates all open user & admin panels in real time.

---

## 2. How Dijkstra's Algorithm Works on This Website

In the **Graph** tab (*Routing algorithm lab*), you can switch between two modes:
- **Selected Route** (live): Automatically builds a 6-node graph from the real driving route (and alternative route/detour) you calculated in **Directions**. Nodes represent real road checkpoints, weights represent travel minutes, and active road reports within `300 m` add delay penalties (`+8 min` for active reports, `+20 min` for verified *Accident* / *Road Closure*).
- **Sample Network** (`A–F`): A fixed 6-node weighted road network for learning and comparing **Dijkstra**, **BFS**, and **DFS** anytime.

### The Sample Road Network
- **Nodes (Intersections)**: `A` (Start), `B` (Market), `C` (College), `D` (Hospital), `E` (Station), `F` (Park)
- **Edges (Roads & Travel Cost)**:
  - `A ↔ B` = `5`
  - `A ↔ C` = `4`
  - `B ↔ C` = `3`
  - `B ↔ D` = `4`
  - `C ↔ E` = `7`
  - `D ↔ E` = `2`
  - `D ↔ F` = `6`
  - `E ↔ F` = `3`

### Step-by-Step: How Dijkstra Finds `A → F`
Think of Dijkstra as a greedy explorer that **always checks the cheapest unvisited intersection next**:

1. **Setup**: Set distance to `A = 0` and all other nodes (`B, C, D, E, F`) to `∞`.
2. **Visit `A` (cost `0`)**:
   - Neighbors: `B = 5` (via `A`), `C = 4` (via `A`).
3. **Pick smallest unvisited → `C` (cost `4`)**:
   - Neighbor `E`: `4 + 7 = 11` (update `E = 11` via `C`).
   - Neighbor `B`: `4 + 3 = 7` (worse than `5`, keep `B = 5`).
4. **Pick smallest unvisited → `B` (cost `5`)**:
   - Neighbor `D`: `5 + 4 = 9` (update `D = 9` via `B`).
5. **Pick smallest unvisited → `D` (cost `9`)**:
   - Neighbor `E`: `9 + 2 = 11` (not smaller than `11`, keep `E = 11`).
   - Neighbor `F`: `9 + 6 = 15` (update `F = 15` via `D`).
6. **Pick smallest unvisited → `E` (cost `11`)**:
   - Neighbor `F`: `11 + 3 = 14` (**cheaper than `15`!** Update `F = 14` via `E`).
7. **Pick `F` (cost `14`)**: Target reached!

- **Visited Order**: `A → C → B → D → E → F`
- **Optimal Shortest Path**: `A → C → E → F` (Total cost = `4 + 7 + 3 = 14`)

### How It Compares to BFS & DFS in the Lab
- **Dijkstra**: Always finds the **lowest total weight** (best route cost). If you block road `C ↔ E` in the lab, Dijkstra automatically reroutes via `A → B → D → E → F` (`5 + 4 + 2 + 3 = 14`).
- **BFS (Breadth-First Search)**: Ignores edge weights and finds the path with the **fewest road segments/hops**.
- **DFS (Depth-First Search)**: Follows one branch as far as possible before backtracking—useful for checking reachability, not shortest paths.

