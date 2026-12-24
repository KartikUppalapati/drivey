// shortcut: these are free shared servers with no uptime promise, host or pay for them before real traffic
const ROUTER_URL = "https://router.project-osrm.org/";
const SEARCH_URL = "https://photon.komoot.io/api/?";
const BACKUP_SEARCH_URL = "https://nominatim.openstreetmap.org/search?";
const WIKIPEDIA_URL = "https://en.wikipedia.org/w/api.php?";
const STYLE_URL = "https://tiles.openfreemap.org/styles/positron";

// There are no free ratings to go on, so famous means it has a Wikipedia article
const CATEGORIES = [
    {
        label: "Scenery",
        // Searching the text finds novelists and hospitals that mention a canyon, so go by title. Queries over 300 characters find nothing.
        search: "intitle:/(Park|Beach|Canyon|Overlook|Lookout|Viewpoint|Falls|Lake|Reservoir|Mountain|Mount|Peak|Hill|Garden|Reserve|Preserve|Wilderness|Forest|Cove|Bay|Point|Gorge|Pass|Trail|Scenic)/",
        wanted: /park|canyon|gorge|beach|cove|overlook|viewpoint|falls?\b|waterfall|mountain|summit|peak|ridge|hill|lake|reservoir|garden|cape|headland|bay|cliff|forest|\breserve|preserve\b|wilderness|natural area|recreation area|trail|scenic|valley|landform|rock formation|observatory/i,
        unwanted: /settlement|community|neighborhood|city$|town|station|fire|school|former|census|district|hospital|building|cemetery|company|stadium|theme|amusement|office|mall|parkway|estate/i,
    },
    {
        label: "Famous food",
        search: `restaurant OR diner OR bakery OR cafe -insource:"Defunct restaurants"`,
        wanted: /restaurant|caf[eé]|coffee|diner|bakery|eatery|pizz|ice cream|delicatessen|food (hall|stand)/i,
        unwanted: /chain|closed|defunct|former|company/i,
    },
    {
        label: "Landmarks",
        search: "landmark OR museum OR monument OR observatory",
        wanted: /landmark|museum|monument|observatory|zoo|aquarium|bridge|lighthouse|mission|castle|memorial|attraction|historic/i,
        unwanted: /former|settlement|community|neighborhood|closed|demolished|defunct/i,
    },
];

const $ = id => document.getElementById(id);
const usesMiles = /^en-(US|GB)$/.test(navigator.language);
const picked = {from: null, to: null};

// The drive on screen, and the newer order of its points while a route for that loads
let drive = null;
let pending = null;
let updating = null;
let request = null;
let planning = null;
let dragging = null;

let ideas = [];
let foundPlaces = new Map();
let category = null;
let bearing = Math.random() * 360;
let busy = false;
let here = null;

/* ---------- Words ---------- */

const distanceText = meters =>
{
    const value = meters / (usesMiles ? 1609.344 : 1000);
    return (value < 10 ? value.toFixed(1) : Math.round(value).toLocaleString()) + (usesMiles ? " mi" : " km");
}

const timeText = seconds =>
{
    const minutes = Math.round(seconds / 60);
    const hours = Math.floor(minutes / 60);
    return [hours && hours + " hr", (minutes % 60 || !hours) && minutes % 60 + " min"].filter(Boolean).join(" ");
}

const say = (text, kind = "") =>
{
    $("status").textContent = text;
    $("status").className = kind;
}

const make = (tag, properties = {}, ...children) =>
{
    const element = Object.assign(document.createElement(tag), properties);
    element.append(...children);
    return element;
}

/* ---------- Services ---------- */

const BUSY = "The map service is busy. Wait a minute and try again.";

const getJson = async (url, options = {}) =>
{
    let response;
    try
    {
        response = await fetch(url, {signal: AbortSignal.timeout(30000), ...options});
    }
    catch (errorWithFetch)
    {
        throw new Error(errorWithFetch.name == "TimeoutError" ? BUSY : "Can't reach the map service. Check your connection and try again.");
    }
    if (response.status == 429) throw new Error(BUSY);

    // OSRM explains a missing road in the body of a 400
    const body = await response.json().catch(() => null);
    if (!body || (!response.ok && !body.code)) throw new Error("The map service had a problem. Try again in a minute.");
    return body;
}

