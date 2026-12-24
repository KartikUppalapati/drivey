// Route planning with no page or network code, so node can test it.
// Points are {lat, lon, name, kind}. Lines are [lon, lat] pairs, the way OSRM returns them.

// Google drops waypoints past this
const MAX_STOPS = 9;

const EARTH_RADIUS = 6371000;
const toRadians = degrees => degrees * Math.PI / 180;

const distanceBetween = (a, b) =>
{
    const x = toRadians(b.lon - a.lon) * Math.cos(toRadians((a.lat + b.lat) / 2));
    return Math.hypot(x, toRadians(b.lat - a.lat)) * EARTH_RADIUS;
}

const moveBy = (point, bearing, meters) =>
{
    const lat = point.lat + meters * Math.cos(toRadians(bearing)) / EARTH_RADIUS * 180 / Math.PI;
    const lon = point.lon + meters * Math.sin(toRadians(bearing)) / (EARTH_RADIUS * Math.cos(toRadians(point.lat))) * 180 / Math.PI;
    return {lat, lon};
}

// Three points on a circle that also passes through the start
const loopPoints = (start, bearing, radius) =>
{
    const center = moveBy(start, bearing, radius);
    return [-90, 0, 90].map(turn => ({...moveBy(center, bearing + turn, radius), kind: "turn"}));
}

// Evenly spaced points along a line, each with its distance from the start
const sampleLine = (line, spacing) =>
{
    const samples = [];
    let along = 0;
    let next = 0;
    for (let i = 1; i < line.length; i++)
    {
        const a = {lon: line[i - 1][0], lat: line[i - 1][1]};
        const b = {lon: line[i][0], lat: line[i][1]};
        const length = distanceBetween(a, b);
        while (length > 0 && next <= along + length)
        {
            const part = (next - along) / length;
            samples.push({lat: a.lat + (b.lat - a.lat) * part, lon: a.lon + (b.lon - a.lon) * part, along: next});
            next += spacing;
        }
        along += length;
    }
    return samples;
}

// How much of the line drives over road it already covered, 0 to 1
const retracedShare = line =>
{
    const lastSeen = new Map();
    const samples = sampleLine(line, 50);
    let repeated = 0;
    for (const {lat, lon, along} of samples)
    {
        const cell = Math.round(lat * 1000) + "," + Math.round(lon * 1000 * Math.cos(toRadians(lat)));
        if (along - (lastSeen.get(cell) ?? along) > 500) repeated++;
        else lastSeen.set(cell, along);
    }
    return samples.length ? repeated / samples.length : 0;
}

// Tries loops until one takes about the right time without doubling back, and returns the best it saw
const planLoop = async (start, minutes, bearing, getRoute) =>
{
    const wanted = minutes * 60;
    let radius = wanted * 9 / (2 * Math.PI);
    let best = null;
    let lastError = null;
    for (let attempt = 0; attempt < 6; attempt++)
    {
        let route;
        try
        {
            route = await getRoute([start, ...loopPoints(start, bearing, radius), start]);
        }
        catch (errorWithRoute)
        {
            // Only "no road there" is worth another direction, a dead network is not
            if (!errorWithRoute.noRoute) throw errorWithRoute;
            lastError = errorWithRoute;
            bearing += 100;
            continue;
        }

        const missedBy = Math.abs(route.duration - wanted) / wanted;
        const retraced = retracedShare(route.line);
        const score = missedBy + retraced;
        if (!best || score < best.score) best = {...route, score};
        if (missedBy <= 0.1 && retraced <= 0.2) break;

        // Water or a dead end that way, so turn. Otherwise only the size is off.
        if (retraced > 0.2) bearing += 100;
        radius *= Math.min(2, Math.max(0.5, wanted / Math.max(route.duration, 1)));
    }
    if (!best) throw lastError;
    return best;
}

const nearestOnLine = (samples, point) =>
{
    let nearest = {away: Infinity, along: 0};
    for (const sample of samples)
    {
        const away = distanceBetween(sample, point);
        if (away < nearest.away) nearest = {away, along: sample.along};
    }
    return nearest;
}

// Puts a stop between the two points it falls between on the route
const insertStop = (points, route, stop) =>
{
    const {along} = nearestOnLine(sampleLine(route.line, Math.max(100, route.distance / 2000)), stop);
    let legEnd = 0;
    let index = 1;
    while (index < points.length - 1 && (legEnd += route.legs[index - 1]?.distance ?? 0) <= along) index++;
    return [...points.slice(0, index), stop, ...points.slice(index)];
}

// Where a place adds the least driving. The table has the seconds from every point to every other, null where there's no road.
const cheapestGap = (table, pointCount, place) =>
{
    let best = {added: null, after: null};
    for (let i = 0; i < pointCount - 1; i++)
    {
        const [to, from, direct] = [table[i][place], table[place][i + 1], table[i][i + 1]];
        if (to == null || from == null || direct == null) continue;
        const added = Math.max(0, to + from - direct);
        if (best.added == null || added < best.added) best = {added, after: i};
    }
    return best;
}

const moveStop = (points, from, to) => points.toSpliced(from, 1).toSpliced(to, 0, points[from]);

// How far off the route a suggestion can be, in meters
const maxDetour = route => route.distance > 150000 ? 10000 : 3000;

// Where a stretch has nothing that close, it's worth going further
const farDetour = route => maxDetour(route) * 2.5;

// The best place in each stretch of the route, then the next best in each, so no part takes over. In driving order.
const pickSuggestions = (places, route, count = 12) =>
{
    const samples = sampleLine(route.line, Math.max(100, route.distance / 2000));
    const ranked = places.map(place =>
    {
        const {away, along} = nearestOnLine(samples, place);
        return {...place, along, away, isFar: away > maxDetour(route), score: away + place.rank * 150};
    }).filter(place => place.away <= farDetour(route)).sort((a, b) => a.isFar - b.isFar || a.score - b.score);

    const taken = Array(count).fill(0);
    for (const place of ranked) place.round = taken[Math.min(count - 1, Math.floor(place.along / route.distance * count))]++;
    return ranked.sort((a, b) => a.round - b.round || a.isFar - b.isFar || a.score - b.score).slice(0, count).sort((a, b) => a.along - b.along);
}

const coordinates = point => point.lat.toFixed(6) + "," + point.lon.toFixed(6);

const googleMapsUrl = points =>
{
    const params = new URLSearchParams({api: 1, origin: coordinates(points[0]), destination: coordinates(points.at(-1)), travelmode: "driving"});
    if (points.length > 2) params.set("waypoints", points.slice(1, -1).map(coordinates).join("|"));
    return "https://www.google.com/maps/dir/?" + params;
}

const appleMapsUrl = points =>
{
    const params = new URLSearchParams({source: coordinates(points[0]), destination: coordinates(points.at(-1)), mode: "driving"});
    for (const point of points.slice(1, -1)) params.append("waypoint", coordinates(point));
    return "https://maps.apple.com/directions?" + params;
}

// Node only, for the tests. A plain script and not a module, so index.html also works opened as a file.
if (typeof module != "undefined") module.exports = {MAX_STOPS, distanceBetween, loopPoints, sampleLine, retracedShare, planLoop, insertStop, cheapestGap, moveStop, maxDetour, farDetour, pickSuggestions, googleMapsUrl, appleMapsUrl};
