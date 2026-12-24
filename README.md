# Drivey

Plan a drive, then open it in Apple Maps or Google Maps. Either a late night loop of a set length, or a road trip with stops for scenery, food and landmarks along the way.

Planning runs in the browser on free public services, so there are no API keys: OSRM for routes, Photon for place search with Nominatim as its backup, Wikipedia for stops, and OpenFreeMap for the map. They are shared servers with usage limits, so host your own or switch to a paid provider before launching. The addresses are at the top of `public/js/app.js`.

## Setup

1. Install dependencies:
   ```
   npm install
   ```
2. Create a `.env` file in the project root:
   ```
   POSTGRES_URL=postgresql://user:password@host:5432/database
   PORT=80
   ```
   Both are optional. Without `POSTGRES_URL` the server runs with no database (`con` is `null`), which is fine for now because the planner doesn't use one. `PORT` defaults to 80.
3. Start the server:
   ```
   npm start
   ```
   You should see `Server started 80!` (and `Database connected!` if you set `POSTGRES_URL`), and the page at http://localhost.

You can also open `public/index.html` directly, with no server. "Use my location" needs `https` everywhere except `localhost`.

## Layout

- `server.js`: the whole backend. Express setup, the `pg` connection pool (`con`), the 404 and error handlers, and the server start. Add routes above the "Not found" handler.
- `public/`: static files served as is.
  - `index.html`: the planner page, styled by `css/drive.css`.
  - `js/app.js`: the page's behavior and the calls to the map services.
  - `js/drive.js`: route planning and the Apple/Google Maps links, with no page or network code.
  - `css/`: theme styles (`dashboard.css` is the Mono theme, `auth.css` is for login style pages).
  - `js/`: theme scripts (`mono.js`, `custom.js`, `map.js`).
  - `plugins/`: frontend libraries (jQuery, Bootstrap, ApexCharts, DataTables, FullCalendar, Select2 and more).
  - `images/`: the favicon.
- `test/`: tests for the planning code, run with `npm test`. `server.js` exports `app` and `con`, and only starts the server and the database check when run with `node`, so a test can `require("../server")` without opening a port.

## Running queries

Use parameterized values, never string-built SQL:

```js
const getUser = async (userId) =>
{
    const QUERY = {text: "SELECT * FROM users WHERE id = $1", values: [userId]};
    return con.query(QUERY);
}
```