// The routing server allows one request a second
let nextRouterTurn = 0;
const routerTurn = async signal =>
{
    while (Date.now() < nextRouterTurn)
    {
        await new Promise(resolve => setTimeout(resolve, Math.min(50, nextRouterTurn - Date.now())));
        signal?.throwIfAborted();
    }
    nextRouterTurn = Date.now() + 1000;
}

const routerPath = points => points.map(point => point.lon.toFixed(6) + "," + point.lat.toFixed(6)).join(";");

// Routes already loaded for this drive, so putting a stop back is instant
const knownRoutes = new Map();

const getRoute = async (points, signal) =>
{
    const known = knownRoutes.get(routerPath(points));
    if (known) return {...known, points};

    await routerTurn(signal);
    const timeout = AbortSignal.timeout(15000);
    const body = await getJson(ROUTER_URL + "route/v1/driving/" + routerPath(points) + "?overview=full&geometries=geojson",
        {signal: signal ? AbortSignal.any([signal, timeout]) : timeout});
    if (body.code != "Ok")
    {
        throw Object.assign(new Error("There's no road between those places. Try a different start, destination or stop."), {noRoute: true});
    }

    const route = body.routes[0];
    const loaded = {
        duration: route.duration,
        distance: route.distance,
        legs: route.legs,
        line: route.geometry.coordinates,
        // Turning points were guesses, so use the road each one landed on
        points: points.map((point, i) => point.kind != "turn" ? point :
        {
            ...point,
            lon: body.waypoints[i].location[0],
            lat: body.waypoints[i].location[1],
            name: body.waypoints[i].name || "Turning point",
        }),
    };
    knownRoutes.set(routerPath(loaded.points), loaded);
    return loaded;
}

// Adds how much longer each place makes the drive, and the point it's best visited after
const withDetours = async places =>
{
    if (!places.length) return places;
    const points = currentPoints();
    try
    {
        await routerTurn();
        const {durations} = await getJson(ROUTER_URL + "table/v1/driving/" + routerPath([...points, ...places]) + "?annotations=duration");
        return places.map((place, i) =>
        {
            const {added, after} = cheapestGap(durations, points.length, points.length + i);
            return {...place, added, after: points[after], timedFor: points};
        });
    }
    catch (errorWithDetours)
    {
        // Places can still be added without knowing the time
        console.error(errorWithDetours);
        return places;
    }
}

const searchPlaces = async text =>
{
    const params = new URLSearchParams({q: text, limit: 5});

    // Prefer nearby matches, but only once the map shows somewhere in particular
    if (map.getZoom() > 5)
    {
        const center = map.getCenter();
        params.set("lat", center.lat);
        params.set("lon", center.lng);
    }
    const body = await getJson(SEARCH_URL + params);
    return body.features.map(({properties, geometry}) =>
    {
        const street = [properties.housenumber, properties.street].filter(Boolean).join(" ");
        const name = properties.name || street || properties.city;
        const detail = [street, properties.city, properties.state, properties.country].filter(part => part && part != name).join(", ");
        return {name, detail, lat: geometry.coordinates[1], lon: geometry.coordinates[0]};
    }).filter(place => place.name);
}

// Nominatim doesn't allow searching as you type, so it only backs up a search they asked for
const searchOnce = text => searchPlaces(text).catch(async () =>
{
    const params = new URLSearchParams({q: text, format: "jsonv2", limit: 5});
    if (map.getZoom() > 5) params.set("viewbox", map.getBounds().toArray().flat());
    const places = await getJson(BACKUP_SEARCH_URL + params);
    return places.map(place =>
    {
        const [first, ...rest] = place.display_name.split(", ");
        return {name: place.name || first, detail: rest.join(", "), lat: Number(place.lat), lon: Number(place.lon)};
    });
});

