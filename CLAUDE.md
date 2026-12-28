# Instructions for Claude

Drivey plans a drive (a late night loop or a road trip with stops) in the browser, then opens it in Apple Maps or Google Maps.

## Git

Don't create branches, and don't commit or push until I say to commit. When I say "commit", I always mean commit and push: push to the branch's remote right after committing, without asking, even if older unpushed commits go with it. Commit as me, with the name and email of my earlier commits (check `git log`), never as Claude, and leave out any Claude co-author, footer or session link lines.

## Commands

- `npm start`: the server, on port 80 unless `PORT` is set. You can also open `public/index.html` directly.
- `npm test`: the planning code (`test/drive.test.mjs`).

## Layout

- `server.js`: the whole backend, which only serves `public/` for now. Add routes above the "Not found" handler.
- `public/index.html`, `public/css/drive.css`: the planner page and its styles.
- `public/js/app.js`: the page's behavior and the calls to the map services, with their addresses at the top.
- `public/js/drive.js`: route planning and the maps links. Keep page and network code out of it.
- `public/images/favicon.svg`: the cartoon car, on pure white (`#ffffff`). `images/favicon.png` and `favicon.ico` are the same picture for browsers without SVG icons and the iPhone home screen: make them again if the car changes.
- `public/plugins/`, and the other files in `public/css/` and `public/js/`: libraries and theme files from the original template.

## Gotchas

- The map services (OSRM, Photon, Nominatim, Wikipedia, OpenFreeMap) are free shared servers with usage limits, so go easy on them when testing.
- `con` is `null` without `POSTGRES_URL`. Nothing uses the database yet.
