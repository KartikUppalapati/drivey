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
        label: "Views",
        search: "intitle:/(Overlook|Lookout|Viewpoint|Vista|View|Observatory|Observation|Pier|Bridge|Point|Peak|Mount|Hill|Light|Lighthouse|Summit|Mesa|Rock|Cliff)/ -intitle:street -intitle:avenue -intitle:railroad",
        wanted: /overlook|lookout|viewpoint|vista|observat|\bpier\b|bridge|lighthouse|summit|peak|mountain|\bhill\b|scenic|headland|promontory|\bcliff|\bmesa\b|landform|rock formation|state park/i,
        unwanted: /settlement|community|neighborhood|city$|town|station|school|former|census|district|hospital|cemetery|company|building|skyscraper|residential|demolished|proposed|unbuilt|future|cancell?ed|railroad|railway|rail bridge|highway bridge|footbridge|shopping|film|program|project|funded|battle|range|\btv\b/i,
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
    {
        label: "Quirky",
        search: `"roadside attraction" OR "roadside attractions" OR "novelty architecture" OR "folk art" OR "outsider art" OR mural OR "public art" OR "world's largest" OR "Route 66" OR kitsch OR quirky OR eccentric`,
        wanted: /roadside|novelty|folk art|outsider|visionary|mural|sculpture|statue|public art|installation|oddit|curiosit|puppet|marionette|mystery|tourist attraction|art environment|wax|programmatic|fiberglass|neon|street art|\bsign\b|motel|trading post|dinosaur|giant|castle|totem/i,
        unwanted: /settlement|community|neighborhood|former|demolished|defunct|closed|artist|sculptor|company|district|school|church|removed|destroyed|statue of|bust\b|bronze|equestrian|chain|series|stadium/i,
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

// The rest of the category's places near the drive, for Show more
let unseen = [];
let loadingMore = 0;
let foundPlaces = new Map();
let searchedSpots = new Map();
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
    if (response.status == 429) throw Object.assign(new Error(BUSY), {retryAfter: Number(response.headers.get("Retry-After"))});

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
            title: page.title,
            detail: page.description,
            lat: page.coordinates[0].lat,
            lon: page.coordinates[0].lon,
            rank: page.index,
        }));
}

// Wikipedia allows about 10 searches a minute, so it's a few wide ones, and each spot is only searched once.
// shortcut: 6 spots at most, so routes over about 700 km have gaps between them. Add spots if long trips matter.
const findPlaces = async (chosen, route) =>
{
    const spots = searchedSpots;
    const spacing = Math.max(20000, route.distance / 5);
    const radius = Math.min(75, Math.ceil(Math.hypot(spacing / 2, farDetour(route)) / 1000));
    const searches = await Promise.allSettled(sampleLine(route.line, spacing).map(async point =>
    {
        const spot = [chosen.label, point.lat, point.lon].join();
        if (!spots.has(spot)) spots.set(spot, await placesNear(chosen, point, radius));
        return spots.get(spot);
    }));
    const problems = searches.filter(search => search.status == "rejected").map(search => search.reason);

    // Seconds until Wikipedia takes the refused ones, 0 if waiting won't help
    const wait = problems.length && problems.every(problem => problem.retryAfter) ? Math.max(...problems.map(problem => problem.retryAfter)) : 0;
    if (problems.length == searches.length && !wait) throw problems[0];

    // Neighboring spots find the same places
    const places = [...new Map(searches.flatMap(search => search.value ?? []).map(place => [place.name, place])).values()];
    return {places, wait, isComplete: !problems.length};
}

// A photo and a short intro for each place, kept so switching categories doesn't ask again
const knownArticles = new Map();
const withArticles = async places =>
{
    const missing = places.map(place => place.title).filter(title => !knownArticles.has(title));
    if (missing.length) try
    {
        const body = await getJson(WIKIPEDIA_URL + new URLSearchParams(
        {
            action: "query", format: "json", formatversion: 2, origin: "*", titles: missing.join("|"),
            prop: "extracts|pageimages", exintro: 1, explaintext: 1, exsentences: 2, exlimit: 20, piprop: "thumbnail", pithumbsize: 480, pilimit: 20,
        }), {signal: AbortSignal.timeout(6000)});

        // Brackets hold pronunciations, which arrive half empty
        for (const page of body.query?.pages ?? []) knownArticles.set(page.title, {about: page.extract?.replace(/\s*\([^()]*\)/g, ""), photo: page.thumbnail?.source});
    }
    catch (errorWithArticles)
    {
        // The places are still worth showing without them
        console.error(errorWithArticles);
    }
    return places.map(place => ({...place, ...knownArticles.get(place.title)}));
}