const placesNear = async (chosen, point, radius) =>
{
    const body = await getJson(WIKIPEDIA_URL + new URLSearchParams(
    {
        action: "query", format: "json", formatversion: 2, origin: "*",
        generator: "search", gsrsearch: `nearcoord:${radius}km,${point.lat},${point.lon} ${chosen.search}`, gsrlimit: 500,
        prop: "coordinates|description", colimit: 500,
    }));
    return (body.query?.pages ?? [])
        .filter(page => page.coordinates && page.description)

        // "Restaurant in Los Angeles, California" is a restaurant
        .map(page => ({...page, about: page.description.split(/ in |,/)[0]}))
        .filter(page => chosen.wanted.test(page.about) && !chosen.unwanted.test(page.about))
        .map(page => (
        {
            name: page.title.replace(/ \(.*\)$/, ""),
            lat: page.coordinates[0].lat,
            lon: page.coordinates[0].lon,
            rank: page.index,
        }));
}

// Wikipedia only allows a few searches a minute, so it's a few wide ones.
// shortcut: 6 spots at most, so routes over about 700 km have gaps between them. Add spots if long trips matter.
const findPlaces = async (chosen, route) =>
{
    const spacing = Math.max(20000, route.distance / 5);
    const radius = Math.min(75, Math.ceil((spacing / 2 + maxDetour(route)) / 1000));
    const searches = await Promise.allSettled(sampleLine(route.line, spacing).map(point => placesNear(chosen, point, radius)));
    const worked = searches.filter(search => search.status == "fulfilled");
    if (!worked.length) throw searches[0].reason;

    // Neighboring spots find the same places
    const places = [...new Map(worked.flatMap(search => search.value).map(place => [place.name, place])).values()];
    return {places, isComplete: worked.length == searches.length};
}

/* ---------- Map ---------- */

const map = new maplibregl.Map({container: "map", style: STYLE_URL, center: [-98, 39], zoom: 3});
// Not "load", which also waits for every tile, so a slow tile would hold back the route
const mapReady = new Promise(resolve => map.once("style.load", resolve));
let pins = [];

// Two fingers on a trackpad move the map. Browsers report a trackpad pinch as a wheel with ctrl, which is left to zoom.
$("map").addEventListener("wheel", event =>
{
    if (event.ctrlKey) return;
    event.preventDefault();
    event.stopPropagation();
    const unit = event.deltaMode == WheelEvent.DOM_DELTA_LINE ? 16 : 1;
    map.panBy([event.deltaX * unit, event.deltaY * unit], {duration: 0});
}, {capture: true, passive: false});

// Safari on a Mac reports a trackpad pinch its own way
if ("GestureEvent" in window && !navigator.maxTouchPoints)
{
    let startZoom;
    $("map").addEventListener("gesturestart", event =>
    {
        event.preventDefault();
        startZoom = map.getZoom();
    });
    $("map").addEventListener("gesturechange", event =>
    {
        event.preventDefault();
        const box = $("map").getBoundingClientRect();
        map.easeTo({zoom: startZoom + Math.log2(event.scale), around: map.unproject([event.clientX - box.left, event.clientY - box.top]), duration: 0});
    });
}

const currentPoints = () => pending ?? drive.points;

const isSameSpot = (a, b) => a.lat == b.lat && a.lon == b.lon;

// The start and the destination. Everything between them is a numbered stop, here and in the list.
const isEnd = i => i == 0 || i == currentPoints().length - 1;

const addedStop = place => currentPoints().find((point, i) => !isEnd(i) && isSameSpot(point, place));

const drawPins = () =>
{
    pins.forEach(pin => pin.remove());
    const addPin = (point, element) => new maplibregl.Marker({element}).setLngLat([point.lon, point.lat]).addTo(map);
    const suggested = $("adding").hidden ? [] : ideas.filter(idea => !addedStop(idea) && idea.added !== null);
    pins = [
        ...suggested.map(idea =>
        {
            // The list has the same buttons for the keyboard
            idea.pin = make("button", {type: "button", className: "pin idea", title: "Add " + idea.name, tabIndex: -1, onclick: () => toggleStop(idea)});
            return addPin(idea, idea.pin);
        }),
        ...currentPoints().map((point, i) => addPin(point, make("div", {className: isEnd(i) ? "pin" : "pin stop", title: point.name, textContent: isEnd(i) ? "" : i}))),
    ];
}

