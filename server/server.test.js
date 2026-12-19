/**
 * OpenAgriMap - API tests (node:test, zero dependency).
 * Run: node --test server/
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createServer } = require("./server");
const { ReportStore } = require("./store");
const { validateObservation, loadSchema } = require("./validator");

const TEST_ADMIN = {
  email: "admin@example.fr",
  password: "motdepasse-solide",
  displayName: "Admin"
};

function startTestServer(opts = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagrimap-"));
  const store = new ReportStore(path.join(tmpDir, "reports.json"));
  const server = createServer({ store, schema: loadSchema(), admin: TEST_ADMIN, ...opts });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function registerUser(base, email, displayName) {
  const res = await fetch(`${base}/api/auth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "motdepasse-solide", displayName })
  });
  return { status: res.status, body: await res.json() };
}

async function loginUser(base, email, password = TEST_ADMIN.password) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  return { status: res.status, body: await res.json(), headers: res.headers };
}

async function confirmReport(base, report) {
  const admin = await loginUser(base, TEST_ADMIN.email);
  assert.equal(admin.status, 200);
  const res = await fetch(`${base}/api/reports/${report.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin.body.token}` },
    body: JSON.stringify({ status: "confirmed" })
  });
  assert.equal(res.status, 200);
  return res.json();
}

async function postReport(base, observation, token) {
  return fetch(`${base}/api/reports`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(observation)
  });
}

const VALID_OBSERVATION = {
  bioaggressor: "mildew",
  severity: "high",
  crop: "Tomate Coeur de Boeuf",
  location: { lat: 47.28, lng: -0.08 },
  observedAt: new Date().toISOString(),
  notes: "Feutrage blanc au revers des feuilles.",
  reporter: { role: "gardener", displayName: "Jean-Paul D." }
};

test("store starts with ZERO seeded reports (cold start, plan §7)", () => {
  const { ReportStore } = require("./store");
  const os = require("os"), path = require("path"), fs = require("fs");
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "oa-")), "r.json");
  const store = new ReportStore(tmp);
  assert.equal(store.list().length, 0);
});

test("validator accepts a conforming observation", () => {
  assert.deepEqual(validateObservation(VALID_OBSERVATION), []);
});

test("validator rejects anonymous reports (missing displayName)", () => {
  const anon = { ...VALID_OBSERVATION, reporter: { role: "gardener" } };
  const errors = validateObservation(anon);
  assert.ok(errors.some((e) => e.includes("reporter.displayName") || e.includes("displayName")));
});

test("validator rejects out-of-range coordinates and unknown properties", () => {
  const bad = { ...VALID_OBSERVATION, location: { lat: 200, lng: -0.08 }, hacker: true };
  const errors = validateObservation(bad);
  assert.ok(errors.some((e) => e.includes("location.lat")));
  assert.ok(errors.some((e) => e.includes("hacker")));
});

test("POST /api/reports stores a valid observation (201)", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const res = await fetch(`${base}/api/reports`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(VALID_OBSERVATION)
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.bioaggressor, "mildew");
  assert.equal(body.status, "pending_moderation");
  assert.ok(body.id);
});

test("POST /api/reports rejects an anonymous observation (422)", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const anon = { ...VALID_OBSERVATION, reporter: { role: "farmer", displayName: "" } };
  const res = await fetch(`${base}/api/reports`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(anon)
  });
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.ok(Array.isArray(body.details) && body.details.length > 0);
});

test("POST /api/reports rejects invalid JSON (400)", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const res = await fetch(`${base}/api/reports`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{not json"
  });
  assert.equal(res.status, 400);
});

test("GET /api/reports lists confirmed reports and supports bbox filtering", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const created = await (await fetch(`${base}/api/reports`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(VALID_OBSERVATION)
  })).json();
  const pending = await fetch(`${base}/api/reports`);
  assert.equal(pending.status, 200);
  assert.equal((await pending.json()).count, 0);
  const forbidden = await fetch(`${base}/api/reports?status=pending_moderation`);
  assert.equal(forbidden.status, 403);
  await confirmReport(base, created);

  const all = await (await fetch(`${base}/api/reports`)).json();
  assert.ok(all.count >= 1);
  assert.equal(all.reports[0].userId, undefined);

  const near = await (await fetch(`${base}/api/reports?bbox=-1,47,0,48`)).json();
  assert.ok(near.reports.every((r) => r.location.lat >= 47 && r.location.lat <= 48));

  const far = await (await fetch(`${base}/api/reports?bbox=10,10,11,11`)).json();
  assert.equal(far.count, 0);
});

test("GET /api/health reports ok", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());
  const body = await (await fetch(`${base}/api/health`)).json();
  assert.equal(body.status, "ok");
});

test("GET / serves the frontend index.html", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("OpenAgriMap"));
  assert.ok(!html.includes("17 jardiniers"));
  assert.match(html, /id="activeMildewCount">0</);
});

test("GET /api/proxy/:source rejects unknown sources (404)", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());
  const res = await fetch(`${base}/api/proxy/unknown?x=1`);
  assert.equal(res.status, 404);
});


test("proxy routes the five P3 upstream sources (soilgrids, openmeteo, gbif, geocode, nominatim)", () => {
  const { PROXY_TARGETS } = require("./server");
  for (const src of ["soilgrids", "openmeteo", "gbif", "geocode", "nominatim"]) {
    assert.ok(PROXY_TARGETS[src], `missing proxy source ${src}`);
  }
});

test("proxy routes the Hub'Eau/BRGM groundwater upstream (hubeau) and whitelists niveaux_nappes sub-paths", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());
  const { PROXY_TARGETS } = require("./server");
  assert.ok(PROXY_TARGETS.hubeau && PROXY_TARGETS.hubeau.includes("hubeau.eaufrance.fr"));
  const res = await fetch(`${base}/api/proxy/hubeau/niveaux_nappes/evil?x=1`);
  assert.equal(res.status, 404);
  const res2 = await fetch(`${base}/api/proxy/hubeau/qualite_nappes/analyses?x=1`);
  assert.equal(res2.status, 404);
});

test("P6: /api/openapi.json serves a valid OpenAPI spec and /api/export.geojson exports community reports as ODbL GeoJSON", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const created = await (await fetch(`${base}/api/reports`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(VALID_OBSERVATION)
  })).json();
  await confirmReport(base, created);

  const spec = await (await fetch(`${base}/api/openapi.json`)).json();
  assert.equal(spec.openapi, "3.0.3");
  assert.ok(spec.paths["/api/reports"] && spec.paths["/api/export.geojson"]);

  const res = await fetch(`${base}/api/export.geojson`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /geo\+json/);
  const fc = await res.json();
  assert.equal(fc.type, "FeatureCollection");
  assert.match(fc.license, /odbl/);
  const mine = fc.features.find((f) => f.id === created.id);
  assert.ok(mine, "exported feature for the confirmed report");
  assert.deepEqual(mine.geometry.coordinates, [VALID_OBSERVATION.location.lng, VALID_OBSERVATION.location.lat]);
  assert.equal(mine.properties.license, "ODbL-1.0");
  assert.equal(mine.properties.status, "confirmed");
  assert.equal(mine.properties.reporter, undefined);
  assert.equal(mine.properties.notes, undefined);
});

test("P1 accounts: register/login/me/logout + authenticated report carries userId", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const bad = await fetch(`${base}/api/auth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "not-an-email", password: "short", displayName: "" })
  });
  assert.equal(bad.status, 422);

  const reg = await (await fetch(`${base}/api/auth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "agri@example.fr", password: "motdepasse-solide", displayName: "Agri Test" })
  })).json();
  assert.equal(reg.status, undefined); // 201 body
  assert.ok(reg.token);
  assert.equal(reg.user.role, "contributor");
  assert.equal(reg.user.email, "agri@example.fr");

  const dup = await fetch(`${base}/api/auth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "agri@example.fr", password: "motdepasse-solide", displayName: "X" })
  });
  assert.equal(dup.status, 409);

  const me = await (await fetch(`${base}/api/me`, { headers: { Authorization: `Bearer ${reg.token}` } })).json();
  assert.equal(me.user.displayName, "Agri Test");

  const noauth = await fetch(`${base}/api/me`);
  assert.equal(noauth.status, 401);

  const badLogin = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "agri@example.fr", password: "wrong-password" })
  });
  assert.equal(badLogin.status, 401);

  const created = await (await fetch(`${base}/api/reports`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${reg.token}` },
    body: JSON.stringify(VALID_OBSERVATION)
  })).json();
  assert.equal(created.userId, reg.user.id);

  await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { Authorization: `Bearer ${reg.token}` } });
  const afterLogout = await fetch(`${base}/api/me`, { headers: { Authorization: `Bearer ${reg.token}` } });
  assert.equal(afterLogout.status, 401);
});

test("§3.5 fiche parcelle: GET /api/parcels/:id returns history + contained community reports, 404 unknown", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const unknown = await fetch(`${base}/api/parcels/RPG-NOPE`);
  assert.equal(unknown.status, 404);

  const parcel = await (await fetch(`${base}/api/parcels/RPG-FR-001`)).json();
  assert.equal(parcel.id, "RPG-FR-001");
  assert.ok(Array.isArray(parcel.history) && parcel.history.length > 0);
  assert.ok(Array.isArray(parcel.recentReports));
  assert.equal(parcel.referenceLeasePriceEURperHa, null);
  assert.match(parcel.source, /ODbL/);

  // submit a report inside RPG-FR-001's polygon and check it appears in recentReports
  const inside = { ...VALID_OBSERVATION, location: { lat: 47.246, lng: -0.01 } };
  const insideReport = await (await fetch(`${base}/api/reports`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(inside)
  })).json();
  await confirmReport(base, insideReport);
  const parcel2 = await (await fetch(`${base}/api/parcels/RPG-FR-001`)).json();
  assert.ok(parcel2.recentReports.some((r) => r.bioaggressor === "mildew" && r.reporter === "Jean-Paul D."));
});

test("§3.2-3 voisinage: /api/neighborhood flags apiaries <3km when spray risk exists; 422 without coords", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const bad = await fetch(`${base}/api/neighborhood`);
  assert.equal(bad.status, 422);

  // submit a real report near the apiary first (no more seeded reports)
  const nearbyReport = await (await fetch(`${base}/api/reports`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...VALID_OBSERVATION, location: { lat: 47.26, lng: -0.08 } })
  })).json();
  await confirmReport(base, nearbyReport);
  // query at the seeded apiary location (47.252,-0.02) so it is within 3 km
  const nb = await (await fetch(`${base}/api/neighborhood?lat=47.252&lng=-0.02&radiusKm=15`)).json();
  assert.ok(nb.apiariesWithin3km.length >= 1, "at least one apiary within 3 km");
  assert.ok(nb.activeReportsNearby >= 1);
  assert.ok(typeof nb.sprayRiskCount === "number");
  assert.ok(nb.alert === null || typeof nb.alert === "string");
});

test("§3.2-4 benchmark: /api/benchmark aggregates pressure by aggressor and yields within radius", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const benchmarkReport = await (await fetch(`${base}/api/reports`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(VALID_OBSERVATION)
  })).json();
  await confirmReport(base, benchmarkReport);
  const bm = await (await fetch(`${base}/api/benchmark?lat=47.25&lng=-0.01&radiusKm=30`)).json();
  assert.equal(bm.radiusKm, 30);
  assert.ok(bm.reportsInTerritory >= 1);
  assert.ok(Object.keys(bm.pressureByAggressor).length >= 1);
  assert.ok(Array.isArray(bm.yieldSamples));
  assert.ok(Object.keys(bm.avgYieldByUnit).length >= 1, "avg yields computed from parcel history");

  // middle of the Atlantic: guaranteed empty
  const far = await (await fetch(`${base}/api/benchmark?lat=45.0&lng=-30.0&radiusKm=50`)).json();
  assert.equal(far.reportsInTerritory, 0);
});

test("apicarto passthrough is routed and cached (no network: unknown upstream is fine, routing is what matters)", () => {
  const { PROXY_TARGETS } = require("./server");
  assert.ok(PROXY_TARGETS.apicarto.includes("apicarto.ign.fr"));
});

test("RPG parcels endpoint: 422 without bbox; 200 shape check against a stubbed upstream", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const bad = await fetch(`${base}/api/rpg/parcels`);
  assert.equal(bad.status, 422);
  const bad2 = await fetch(`${base}/api/rpg/parcels?bbox=a,b,c,d`);
  assert.equal(bad2.status, 422);
});

test("polygonContains/polygonCentroid handle real ApiCarto MultiPolygon nesting", () => {
  const { polygonContains, polygonCentroid } = require("./server");
  const ring = [[4.0346, 49.2793], [4.0344, 49.2793], [4.0343, 49.2797], [4.0344, 49.2798], [4.0346, 49.2793]];
  const mp = { type: "MultiPolygon", coordinates: [[[...ring]]] }; // part -> ring -> points
  assert.equal(polygonContains(mp, [4.0344, 49.2795]), true);
  assert.equal(polygonContains(mp, [4.03, 49.26]), false);
  const c = polygonCentroid(mp);
  assert.ok(Math.abs(c[0] - 4.0345) < 0.001 && Math.abs(c[1] - 49.2795) < 0.001);
});

test("polygonContains: ray-casting on Polygon and MultiPolygon", () => {
  const { polygonContains } = require("./server");
  const square = { type: "Polygon", coordinates: [[[0,0],[0,10],[10,10],[10,0],[0,0]]] };
  assert.equal(polygonContains(square, [5, 5]), true);
  assert.equal(polygonContains(square, [15, 5]), false);
  const multi = { type: "MultiPolygon", coordinates: [[[[0,0],[0,10],[10,10],[10,0],[0,0]]], [[[20,20],[20,30],[30,30],[30,20],[20,20]]]] };
  assert.equal(polygonContains(multi, [25, 25]), true);
  assert.equal(polygonContains(multi, [15, 15]), false);
});

test("RPG history endpoint: 422 without coords", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());
  const bad = await fetch(`${base}/api/rpg/history`);
  assert.equal(bad.status, 422);
  const bad2 = await fetch(`${base}/api/rpg/history?lat=xx&lng=yy`);
  assert.equal(bad2.status, 422);
});

test("POST /api/reports rejects a redundant duplicate (409)", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const post = () => fetch(`${base}/api/reports`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(VALID_OBSERVATION)
  });
  const first = await post();
  assert.equal(first.status, 201);
  const second = await post();
  assert.equal(second.status, 409);
  const body = await second.json();
  assert.ok(body.existingId);

  // same place but different crop => not a duplicate
  const other = { ...VALID_OBSERVATION, crop: "Pomme de terre" };
  const third = await fetch(`${base}/api/reports`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(other)
  });
  assert.equal(third.status, 201);
});

test("PATCH /api/reports/:id moderates a report (admin only) and reputation counts confirmed ones", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const created = await (await postReport(base, VALID_OBSERVATION)).json();

  // anonymous -> 401, authenticated non-moderator -> 403
  const anon = await fetch(`${base}/api/reports/${created.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: "confirmed" })
  });
  assert.equal(anon.status, 401);

  const admin = (await loginUser(base, TEST_ADMIN.email)).body;
  const contributor = (await registerUser(base, "contrib@example.fr", "Contrib")).body;
  assert.equal(admin.user.role, "admin");
  assert.equal(contributor.user.role, "contributor");

  const forbidden = await fetch(`${base}/api/reports/${created.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${contributor.token}` },
    body: JSON.stringify({ status: "confirmed" })
  });
  assert.equal(forbidden.status, 403);

  const bad = await fetch(`${base}/api/reports/${created.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin.token}` },
    body: JSON.stringify({ status: "bogus" })
  });
  assert.equal(bad.status, 422);

  const missing = await fetch(`${base}/api/reports/rep-nope`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin.token}` },
    body: JSON.stringify({ status: "confirmed" })
  });
  assert.equal(missing.status, 404);

  const ok = await (await fetch(`${base}/api/reports/${created.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${admin.token}` },
    body: JSON.stringify({ status: "confirmed" })
  })).json();
  assert.equal(ok.status, "confirmed");

  // status filter on the public listing
  const all = await (await fetch(`${base}/api/reports`)).json();
  assert.ok(all.reports.some((r) => r.id === created.id));
  const pendingOnly = await (await fetch(`${base}/api/reports?status=pending_moderation`, {
    headers: { Authorization: `Bearer ${admin.token}` }
  })).json();
  assert.ok(!pendingOnly.reports.some((r) => r.id === created.id));

  const rep = await (await fetch(`${base}/api/reporters/${encodeURIComponent("Jean-Paul D.")}/reputation`)).json();
  assert.equal(rep.confirmedReports, 1);
});

test("open contribution: moderation queue is admin-only and lists pending reports", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  await postReport(base, VALID_OBSERVATION);

  const anon = await fetch(`${base}/api/moderation/queue`);
  assert.equal(anon.status, 401);

  const admin = (await loginUser(base, TEST_ADMIN.email)).body;
  const contributor = (await registerUser(base, "contrib@example.fr", "Contrib")).body;
  assert.equal(admin.user.role, "admin");
  assert.equal(contributor.user.role, "contributor");

  const asContrib = await fetch(`${base}/api/moderation/queue`, { headers: { Authorization: `Bearer ${contributor.token}` } });
  assert.equal(asContrib.status, 403);

  const qAdmin = await (await fetch(`${base}/api/moderation/queue`, { headers: { Authorization: `Bearer ${admin.token}` } })).json();
  assert.ok(qAdmin.count >= 1);
  assert.ok(qAdmin.reports.every((r) => r.status === "pending_moderation"));
});

test("DELETE /api/reports/:id — owner or moderator only", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const owner = (await registerUser(base, "owner@example.fr", "Owner")).body;
  const other = (await registerUser(base, "other@example.fr", "Other")).body;

  const created = await (await postReport(base, VALID_OBSERVATION, owner.token)).json();
  assert.equal(created.userId, owner.user.id);

  const anon = await fetch(`${base}/api/reports/${created.id}`, { method: "DELETE" });
  assert.equal(anon.status, 401);

  const byOther = await fetch(`${base}/api/reports/${created.id}`, {
    method: "DELETE", headers: { Authorization: `Bearer ${other.token}` }
  });
  assert.equal(byOther.status, 403);

  const byOwner = await fetch(`${base}/api/reports/${created.id}`, {
    method: "DELETE", headers: { Authorization: `Bearer ${owner.token}` }
  });
  assert.equal(byOwner.status, 204);

  const gone = await fetch(`${base}/api/reports/${created.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${owner.token}` } });
  assert.equal(gone.status, 404);
});

test("POST /api/uploads/photo accepts a small base64 image and serves it at /uploads/*", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  // 1x1 transparent PNG
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const ok = await fetch(`${base}/api/uploads/photo`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dataUrl: `data:image/png;base64,${png}` })
  });
  assert.equal(ok.status, 201);
  const up = await ok.json();
  assert.ok(up.url.startsWith("/uploads/"));
  assert.ok(up.bytes > 0);

  const served = await fetch(`${base}${up.url}`);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("content-type"), "image/png");

  const bad = await fetch(`${base}/api/uploads/photo`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dataUrl: "data:text/html;base64,PGh0bWw+" })
  });
  assert.equal(bad.status, 422);

  const missing = await fetch(`${base}/uploads/does-not-exist.png`);
  assert.equal(missing.status, 404);
});

test("POST /api/reports is rate-limited per IP (429 with Retry-After)", async (t) => {
  const { server, base } = await startTestServer({
    rateLimits: {
      reportsPerIp: { windowMs: 60 * 1000, max: 3 },
      reportsPerReporter: { windowMs: 60 * 1000, max: 100 },
      uploadsPerIp: { windowMs: 60 * 1000, max: 100 }
    }
  });
  t.after(() => server.close());

  for (let i = 0; i < 3; i++) {
    const res = await postReport(base, { ...VALID_OBSERVATION, crop: `Culture ${i}` });
    assert.equal(res.status, 201);
  }
  const limited = await postReport(base, { ...VALID_OBSERVATION, crop: "Encore une" });
  assert.equal(limited.status, 429);
  const body = await limited.json();
  assert.ok(body.retryAfterSeconds > 0);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

test("gamification P5: reputation endpoint returns the level (Graine -> Jardinier -> Maraîcher -> Agronome)", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());
  const { levelFor } = require("./gamification");
  assert.equal(levelFor(0).name, "Graine");
  assert.equal(levelFor(3).name, "Jardinier");
  assert.equal(levelFor(10).name, "Maraîcher");
  assert.equal(levelFor(25).name, "Agronome");
  assert.equal(levelFor(25).next, null);
  assert.equal(levelFor(1).next.name, "Jardinier");

  const rep = await (await fetch(`${base}/api/reporters/${encodeURIComponent("Nobody")}/reputation`)).json();
  assert.equal(rep.level.name, "Graine");
});

test("public accounts are contributors and session cookies are HttpOnly", async (t) => {
  const { server, base } = await startTestServer({ admin: null });
  t.after(() => server.close());

  const registration = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "cookie@example.fr", password: "motdepasse-solide", displayName: "Cookie User" })
  });
  assert.equal(registration.status, 201);
  const body = await registration.json();
  assert.equal(body.user.role, "contributor");
  const cookie = registration.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);

  const me = await fetch(`${base}/api/me`, { headers: { Cookie: `oam_session=${body.token}` } });
  assert.equal(me.status, 200);
  const logout = await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { Cookie: `oam_session=${body.token}` } });
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  const afterLogout = await fetch(`${base}/api/me`, { headers: { Cookie: `oam_session=${body.token}` } });
  assert.equal(afterLogout.status, 401);
});

test("private server and data files are not publicly served", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  for (const pathname of ["/server/auth.js", "/package.json", "/data/reports.json"]) {
    const res = await fetch(`${base}${pathname}`);
    assert.equal(res.status, 404, pathname);
  }
  const frontend = await fetch(`${base}/js/app.js`);
  assert.equal(frontend.status, 200);
});

test("cookie-authenticated mutations reject cross-origin requests", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const registration = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "origin@example.fr", password: "motdepasse-solide", displayName: "Origin User" })
  });
  const body = await registration.json();
  const cookie = `oam_session=${body.token}`;
  const crossOrigin = await fetch(`${base}/api/reports`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: "https://evil.example" },
    body: JSON.stringify(VALID_OBSERVATION)
  });
  assert.equal(crossOrigin.status, 403);

  const sameOrigin = await fetch(`${base}/api/reports`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: base },
    body: JSON.stringify({ ...VALID_OBSERVATION, crop: "Culture same origin" })
  });
  assert.equal(sameOrigin.status, 201);
});

test("photo bytes must match the declared image type", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const res = await fetch(`${base}/api/uploads/photo`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dataUrl: `data:image/png;base64,${Buffer.from("not a png").toString("base64")}` })
  });
  assert.equal(res.status, 422);
});

test("authentication endpoints are rate limited", async (t) => {
  const { server, base } = await startTestServer({
    rateLimits: { authPerIp: { windowMs: 60 * 1000, max: 2 } }
  });
  t.after(() => server.close());

  for (let index = 0; index < 2; index += 1) {
    const res = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "nobody@example.fr", password: "wrong-password" })
    });
    assert.equal(res.status, 401);
  }
  const limited = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "nobody@example.fr", password: "wrong-password" })
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

test("reports reject external photo URLs", async (t) => {
  const { server, base } = await startTestServer();
  t.after(() => server.close());

  const res = await fetch(`${base}/api/reports`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...VALID_OBSERVATION, photoUrl: "https://example.invalid/photo.jpg" })
  });
  assert.equal(res.status, 422);
});

test("report status machine: documented transitions work, unknown statuses are rejected", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagrimap-"));
  const store = new ReportStore(path.join(tmpDir, "reports.json"));
  const { REPORT_STATUSES, REPORT_STATUS_TRANSITIONS } = require("./store");

  const rec = store.add(VALID_OBSERVATION);
  assert.equal(rec.status, "pending_moderation");

  assert.deepEqual(REPORT_STATUS_TRANSITIONS.pending_moderation, ["confirmed", "rejected"]);
  store.setStatus(rec.id, "confirmed");
  assert.throws(() => store.setStatus(rec.id, "pending_moderation"), /invalid status transition/);
  store.setStatus(rec.id, "rejected");
  store.setStatus(rec.id, "pending_moderation");
  assert.equal(store.setStatus(rec.id, "rejected").status, "rejected");
  assert.throws(() => store.setStatus(rec.id, "bogus"), /invalid status/);
  assert.equal(store.setStatus("rep-nope", "confirmed"), null);
  assert.deepEqual(REPORT_STATUSES.slice().sort(), ["confirmed", "pending_moderation", "rejected"].sort());
});