/* ---------- Map ---------- */

const map = new maplibregl.Map({container: "map", style: STYLE_URL, center: [-98, 39], zoom: 3, attributionControl: {compact: true}});

// OpenStreetMap's license needs a credit on the map, so it folds into the (i) button instead of going away.
// The map opens it once its data is in, and it folds a second after that.
const credit = document.querySelector(".maplibregl-ctrl-attrib");
new MutationObserver((changes, observer) =>
{
    if (!credit.classList.contains("maplibregl-compact-show")) return;
    observer.disconnect();
    setTimeout(() => credit.classList.remove("maplibregl-compact-show"), 1000);
}).observe(credit, {attributeFilter: ["class"]});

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

// Points at one suggestion in both places: its dot, with a card saying what it is, and its row in the list
let card = null;
let pointedAt = null;
const pointAt = (idea, hint = "") =>
{
    card?.remove();
    for (const element of [pointedAt?.pin, pointedAt?.row]) element?.classList.remove("active");
    pointedAt = idea;
    if (!idea) return;
    for (const element of [idea.pin, idea.row]) element?.classList.add("active");

    const content = make("div", {},
        make("strong", {textContent: idea.name}),
        make("small", {textContent: [detourText(idea.added), idea.detail].filter(Boolean).join(", ")}));
    if (idea.photo) content.prepend(make("img", {src: idea.photo, alt: ""}));
    if (idea.about) content.append(make("p", {textContent: idea.about}), make("small", {textContent: "From Wikipedia"}));
    if (hint) content.append(make("small", {textContent: hint}));
    card = new maplibregl.Popup({className: "card", closeButton: false, closeOnClick: false, focusAfterOpen: false, maxWidth: "16rem", offset: 16, padding: {top: 8, left: 8, bottom: 28, right: 8 + coveredWidth()}})
        .setLngLat([idea.lon, idea.lat]).setDOMContent(content).addTo(map);
}
map.on("click", () => pointAt(null));

// A finger can't hover, so its first tap on a dot shows the card and the second adds the place
const pointWithMouse = (element, idea) =>
{
    element.addEventListener("pointerenter", event => event.pointerType == "mouse" && pointAt(idea));
    element.addEventListener("pointerleave", event => event.pointerType == "mouse" && pointAt(null));
}

const showRow = idea => idea.row?.scrollIntoView({block: "nearest"});

const drawPins = () =>
{
    pointAt(null);
    pins.forEach(pin => pin.remove());
    const addPin = (point, element) => new maplibregl.Marker({element}).setLngLat([point.lon, point.lat]).addTo(map);
    const suggested = $("adding").hidden ? [] : ideas.filter(idea => !addedStop(idea) && idea.added !== null);
    pins = [
        ...suggested.map(idea =>
        {
            // The list has the same buttons for the keyboard
            idea.pin = make("button", {type: "button", className: "pin idea", ariaLabel: "Add " + idea.name, tabIndex: -1, onclick: event =>
            {
                // The map would take this as a click beside the card
                event.stopPropagation();
                if (event.pointerType != "touch" || pointedAt == idea) return toggleStop(idea);
                pointAt(idea, "Tap the dot again to add it");
                showRow(idea);
            }});
            idea.pin.addEventListener("pointerenter", event => event.pointerType == "mouse" && showRow(idea));

            // The map would take the second tap as a double tap to zoom
            idea.pin.addEventListener("touchstart", event => event.stopPropagation(), {passive: true});
            pointWithMouse(idea.pin, idea);
            return addPin(idea, idea.pin);
        }),
        ...currentPoints().map((point, i) =>
        {
            const pin = make("div", {className: isEnd(i) ? "pin" : "pin stop", textContent: isEnd(i) ? "" : i});
            const idea = $("adding").hidden || isEnd(i) ? null : ideas.find(place => isSameSpot(place, point));
            if (idea)
            {
                idea.pin = pin;
                pointWithMouse(pin, idea);
            }
            else pin.title = point.name;
            return addPin(point, pin);
        }),
    ];
}