// On a wide window the panel floats over the right side of the map
const coveredWidth = () =>
{
    const {left} = document.querySelector(".panel").getBoundingClientRect();
    return left > 0 ? innerWidth - left : 0;
}

const drawLine = async () =>
{
    await mapReady;
    if (!drive) return;
    const data = {type: "Feature", properties: {}, geometry: {type: "LineString", coordinates: drive.line}};
    if (map.getSource("drive"))
    {
        map.getSource("drive").setData(data);
    }
    else
    {
        map.addSource("drive", {type: "geojson", data});
        map.addLayer({id: "drive", type: "line", source: "drive", layout: {"line-cap": "round", "line-join": "round"}, paint: {"line-color": "#e3127d", "line-width": 5}});
    }
    map.setPaintProperty("drive", "line-opacity", 1);
    const bounds = new maplibregl.LngLatBounds();
    drive.line.forEach(point => bounds.extend(point));
    map.fitBounds(bounds, {padding: {top: 40, left: 40, right: 40 + coveredWidth(), bottom: 88}, animate: !matchMedia("(prefers-reduced-motion: reduce)").matches});
}

/* ---------- Page ---------- */

// Rebuilding a list would drop the keyboard focus
const replaceRows = (list, rows) =>
{
    const focused = [...list.querySelectorAll("button")].indexOf(document.activeElement);
    list.replaceChildren(...rows);
    if (focused >= 0) list.querySelectorAll("button")[focused]?.focus({preventScroll: true});
}

// Drag to reorder, or use the arrow keys
const makeGrip = (point, i) =>
{
    const last = currentPoints().length - 2;
    const grip = make("button", {type: "button", className: "grip"});
    grip.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M3 6h10M3 10h10"/></svg>`;
    grip.setAttribute("aria-label", `Move ${point.name}, stop ${i} of ${last}. Use the up and down arrow keys.`);

    grip.addEventListener("keydown", event =>
    {
        const to = i + ({ArrowUp: -1, ArrowDown: 1}[event.key] ?? 0);
        if (to == i) return;
        event.preventDefault();
        if (to < 1 || to > last) return;
        changePoints(moveStop(currentPoints(), i, to));
        $("itinerary").querySelectorAll(".grip")[to - 1].focus();
    });

    grip.addEventListener("pointerdown", event =>
    {
        if (event.button != 0) return;
        let endDrag;
        dragging = new Promise(resolve => endDrag = resolve);
        const rows = [...$("itinerary").children];
        const boxes = rows.map(row => row.getBoundingClientRect());
        const startScroll = boxes[0].top;
        let to = i;
        grip.setPointerCapture(event.pointerId);
        rows[i].classList.add("dragging");

        // Holding a row near the edge scrolls the list
        const list = $("itinerary");
        let lastMove = event;
        const scroller = setInterval(() =>
        {
            const box = list.getBoundingClientRect();
            const speed = lastMove.clientY < box.top + 24 ? -8 : lastMove.clientY > box.bottom - 24 ? 8 : 0;
            const before = list.scrollTop;
            if (speed && lastMove != event) list.scrollTop += speed;
            if (list.scrollTop != before) drag(lastMove);
        }, 16);

        const drag = moved =>
        {
            lastMove = moved;

            // The list may scroll under the finger
            const by = moved.clientY - event.clientY + startScroll - rows[0].getBoundingClientRect().top;
            const middle = boxes[i].top + boxes[i].height / 2 + by;
            to = i;
            while (to < last && middle > boxes[to + 1].top + boxes[to + 1].height / 2) to++;
            while (to > 1 && middle < boxes[to - 1].top + boxes[to - 1].height / 2) to--;
            rows.forEach((row, j) =>
            {
                const shift = j == i ? by : j > i && j <= to ? -boxes[i].height : j < i && j >= to ? boxes[i].height : 0;
                row.style.transform = shift ? `translateY(${shift}px)` : "";
            });
        }
        const stop = ended =>
        {
            clearInterval(scroller);
            grip.removeEventListener("pointermove", drag);
            grip.removeEventListener("pointerup", stop);
            grip.removeEventListener("pointercancel", stop);
            rows[i].classList.remove("dragging");
            if (ended.type == "pointerup" && to != i) changePoints(moveStop(currentPoints(), i, to));
            else rows.forEach(row => row.style.transform = "");
            dragging = null;
            endDrag();
        }
        grip.addEventListener("pointermove", drag);
        grip.addEventListener("pointerup", stop);
        grip.addEventListener("pointercancel", stop);
    });
    return grip;
}

