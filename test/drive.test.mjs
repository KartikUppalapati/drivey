import test from "node:test";
import assert from "node:assert/strict";
import {appleMapsUrl, cheapestGap, distanceBetween, googleMapsUrl, insertStop, loopPoints, moveStop, pickSuggestions, planLoop, retracedShare} from "../public/js/drive.js";

const start = {lat: 37.77, lon: -122.42, name: "Start"};

// Straight roads between the points, at a fixed speed
const fakeRoute = speed => async points =>
{
    const legs = points.slice(1).map((point, i) => ({distance: distanceBetween(points[i], point)}));
    const distance = legs.reduce((sum, leg) => sum + leg.distance, 0);
    return {points, legs, distance, duration: distance / speed, line: points.map(point => [point.lon, point.lat])};
}

test("loop points are all the same distance from the circle's center", () =>
{
    const [left, far, right] = loopPoints(start, 45, 1000);
    assert.ok(Math.abs(distanceBetween(start, far) - 2000) < 5);
    assert.ok(Math.abs(distanceBetween(left, right) - 2000) < 5);
});

test("a loop lands near the asked time on slow and fast roads", async () =>
{
    for (const speed of [5, 12, 30])
    {
        const route = await planLoop(start, 60, 0, fakeRoute(speed));
        assert.ok(Math.abs(route.duration - 3600) <= 360, speed + " m/s gave " + route.duration);
        assert.deepEqual(route.points[0], route.points.at(-1));
    }
});

test("a loop turns away when there is no road, but gives up at once on other errors", async () =>
{
    let calls = 0;
    const noRoad = Object.assign(new Error("no road"), {noRoute: true});
    await planLoop(start, 60, 0, async points =>
    {
        if (calls++ == 0) throw noRoad;
        return fakeRoute(12)(points);
    });
    assert.ok(calls > 1);

    await assert.rejects(planLoop(start, 60, 0, async () => {throw noRoad;}), /no road/);

    calls = 0;
    await assert.rejects(planLoop(start, 60, 0, async () => {calls++; throw new Error("offline");}), /offline/);
    assert.equal(calls, 1);
});

test("out and back counts as retraced, a loop does not", () =>
{
    const outAndBack = [[-122.42, 37.77], [-122.42, 37.87], [-122.42, 37.77]];
    const square = [[-122.42, 37.77], [-122.42, 37.82], [-122.36, 37.82], [-122.36, 37.77], [-122.42, 37.77]];
    assert.ok(retracedShare(outAndBack) > 0.4);
    assert.ok(retracedShare(square) < 0.05);
});

test("a stop goes between the points it is between on the road", async () =>
{
    const points = [0, 1, 2].map(i => ({lat: 37 + i, lon: -122, name: "P" + i}));
    const route = await fakeRoute(20)(points);
    const names = stop => insertStop(points, route, {...stop, name: "New"}).map(point => point.name);
    assert.deepEqual(names({lat: 37.5, lon: -122.01}), ["P0", "New", "P1", "P2"]);
    assert.deepEqual(names({lat: 38.5, lon: -122.01}), ["P0", "P1", "New", "P2"]);
    assert.deepEqual(names({lat: 40, lon: -122}), ["P0", "P1", "New", "P2"]);
    assert.deepEqual(names({lat: 36, lon: -122}), ["P0", "New", "P1", "P2"]);
});

test("a new stop goes where it adds the least driving", () =>
{
    // Two points and an end, then the new place, which is right by the last leg
    const table = [
        [0, 100, 200, 190],
        [100, 0, 100, 60],
        [200, 100, 0, 50],
        [190, 60, 50, 0],
    ];
    assert.deepEqual(cheapestGap(table, 3, 3), {added: 10, after: 1});

    const cutOff = table.map((row, i) => row.map((seconds, j) => (i == 3) != (j == 3) ? null : seconds));
    assert.deepEqual(cheapestGap(cutOff, 3, 3), {added: null, after: null});
});

test("moving a stop keeps the others in order", () =>
{
    assert.deepEqual(moveStop(["start", "a", "b", "c", "end"], 1, 3), ["start", "b", "c", "a", "end"]);
    assert.deepEqual(moveStop(["start", "a", "b", "c", "end"], 3, 1), ["start", "c", "a", "b", "end"]);
});

test("suggestions are spread out, in driving order, near the route, and prefer higher ranked places", async () =>
{
    const route = await fakeRoute(20)([{lat: 37, lon: -122}, {lat: 39, lon: -122}]);
    const places = [
        {name: "Late", lat: 38.9, lon: -122, rank: 5},
        {name: "Plain", lat: 37.1, lon: -122, rank: 20},
        {name: "Famous", lat: 37.1, lon: -122.01, rank: 1},
        {name: "Too far", lat: 38, lon: -122.5, rank: 1},
    ];
    assert.deepEqual(pickSuggestions(places, route, 2).map(place => place.name), ["Famous", "Late"]);

    // Room left over goes to the next best
    assert.deepEqual(pickSuggestions(places, route, 3).map(place => place.name).sort(), ["Famous", "Late", "Plain"]);
});

test("a stretch with nothing close goes further out, and extra picks don't pile up at one end", async () =>
{
    const route = await fakeRoute(20)([{lat: 37, lon: -122}, {lat: 39, lon: -122}]);
    const city = Array.from({length: 10}, (_, i) => ({name: "City " + i, lat: 37.05 + i / 1000, lon: -122, rank: i}));
    const places = [...city, {name: "Far", lat: 38.5, lon: -122.2, rank: 50}, {name: "Farther", lat: 38.6, lon: -122.25, rank: 60}];
    assert.deepEqual(pickSuggestions(places, route, 2).map(place => place.name), ["City 0", "Far"]);
    assert.deepEqual(pickSuggestions(places, route, 4).map(place => place.name).filter(name => !name.startsWith("City")), ["Far", "Farther"]);

    // Close to the road wins over far from it
    assert.deepEqual(pickSuggestions([...places, {name: "Close", lat: 38.7, lon: -122, rank: 400}], route, 2).map(place => place.name), ["City 0", "Close"]);
});

test("map links carry the start, end and every stop in order", () =>
{
    const points = [start, {lat: 1, lon: 2}, {lat: 3, lon: 4}, start];

    const google = new URL(googleMapsUrl(points)).searchParams;
    assert.equal(google.get("api"), "1");
    assert.equal(google.get("origin"), "37.770000,-122.420000");
    assert.equal(google.get("destination"), "37.770000,-122.420000");
    assert.equal(google.get("waypoints"), "1.000000,2.000000|3.000000,4.000000");

    const apple = new URL(appleMapsUrl(points)).searchParams;
    assert.equal(apple.get("source"), "37.770000,-122.420000");
    assert.deepEqual(apple.getAll("waypoint"), ["1.000000,2.000000", "3.000000,4.000000"]);
    assert.equal(new URL(googleMapsUrl([start, start])).searchParams.has("waypoints"), false);
});