// On a wide window the panel floats over the right side of the map
const coveredWidth = () =>
{
    const {left} = document.querySelector(".panel").getBoundingClientRect();
    return left > 0 ? innerWidth - left : 0;
}

// Starts and stops gently. The map skips the animation by itself when reduced motion is on.
const glide = t => (1 - Math.cos(Math.PI * t)) / 2;

// Search results can be anywhere in the world, so only a category's dots have to fit
const fitMap = () =>
{
    const bounds = new maplibregl.LngLatBounds();
    drive.line.forEach(point => bounds.extend(point));
    if (!$("adding").hidden && !$("stop").value) ideas.forEach(idea => bounds.extend([idea.lon, idea.lat]));
    map.fitBounds(bounds, {padding: {top: 40, left: 40, right: 40 + coveredWidth(), bottom: 88}, easing: glide});
}

const isInView = place =>
{
    const {x, y} = map.project([place.lon, place.lat]);
    return x > 0 && y > 0 && x < map.getContainer().clientWidth - coveredWidth() && y < map.getContainer().clientHeight;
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
    fitMap();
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

const SUGGESTION_COUNT = 8;

const showIdeas = () =>
{
    const full = currentPoints().length - 2 >= MAX_STOPS;
    const rows = ideas.map(idea =>
    {
        const isAdded = Boolean(addedStop(idea));
        const button = make("button", {type: "button", disabled: !isAdded && (full || idea.added === null), onclick: () => toggleStop(idea)},
            make("span", {className: "name", textContent: idea.name}, make("small", {textContent: idea.detail ?? ""})),
            make("span", {className: "distance", textContent: isAdded ? "Added" : detourText(idea.added)}),
            make("span", {className: "check", textContent: isAdded ? "✓" : "+", ariaHidden: "true"}));
        button.setAttribute("aria-pressed", isAdded);

        pointWithMouse(button, idea);
        button.addEventListener("focus", () => button.matches(":focus-visible") && pointAt(idea));
        button.addEventListener("blur", () => pointAt(null));
        return idea.row = make("li", {}, button);
    });

    // The routing server times at most 100 points at once
    const isLoading = loadingMore == lookup;
    if ((unseen.length || isLoading) && ideas.length <= 80)
    {
        const more = make("button", {type: "button", className: "more", onclick: showMore}, make("span", {className: isLoading ? "blank" : "", textContent: "Show more"}));
        if (isLoading) more.setAttribute("aria-busy", "true");
        rows.push(make("li", {}, more));
    }
    replaceRows($("suggestions"), rows);
}

// The newest search or category wins, whatever order the answers come back in
let lookup = 0;
const showPlaces = async (getPlaces, emptyText, isSearch = false) =>
{
    const id = ++lookup;
    ideas = [];
    unseen = [];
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
    if (!isSearch && !places.every(isInView)) fitMap();
    say(problem?.message ?? (places.length ? "" : emptyText), problem ? "error" : "");
}

// Every change to the drive changes what a detour costs
const refreshDetours = async () =>
{
    if ($("adding").hidden || !ideas.length) return;
    const id = lookup;
    const places = await withDetours(ideas);
    if (id != lookup || pending) return;

    // Show more may have added some meanwhile
    ideas = [...places, ...ideas.slice(places.length)];
    showIdeas();
    drawPins();
}

// Added below the others, so the rows already on screen stay put
const addIdeas = async picks =>
{
    const id = lookup;
    const names = new Set(picks.map(place => place.name));
    unseen = picks.length ? unseen.filter(place => !names.has(place.name)) : [];
    const places = await withDetours(await withArticles(picks));
    if (id != lookup) return;
    ideas = [...ideas, ...places];
    showIdeas();
    drawPins();
    if (!$("adding").hidden && !places.every(isInView)) fitMap();

    // The drive may have changed while these were timed
    if (places.some(place => place.timedFor && place.timedFor != currentPoints())) refreshDetours();
}

const showMore = async () =>
{
    if (loadingMore == lookup) return;
    const id = loadingMore = lookup;
    const adding = addIdeas(pickSuggestions(unseen, drive, SUGGESTION_COUNT));
    showIdeas();
    say("Looking for more places…", "sr-only");
    await adding;
    if (id != lookup) return;
    loadingMore = 0;
    showIdeas();
    say("");
}

// Kept until the next plan, to go easy on the free servers
const searchCategory = (chosen, route) =>
{
    const found = foundPlaces;
    if (!found.has(chosen))
    {
        const search = findPlaces(chosen, route);
        found.set(chosen, search);
        search.then(({isComplete}) => isComplete || found.delete(chosen), () => found.delete(chosen));
    }
    return found.get(chosen);
}

// Searches the parts of the route Wikipedia refused, once it allows more
const fillGaps = async (chosen, route, search) =>
{
    const id = lookup;
    const tell = (...message) => $("adding").hidden || say(...message);
    const known = new Set(search.places.map(place => place.name));
    while (search.wait)
    {
        tell(`Searching the rest of the route in ${search.wait} seconds…`);
        await new Promise(resolve => setTimeout(resolve, search.wait * 1000 + 500));
        if (id != lookup) return;
        search = await searchCategory(chosen, route).catch(() => ({places: [], wait: 0, isComplete: false}));
        if (id != lookup) return;

        const fresh = search.places.filter(place => !known.has(place.name));
        const added = pickSuggestions(fresh, drive, fresh.length);
        fresh.forEach(place => known.add(place.name));
        unseen = [...unseen, ...added];
        if (added.length) await addIdeas(pickSuggestions(added, drive, SUGGESTION_COUNT));
        if (id != lookup) return;
    }
    if (!search.isComplete) tell("Part of the route couldn't be searched. Choose the category again to retry.", "error");
    else tell(ideas.length ? "" : nothingUnder(chosen));
}

const nothingUnder = chosen => `Nothing under "${chosen.label}" near this drive. Try another kind, or search for a place.`;

const showCategory = async chosen =>
{
    category = chosen;
    $("stop").value = "";
    for (const button of $("categories").children)
    {
        const isChosen = button.textContent == chosen.label;
        button.setAttribute("aria-pressed", isChosen);

        // One that was half off the edge comes fully into view
        if (isChosen) button.scrollIntoView({block: "nearest", inline: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"});
    }

    const route = drive;
    let search;
    const showing = showPlaces(async () =>
    {
        const id = lookup;
        search = await searchCategory(chosen, route);
        const picks = pickSuggestions(search.places, drive, SUGGESTION_COUNT);
        const names = new Set(picks.map(place => place.name));
        if (id == lookup) unseen = pickSuggestions(search.places, drive, search.places.length).filter(place => !names.has(place.name));
        return withArticles(picks);
    }, nothingUnder(chosen));
    const id = lookup;
    await showing;
    if (id == lookup && search && !search.isComplete) fillGaps(chosen, route, search);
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
        // The last matches stay up until the new ones arrive, so the list doesn't flicker
        if (input.value.trim().length < 3) return close();
        clearTimeout(timer);
        const request = ++latest;
        timer = setTimeout(async () =>
        {
            const places = await searchPlaces(input.value.trim()).catch(() => null);
            if (request != latest) return;
            list.hidden = false;
            if (!places) return list.replaceChildren(make("li", {className: "hint", textContent: "Suggestions aren't loading. Type the full address instead."}));
            list.replaceChildren(...places.map(place => make("li", {}, make("button", {type: "button", onclick: () =>
            {
                close();
                onPick(place);
            }}, place.name, make("small", {textContent: place.detail})))));
            list.hidden = !places.length;
        }, 250);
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
    searchedSpots = new Map();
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

$("locate").addEventListener("click", () => run("Finding you…", $("locate"), async () =>
{
    // Only here, so planning from an empty start makes one move, straight to the route
    const {lon, lat} = await useMyLocation();
    map.flyTo({center: [lon, lat], zoom: 14, offset: [-coveredWidth() / 2, 0], easing: glide});
}));

// Lead with the maps app this device most likely uses
if (/Android/.test(navigator.userAgent)) $("apple").hidden = true;
else if (/Mac|iPhone|iPad/.test(navigator.userAgent)) $("google").className = "second";
else
{
    $("apple").className = "second";
    $("apple").before($("google"));
}