// The list follows the newest order right away. Distances wait for the route.
const showStops = () =>
{
    const points = currentPoints();
    let along = 0;
    replaceRows($("itinerary"), points.map((point, i) =>
    {
        if (i > 0 && !pending) along += drive.legs[i - 1].distance;
        const row = make("li", {},
            make("span", {className: isEnd(i) ? "marker" : "marker stop", textContent: isEnd(i) ? "" : i}),
            make("span", {textContent: point.name}),
            make("span", {className: "distance", textContent: !i ? "" : pending ? "00 mi" : distanceText(along)}));

        // A loop with nothing between start and end is not a drive
        if (!isEnd(i) && !(drive.mode == "loop" && points.length == 3))
        {
            const remove = make("button", {type: "button", textContent: "×", onclick: () => removeStop(point)});
            remove.setAttribute("aria-label", "Remove " + point.name);
            row.append(points.length > 3 ? makeGrip(point, i) : make("span"), remove);
        }
        return row;
    }));
    $("addStop").disabled = points.length - 2 >= MAX_STOPS;
    drawPins();
}

const showDrive = () =>
{
    $("another").hidden = drive.mode != "loop";
    $("total").replaceChildren(timeText(drive.duration) + " ", make("small", {textContent: distanceText(drive.distance)}));
    $("addTotal").textContent = timeText(drive.duration);

    const stops = drive.points.length - 2;
    $("apple").href = appleMapsUrl(drive.points);
    $("google").href = googleMapsUrl(drive.points);
    $("handoffNote").textContent = stops >= MAX_STOPS ? "That's the most stops Google Maps can take. Remove one to add another." :
        stops > 3 && /Android|iPhone/.test(navigator.userAgent) ? "Without the Google Maps app, Google may leave out some stops." : "";
    showStops();
    showIdeas();
    drawLine();
}

const showUpdating = isUpdating =>
{
    for (const id of ["route", "addTotal"]) isUpdating ? $(id).setAttribute("aria-busy", "true") : $(id).removeAttribute("aria-busy");

    // These links are out of date until the new route is in, and so is the line
    $("handoff").inert = isUpdating;
    if (isUpdating && map.getLayer("drive")) map.setPaintProperty("drive", "line-opacity", 0.3);
}

// Changes are never blocked. One request runs at a time, and it repeats until it has the newest order.
const updateRoute = async () =>
{
    showUpdating(true);
    let problem = null;
    while (pending)
    {
        const asked = pending;
        let route = null;
        problem = null;
        request = new AbortController();
        try
        {
            route = await getRoute(asked, request.signal);
        }
        catch (errorWithRoute)
        {
            problem = errorWithRoute;
        }

        // Rebuilding the list would pull a row out from under the finger
        await dragging;
        if (pending != asked) continue;
        pending = null;
        if (route) drive = {...route, mode: drive.mode};
    }
    updating = null;
    showUpdating(false);
    if (!drive) return;
    showDrive();
    say(problem?.message ?? "", problem ? "error" : "");
    if (!problem) refreshDetours();
}

const changePoints = points =>
{
    pending = points;
    request?.abort();
    showStops();
    showIdeas();
    say("Updating your drive…", "sr-only");
    updating ??= updateRoute();
}

const removeStop = stop => changePoints(currentPoints().filter(point => point != stop));

const toggleStop = place =>
{
    const points = currentPoints();
    const added = addedStop(place);
    if (added) return removeStop(added);
    if (points.length - 2 >= MAX_STOPS) return say("That's the most stops Google Maps can take. Remove one first.", "error");

    const stop = {name: place.name, lat: place.lat, lon: place.lon, kind: "stop", along: place.along};
    let after = place.after ? points.findIndex(point => isSameSpot(point, place.after)) : -1;

    // Another stop may have gone into the same gap since this one was timed, so keep them in driving order
    if (after >= 0 && place.timedFor != points)
    {
        while (points[after + 1].along < place.along) after++;
    }
    changePoints(after >= 0 && after < points.length - 1 ? points.toSpliced(after + 1, 0, stop) : insertStop(points, drive, stop));
}

/* ---------- Adding stops ---------- */

const detourText = seconds => seconds === undefined ? "" : seconds === null ? "No road" : seconds < 30 ? "On the way" : "+" + timeText(seconds);

const showIdeas = () =>
{
    const full = currentPoints().length - 2 >= MAX_STOPS;
    replaceRows($("suggestions"), ideas.map(idea =>
    {
        const isAdded = Boolean(addedStop(idea));
        const button = make("button", {type: "button", disabled: !isAdded && (full || idea.added === null), onclick: () => toggleStop(idea)},
            make("span", {className: "name", textContent: idea.name}, make("small", {textContent: idea.detail ? " " + idea.detail : ""})),
            make("span", {className: "distance", textContent: isAdded ? "Added" : detourText(idea.added)}),
            make("span", {className: "check", textContent: isAdded ? "✓" : "+", ariaHidden: "true"}));
        button.setAttribute("aria-pressed", isAdded);

        // Point out its dot on the map
        for (const [event, isOn] of [["pointerenter", true], ["pointerleave", false], ["focus", true], ["blur", false]])
        {
            button.addEventListener(event, () => idea.pin?.classList.toggle("active", isOn));
        }
        return make("li", {}, button);
    }));
}

// The newest search or category wins, whatever order the answers come back in
let lookup = 0;
const showPlaces = async (getPlaces, emptyText, isSearch = false) =>
{
    const id = ++lookup;
    ideas = [];
    drawPins();
    $("suggestions").setAttribute("aria-busy", "true");
    $("suggestions").replaceChildren(...Array.from({length: 5}, () => make("li", {}, make("span", {className: "blank"}))));
    say("Looking for places…", "sr-only");

    let problem = null;
    let places = [];
    try
    {
        places = await getPlaces();
        if (id == lookup) places = await withDetours(places);

        // The same name can be anywhere in the world, so searches list the smallest detour first
        if (isSearch) places.sort((a, b) => (a.added ?? Infinity) - (b.added ?? Infinity));
    }
    catch (errorWithPlaces)
    {
        console.error(errorWithPlaces);
        problem = errorWithPlaces;
    }
    if (id != lookup) return;
    ideas = places;
    $("suggestions").removeAttribute("aria-busy");
    showIdeas();
    drawPins();
    say(problem?.message ?? (places.length ? "" : emptyText), problem ? "error" : "");
}

// Every change to the drive changes what a detour costs
const refreshDetours = async () =>
{
    if ($("adding").hidden || !ideas.length) return;
    const id = lookup;
    const places = await withDetours(ideas);
    if (id != lookup || pending) return;
    ideas = places;
    showIdeas();
    drawPins();
}

const showCategory = chosen =>
{
    category = chosen;
    $("stop").value = "";
    for (const button of $("categories").children) button.setAttribute("aria-pressed", button.textContent == chosen.label);

    // Kept until the next plan, to go easy on the free servers
    const found = foundPlaces;
    return showPlaces(async () =>
    {
        if (!found.has(chosen))
        {
            const search = findPlaces(chosen, drive);
            found.set(chosen, search);
            search.then(({isComplete}) => isComplete || found.delete(chosen), () => found.delete(chosen));
        }
        const {places} = await found.get(chosen);
        return pickSuggestions(places, drive, 8);
    }, `Nothing under "${chosen.label}" near this drive. Try another kind, or search for a place.`);
}

// Runs one job at a time, with the buttons off so a second tap can't race the first.
// The area shows it's loading, the message is for screen readers.
const run = async (message, area, job) =>
{
    if (busy) return;
    busy = true;
    area.setAttribute("aria-busy", "true");
    const buttons = [...document.querySelectorAll("main button:not(:disabled, #edit)")];
    buttons.forEach(button => button.disabled = true);
    say(message, "sr-only");

    $("handoff").inert = area == $("result");
    let worked = false;
    try
    {
        say(await job() || "");
        worked = true;
    }
    catch (errorWithJob)
    {
        const isCancelled = errorWithJob.name == "AbortError";
        if (!isCancelled) console.error(errorWithJob);
        say(isCancelled ? "" : errorWithJob.message, "error");
    }
    buttons.forEach(button => button.disabled = false);
    busy = false;
    area.removeAttribute("aria-busy");
    $("handoff").inert = false;
    return worked;
}

$("categories").append(...CATEGORIES.map(item =>
{
    const button = make("button", {type: "button", textContent: item.label, onclick: () => showCategory(item)});
    button.setAttribute("aria-pressed", "false");
    return button;
}));

// Shows matches under a text box as you type
const attachSearch = (input, onPick) =>
{
    const list = input.parentElement.querySelector(".matches");
    let timer;
    let latest = 0;
    const close = () =>
    {
        clearTimeout(timer);
        latest++;
        list.hidden = true;
    }
    input.addEventListener("input", () =>
    {
        close();
        if (input.value.trim().length < 3) return;
        timer = setTimeout(async () =>
        {
            const request = latest;
            const places = await searchPlaces(input.value.trim()).catch(() => []);
            if (request != latest) return;
            list.replaceChildren(...places.map(place => make("li", {}, make("button", {type: "button", onclick: () =>
            {
                close();
                onPick(place);
            }}, place.name, make("small", {textContent: place.detail})))));
            list.hidden = !places.length;
        }, 400);
    });
    input.parentElement.addEventListener("keydown", event =>
    {
        if (event.key != "Escape") return;
        close();
        input.focus();
    });
    return close;
}

const closers = ["from", "to"].map(id =>
{
    $(id).addEventListener("input", () => picked[id] = null);
    return attachSearch($(id), place =>
    {
        picked[id] = place;
        $(id).value = fullName(place);
        $(id).focus();
    });
});

let stopTimer;
$("stop").addEventListener("input", () =>
{
    clearTimeout(stopTimer);
    const text = $("stop").value.trim();
    if (!text) return showCategory(category);
    if (text.length < 3) return;
    stopTimer = setTimeout(() => searchStops(text, searchPlaces), 400);
});

// Enter also tries the backup search, which isn't allowed as you type
$("stop").addEventListener("keydown", event =>
{
    const text = $("stop").value.trim();
    if (event.key != "Enter" || !text) return;
    clearTimeout(stopTimer);
    searchStops(text, searchOnce);
});

const searchStops = (text, search) =>
{
    for (const button of $("categories").children) button.setAttribute("aria-pressed", "false");
    return showPlaces(() => search(text).catch(errorWithSearch =>
    {
        throw search == searchOnce ? errorWithSearch : new Error("Press Enter to search.");
    }), `Can't find "${text}". Try adding the city.`, true);
}

const showAdding = isAdding =>
{
    $("adding").hidden = !isAdding;
    $("result").hidden = isAdding;
    $("suggestions").scrollTop = 0;
    say("");
    drawPins();
}

$("addStop").addEventListener("click", () =>
{
    showAdding(true);
    $("done").focus();
    if (!category) showCategory(CATEGORIES[0]);
    else refreshDetours();
});

$("done").addEventListener("click", () =>
{
    showAdding(false);
    $("addStop").focus();
});

// Shows the region too, so the wrong San Francisco is easy to spot
const fullName = place => [place.name, place.detail].filter(Boolean).join(", ");

const useMyLocation = async () =>
{
    const position = await new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, reject, {timeout: 15000, enableHighAccuracy: true})).catch(() =>
    {
        throw new Error("Can't get your location. Allow it in your browser settings, or type an address.");
    });
    closers[0]();
    picked.from = {name: "My location", lat: position.coords.latitude, lon: position.coords.longitude};
    $("from").value = picked.from.name;
    here ??= new maplibregl.Marker({element: make("div", {className: "here", title: "You are here"})});
    here.setLngLat([picked.from.lon, picked.from.lat]).addTo(map);
    map.easeTo({center: [picked.from.lon, picked.from.lat], zoom: 14, offset: [-coveredWidth() / 2, 0], duration: 0});
    return picked.from;
}

// Uses the place they picked, or the top match for what they typed. An empty start means where they are.
const findPlace = async id =>
{
    if (picked[id]) return picked[id];
    const text = $(id).value.trim();
    if (!text && id == "from") return useMyLocation();
    if (!text) throw new Error("Add a place to drive to.");
    const [place] = await searchOnce(text);
    if (!place) throw new Error(`Can't find "${text}". Try adding the city.`);
    $(id).value = fullName(place);
    return picked[id] = place;
}

// The shape of the drive that's coming, in place of the form
const showSkeleton = mode =>
{
    $("planForm").hidden = true;
    $("result").hidden = false;
    $("another").hidden = mode != "loop";
    $("total").textContent = "0 hr 00 min";
    $("itinerary").replaceChildren(...Array.from({length: mode == "loop" ? 5 : 2}, () =>
        make("li", {}, make("span", {className: "marker"}), make("span", {className: "blank"}))));
}

const plan = async () =>
{
    if (busy) return;
    const mode = $("planForm").elements.mode.value;

    // Drop any change that's still loading, it's for the drive being replaced
    pending = null;
    request?.abort();
    lookup++;
    showSkeleton(mode);
    if (updating)
    {
        await updating;
        showSkeleton(mode);
    }

    // Finding their location can't be cancelled, so stop waiting for it instead
    planning = new AbortController();
    const {signal} = planning;
    const cancelled = new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    if (await run("Finding a route…", $("result"), () => Promise.race([cancelled, findDrive(mode, signal)]))) return;
    if (signal.aborted) return;
    if (drive) return showDrive();
    $("result").hidden = true;
    $("planForm").hidden = false;
    $("planButton").focus();
}

const findDrive = async (mode, signal) =>
{
    closers.forEach(close => close());
    knownRoutes.clear();
    const to = mode == "trip" ? await findPlace("to") : null;
    const from = await findPlace("from");
    signal.throwIfAborted();
    const route = mode == "loop" ?
        await planLoop(from, Number($("minutes").value), bearing, points => getRoute(points, signal)) :
        await getRoute([from, to], signal);
    signal.throwIfAborted();
    drive = {...route, mode};
    ideas = [];
    foundPlaces = new Map();
    category = null;
    $("stop").value = "";
    showDrive();
    $("total").focus();

    const wanted = $("minutes").value * 60;
    const isOff = mode == "loop" && Math.abs(drive.duration - wanted) > wanted * 0.15;
    return isOff ? `This is the closest loop to ${timeText(wanted)} from here. Try another loop for a different direction.` : "";
}

$("planForm").addEventListener("submit", event =>
{
    event.preventDefault();
    plan();
});

// Change drops the drive, and whatever is still loading for it
$("edit").addEventListener("click", () =>
{
    drive = null;
    pending = null;
    ideas = [];
    lookup++;
    planning?.abort();
    request?.abort();
    pins.forEach(pin => pin.remove());
    pins = [];
    map.getSource("drive")?.setData({type: "FeatureCollection", features: []});
    $("result").hidden = true;
    $("planForm").hidden = false;
    say("");
    $("from").focus();
});

$("another").addEventListener("click", () =>
{
    bearing += 75;
    $("planForm").elements.mode.value = "loop";
    showMode();
    plan();
});

const showMode = () =>
{
    const mode = $("planForm").elements.mode.value;
    document.querySelectorAll("[data-mode]").forEach(field => field.hidden = field.dataset.mode != mode);
    $("planButton").textContent = mode == "loop" ? "Plan the loop" : "Plan the trip";
}
document.querySelectorAll("[name=mode]").forEach(input => input.addEventListener("change", showMode));
showMode();

const showMinutes = () =>
{
    const text = timeText($("minutes").value * 60);
    $("minutesText").textContent = text;
    $("minutes").setAttribute("aria-valuetext", text);
}
$("minutes").addEventListener("input", showMinutes);
showMinutes();

$("locate").addEventListener("click", () => run("Finding you…", $("locate"), async () => {await useMyLocation();}));

// Lead with the maps app this device most likely uses
if (/Android/.test(navigator.userAgent)) $("apple").hidden = true;
else if (/Mac|iPhone|iPad/.test(navigator.userAgent)) $("google").className = "second";
else
{
    $("apple").className = "second";
    $("apple").before($("google"));
}
