/**
 * OpenAgriMap France - Main Application Orchestrator
 */

document.addEventListener("DOMContentLoaded", () => {
  // Initialize Lucide icons
  if (window.lucide) lucide.createIcons();

  // State Management
  const state = {
    inspectMode: false,
    selectedSoilProperty: "ph",
    bioFilter: "all",
    selectedCountry: "FR",  // Currently selected country for GBIF data streams
    isInsideFrance: true,   // Whether the map center is currently inside France
    diseaseFilter: {
      mildew: true,
      rust: true,
      pests: true
    },
    layers: {
      bio: true,
      crop: true,
      water: true,
      disease: true,
      nappe: true
    },
    activeBasemap: "osmfr",
    center: { lat: DEFAULT_CENTER.lat, lng: DEFAULT_CENTER.lng }
  };

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      "\"": "&quot;",
      "'": "&#39;"
    })[character]);
  }

  function safePhotoUrl(value) {
    return typeof value === "string" && /^\/uploads\/[a-f0-9]+\.(png|jpg|webp|gif)$/.test(value) ? value : "";
  }

  // Client-side report status vocabulary: "pending_moderation" and "confirmed" come
  // from the server (server/store.js REPORT_STATUSES); "local" marks an offline-only
  // submission kept in the outbreak engine until the API is reachable again.
  const REPORT_STATUS_BADGE = {
    confirmed: '<span class="badge-sev-low">✔ confirmé</span>',
    local: '<span class="badge-sev-medium">💾 local (hors ligne)</span>',
    pending_moderation: '<span class="badge-sev-medium">⏳ en attente de modération</span>'
  };

  // Outbreak engine starts EMPTY of mocks; real reports are loaded from the API.
  const outbreakEngine = new OutbreakEngine([]);

  // Load community reports from the API for the current viewport (debounced on move).
  // NOTE: `map` is only declared further below — the moveend subscription is wired
  // after map init (calling map.on here would hit the TDZ and kill the whole init).
  let reportsDebounce = null;
  async function loadReportsFromApi() {
    try {
      const b = map.getBounds();
      const bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((value) => value.toFixed(3));
      const data = await ApiClient.fetchReports(bbox, "confirmed");
      const apiReports = (data.reports || []).map(r => ({
        id: r.id, disease: r.bioaggressor,
        diseaseName: outbreakEngine.getDiseaseDisplayName(r.bioaggressor), // needed by popups + feed
        severity: r.severity, crop: r.crop,
        reporter: r.reporter.displayName, reporterRole: r.reporter.role,
        lat: r.location.lat, lng: r.location.lng,
        date: new Date(r.observedAt).toLocaleString("fr-FR"),
        notes: r.notes || "", status: r.status, photoUrl: safePhotoUrl(r.photoUrl)
      }));
      // Merge instead of replace: keep locally submitted reports the API does not
      // (yet) return, so offline submissions survive a viewport reload.
      const apiIds = new Set(apiReports.map(r => r.id));
      const localOnly = outbreakEngine.reports.filter(r => !apiIds.has(r.id));
      outbreakEngine.reports = [...apiReports, ...localOnly];
      outbreakEngine.notify();
    } catch { /* offline: keep local reports */ }
  }

  // 1. INITIALIZE LEAFLET MAP
  const map = L.map("map", {
    zoomControl: false,
    attributionControl: true
  }).setView([DEFAULT_CENTER.lat, DEFAULT_CENTER.lng], DEFAULT_CENTER.zoom);

  L.control.zoom({ position: "bottomright" }).addTo(map);

  // 100% Free & Open Source Basemap Tile Layers (Zero API Key, Unlimited Open Access)
  const tileLayers = {
    osmfr: L.tileLayer("https://{s}.tile.openstreetmap.fr/osmfr/{z}/{x}/{y}.png", {
      attribution: '&copy; OpenStreetMap France | &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 20
    }),
    opentopo: L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", {
      attribution: 'Map: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>, SRTM | Style: &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
      maxZoom: 17
    }),
    ign: L.tileLayer("https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&FORMAT=image/jpeg&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}", {
      attribution: '&copy; <a href="https://www.ign.fr/">IGN Géoplateforme</a> (Licence Ouverte 2.0)',
      maxZoom: 19
    }),
    osm: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 19
    })
  };

  // Add OSM France by default (and defensively re-add if a layer switch removed it)
  if (!map.hasLayer(tileLayers.osmfr)) tileLayers.osmfr.addTo(map);

  // Layer Groups
  const soilLayerGroup = L.layerGroup().addTo(map);
  const bioLayerGroup = L.layerGroup().addTo(map);
  const cropLayerGroup = L.layerGroup().addTo(map);
  const waterLayerGroup = L.layerGroup().addTo(map);
  const nappeLayerGroup = L.layerGroup().addTo(map);
  const diseaseLayerGroup = (window.L && typeof L.markerClusterGroup === 'function') ? L.markerClusterGroup({
    maxClusterRadius: 42,
    spiderfyOnMaxZoom: true,
    showCoverageOnHover: false,
    zoomToBoundsOnClick: true,
    iconCreateFunction: function(cluster) {
      const count = cluster.getChildCount();
      let sizeClass = 'small';
      if (count > 25) sizeClass = 'large';
      else if (count > 10) sizeClass = 'medium';
      return L.divIcon({
        html: `<div class="agri-cluster-badge ${sizeClass}"><span>${count}</span></div>`,
        className: 'custom-cluster-icon',
        iconSize: L.point(42, 42)
      });
    }
  }).addTo(map) : L.layerGroup().addTo(map);
  let radiusCircleLayer = null;

  // 2. RENDER THE 30KM SURVEILLANCE RADIUS CIRCLE
  function renderRadiusCircle(summary) {
    if (radiusCircleLayer) {
      map.removeLayer(radiusCircleLayer);
    }

    const radiusMeters = summary.radiusKm * 1000;
    radiusCircleLayer = L.circle([summary.centerLat, summary.centerLng], {
      radius: radiusMeters,
      color: '#ef4444',
      weight: 2,
      opacity: 0.65,
      dashArray: '6, 8',
      fillColor: '#ef4444',
      fillOpacity: 0.05
    }).addTo(map);

    radiusCircleLayer.bindTooltip(`Zone de veille participative (${summary.radiusKm} km)`, {
      permanent: false,
      direction: 'top',
      className: 'custom-radius-tooltip'
    });
  }

  // 3. RENDER THE THEMATIC LAYERS

  // LAYER 2: Biodiversity Occurrences (Seeded Baseline + LIVE GBIF REST API)
  let gbifDebounce = null;
  let gbifSeq = 0; // sequence guard: drop live responses that arrive after a newer render
  async function renderBiodiversityLayer() {
    bioLayerGroup.clearLayers();
    if (!state.layers.bio) return;

    function addBioMarker(pt) {
      let iconHtml = pt.iconHtml || "🐞";
      let iconClass = "bio-marker insect-marker";
      if (pt.category === "birds") {
        iconHtml = "🦅";
        iconClass = "bio-marker bird-marker";
      } else if (pt.category === "pollinators") {
        iconHtml = "🐝";
        iconClass = "bio-marker pollinator-marker";
      }

      const customIcon = L.divIcon({
        className: 'custom-div-icon',
        html: `<div class="${iconClass}">${iconHtml}</div>`,
        iconSize: [30, 30],
        iconAnchor: [15, 15]
      });

      const marker = L.marker([pt.lat, pt.lng], { icon: customIcon });

      marker.bindPopup(`
        <div class="map-popup">
          <div class="popup-tag bio-tag">
            ${pt.isLive ? '🟢 FLUX EN DIRECT GBIF / INPN' : 'BIODIVERSITÉ & AUXILIAIRES • INPN'}
          </div>
          <h4>${pt.name}</h4>
          ${pt.scientificName && pt.scientificName !== pt.name ? `<div style="font-size:0.75rem; color:#94a3b8; font-style:italic;">${pt.scientificName}</div>` : ''}
          <p class="popup-role">${pt.role}</p>
          <div class="popup-meta-row">
            <span><strong>Date :</strong> ${pt.date}</span>
            <span><strong>Source :</strong> ${pt.observer}</span>
          </div>
          <div class="popup-status"><strong>Statut :</strong> ${pt.status}</div>
        </div>
      `);

      bioLayerGroup.addLayer(marker);
    }

    // 1. Render seeded national occurrences
    // NB: top-level `const` in mock-parcels.js does NOT attach to window — guard with typeof, not window.X
    if (typeof BIODIVERSITY_POINTS !== "undefined") {
      BIODIVERSITY_POINTS.forEach(pt => {
        if (state.bioFilter !== "all" && pt.category !== state.bioFilter) return;
        addBioMarker(pt);
      });
    }

    // 2. Fetch LIVE occurrences from GBIF API for current viewport bounds
    clearTimeout(gbifDebounce);
    const seq = ++gbifSeq;
    gbifDebounce = setTimeout(async () => {
      const bounds = map.getBounds();
      const countryCode = state.selectedCountry || "FR";
      const liveRecords = await Services.fetchLiveGBIFOccurrences(bounds, state.bioFilter, countryCode);
      if (seq !== gbifSeq) return; // a newer render already cleared the layer: drop stale markers
      liveRecords.forEach(pt => addBioMarker(pt));
    }, 350);
  }

  // Live National IGN RPG 2024 Raster Layer (Covering ALL parcels in France)
  const nationalRpgWmsLayer = L.tileLayer.wms("https://data.geopf.fr/wms-r/wms", {
    layers: "IGNF_RPG_PARCELLES-AGRICOLES-CATEGORISEES_2024",
    format: "image/png",
    transparent: true,
    minZoom: 7,
    maxZoom: 19,
    opacity: 0.70,
    attribution: '&copy; <a href="https://geoservices.ign.fr/">IGN Registre Parcellaire Graphique (RPG 2024)</a>'
  });

  // LAYER 3: Crop Parcels (RPG style)
  // Plan §3.5 use case 1: fiche d'identité de parcelle (side panel)
  // Fiche for a LIVE RPG parcelle (id not in the local store): identity from ApiCarto props,
  // real multi-year history from /api/rpg/history at the parcel center.
  async function openLiveParcelSheet(parcelId, liveParcel, sheet, seq = parcelSheetSeq) {
    const pr = liveParcel.props || {};
    const lat = liveParcel.lat, lng = liveParcel.lng;
    sheet.innerHTML = `<div class="section-title-row"><h3><i data-lucide="map"></i> Fiche d'identité</h3><button class="close-modal-btn" id="closeParcelSheetBtn"><i data-lucide="x"></i></button></div><p>Chargement…</p>`;
    sheet.style.display = "block";
    if (window.lucide) lucide.createIcons();
    document.getElementById("closeParcelSheetBtn").addEventListener("click", () => { sheet.style.display = "none"; });
    let historyRows = "";
    try {
      const hist = await (await fetch(`/api/rpg/history?lat=${lat}&lng=${lng}`)).json();
      if (seq !== parcelSheetSeq) return; // a newer parcel click already took over the sheet
      historyRows = (hist.years || []).map(y => `<tr><td><strong>${y.year}</strong></td><td>${cultureLabel(y.code_cultu)}</td><td>${y.surf_parc != null ? y.surf_parc + " ha" : ""}</td></tr>`).join("")
        || `<tr><td colspan="3">Aucune donnée RPG pour ce point sur ces millésimes.</td></tr>`;
    } catch { historyRows = `<tr><td colspan="3">Historique indisponible (hors ligne).</td></tr>`; }
    sheet.innerHTML = `
      <div class="section-title-row"><h3><i data-lucide="map"></i> Fiche d'identité</h3><button class="close-modal-btn" id="closeParcelSheetBtn"><i data-lucide="x"></i></button></div>
      <div class="alert-banner-card">
        <h2 class="alert-headline" style="font-size:1.1rem">Parcelle RPG ${parcelId}</h2>
        <p class="alert-description">Exploitation (RPG) • ${pr.surf_parc != null ? pr.surf_parc + " ha" : "—"}</p>
        <p class="alert-description"><strong>Culture en cours :</strong> <em title="Code RPG ${pr.code_cultu || "?"}">${cultureLabel(pr.code_cultu)}</em> <span class="badge-sev-low">${pr.code_cultu || "?"}</span></p>
        <p class="alert-description"><strong>Prix de référence du fermage :</strong> donnée non disponible (source à brancher, plan §3.2 item 2)</p>
      </div>
      <section class="layers-manager-section">
        <div class="section-title-row"><h3>Historique d'assolement (RPG 2020–2024)</h3></div>
        <table class="popup-history-table"><thead><tr><th>Année</th><th>Culture</th><th>Surf.</th></tr></thead><tbody>${historyRows}</tbody></table>
        <p class="alert-description" style="margin-top:8px;font-size:0.75rem">Source : IGN/ASP — RPG millésimes 2020–2024 (Licence Ouverte 2.0), via ApiCarto</p>
      </section>
      <section class="layers-manager-section" id="neighborhoodSection"><div class="section-title-row"><h3>Voisinage à risque (10 km)</h3></div><p>Chargement…</p></section>
      <section class="layers-manager-section" id="benchmarkSection"><div class="section-title-row"><h3>Benchmark de territoire (10 km)</h3></div><p>Chargement…</p></section>`;
    if (window.lucide) lucide.createIcons();
    document.getElementById("closeParcelSheetBtn").addEventListener("click", () => { sheet.style.display = "none"; });
    try {
      const nb = await (await fetch(`/api/neighborhood?lat=${lat}&lng=${lng}&radiusKm=10`)).json();
      if (seq !== parcelSheetSeq) return; // a newer parcel click already took over the sheet
      document.getElementById("neighborhoodSection").innerHTML = `
        <div class="section-title-row"><h3>Voisinage à risque (10 km)</h3></div>
        ${nb.alert ? `<p class="alert-description" style="color:#ef4444"><strong>⚠ ${nb.alert}</strong></p>` : ""}
        <p class="alert-description">${nb.sprayRiskCount} foyer(s) de pulvérisation à risque, ${nb.activeReportsNearby} signalement(s) au total, ${nb.apiariesWithin3km.length} rucher(s) à < 3 km, ${nb.livestockNearby.length} élevage(s) à < 10 km.</p>`;
    } catch { /* offline */ }
    try {
      const bm = await (await fetch(`/api/benchmark?lat=${lat}&lng=${lng}&radiusKm=10`)).json();
      if (seq !== parcelSheetSeq) return; // a newer parcel click already took over the sheet
      const aggr = Object.entries(bm.pressureByAggressor).map(([k, v]) => `<span class="stat-pill"><span class="stat-num">${v}</span> <span class="stat-label">${k}</span></span>`).join(" ");
      document.getElementById("benchmarkSection").innerHTML = `
        <div class="section-title-row"><h3>Benchmark de territoire (10 km)</h3></div>
        <div class="alert-stats-strip">${aggr || '<span class="stat-pill"><span class="stat-label">aucun signalement</span></span>'}</div>`;
    } catch { /* offline */ }
  }

  let parcelSheetSeq = 0; // sequence guard: drop sheet renders that arrive after a newer parcel click

  async function openParcelSheet(parcelId, liveParcel = null) {
    const seq = ++parcelSheetSeq;
    let sheet = document.getElementById("parcelSheet");
    if (!sheet) {
      sheet = document.createElement("aside");
      sheet.id = "parcelSheet";
      sheet.className = "sidebar parcel-sheet";
      sheet.style.display = "none";
      document.querySelector(".app-container").appendChild(sheet);
    }
    sheet.innerHTML = `<div class="section-title-row"><h3><i data-lucide="map"></i> Fiche d'identité de parcelle</h3><button class="close-modal-btn" id="closeParcelSheetBtn"><i data-lucide="x"></i></button></div><p>Chargement…</p>`;
    sheet.style.display = "block";
    if (window.lucide) lucide.createIcons();
    document.getElementById("closeParcelSheetBtn").addEventListener("click", () => { sheet.style.display = "none"; });

    try {
      const res = await fetch(`/api/parcels/${encodeURIComponent(parcelId)}`);
      if (seq !== parcelSheetSeq) return; // a newer parcel click already took over the sheet
      if (!res.ok) {
        // live RPG id not in the server store: build the fiche straight from ApiCarto props + live history
        if (liveParcel) { openLiveParcelSheet(parcelId, liveParcel, sheet, seq); return; }
        throw new Error("API");
      }
      const p = await res.json();
      let historyRows = (p.history || []).map(h => `<tr><td><strong>${h.year}</strong></td><td>${h.crop}</td><td>${h.yield || h.status || ""}</td></tr>`).join("");
      // live parcel (ilot id, no mock history): fetch real RPG multi-year history at the parcel center
      const hp = liveParcel && liveParcel.lat != null ? { lat: liveParcel.lat, lng: liveParcel.lng }
        : (p.coords && p.coords.length ? { lat: p.coords.reduce((a,c)=>a+c[0],0)/p.coords.length, lng: p.coords.reduce((a,c)=>a+c[1],0)/p.coords.length } : null);
      if (!historyRows && hp) {
        liveParcel = { ...(liveParcel || {}), lat: hp.lat, lng: hp.lng };
        try {
          const hist = await (await fetch(`/api/rpg/history?lat=${liveParcel.lat}&lng=${liveParcel.lng}`)).json();
          historyRows = (hist.years || []).map(y => `<tr><td><strong>${y.year}</strong></td><td>${cultureLabel(y.code_cultu)}</td><td>${y.surf_parc != null ? y.surf_parc + " ha" : ""}</td></tr>`).join("")
            || `<tr><td colspan="3">Aucune donnée RPG pour ce point sur ces millésimes.</td></tr>`;
        } catch { historyRows = `<tr><td colspan="3">Historique indisponible (hors ligne).</td></tr>`; }
      }
      if (!historyRows) historyRows = `<tr><td colspan="3">Aucun historique disponible.</td></tr>`;
      const reportsRows = (p.recentReports || []).map(r => `<tr><td>${new Date(r.observedAt).toLocaleDateString("fr-FR")}</td><td>${escapeHtml(r.bioaggressor)}</td><td><span class="badge-sev-${r.severity}">${r.severity}</span></td><td>${escapeHtml(r.reporter)}</td></tr>`).join("") || `<tr><td colspan="4">Aucun signalement communautaire sur cette parcelle.</td></tr>`;
      sheet.innerHTML = `
        <div class="section-title-row"><h3><i data-lucide="map"></i> Fiche d'identité</h3><button class="close-modal-btn" id="closeParcelSheetBtn"><i data-lucide="x"></i></button></div>
        <div class="alert-banner-card">
          <h2 class="alert-headline" style="font-size:1.1rem">${p.name}</h2>
          <p class="alert-description">${p.farm} (${p.region}) • ${p.areaHa} ha ${p.organicCertified ? '• <span class="badge-bio">BIO 🌿</span>' : ""}</p>
          <p class="alert-description"><strong>Culture en cours :</strong> ${p.currentCrop}${p.cropCode ? ` — <em title="Code RPG ${p.cropCode}">${cultureLabel(p.cropCode)}</em> <span class="badge-sev-low">${p.cropCode}</span>` : ""} ${p.variety ? `(variété ${p.variety})` : ""}</p>
          <p class="alert-description"><strong>Prix de référence du fermage :</strong> ${p.referenceLeasePriceEURperHa ? p.referenceLeasePriceEURperHa + " €/ha/an" : "donnée non disponible (source à brancher, plan §3.2 item 2)"}</p>
        </div>
        <section class="layers-manager-section">
          <div class="section-title-row"><h3>Historique d'assolement</h3></div>
          <table class="popup-history-table"><thead><tr><th>Année</th><th>Culture</th><th>Obs.</th></tr></thead><tbody>${historyRows}</tbody></table>
        </section>
        <section class="layers-manager-section">
          <div class="section-title-row"><h3>Signalements sur la parcelle (${(p.recentReports || []).length})</h3></div>
          <table class="popup-history-table"><thead><tr><th>Date</th><th>Bioagresseur</th><th>Sévérité</th><th>Observateur</th></tr></thead><tbody>${reportsRows}</tbody></table>
          <p class="alert-description" style="margin-top:8px;font-size:0.75rem">Source : ${p.source}</p>
        </section>
        <section class="layers-manager-section" id="neighborhoodSection"><div class="section-title-row"><h3>Voisinage à risque (10 km)</h3></div><p>Chargement…</p></section>
        <section class="layers-manager-section" id="benchmarkSection"><div class="section-title-row"><h3>Benchmark de territoire (10 km)</h3></div><p>Chargement…</p></section>`;
      if (window.lucide) lucide.createIcons();
      document.getElementById("closeParcelSheetBtn").addEventListener("click", () => { sheet.style.display = "none"; });

      // §3.2-3 voisinage à risque + §3.2-4 benchmark, around the parcel centroid
      const ring = p.coords || [];
      const cLat = ring.reduce((a, c) => a + c[0], 0) / (ring.length || 1);
      const cLng = ring.reduce((a, c) => a + c[1], 0) / (ring.length || 1);
      try {
        const nb = await (await fetch(`/api/neighborhood?lat=${cLat}&lng=${cLng}&radiusKm=10`)).json();
        const nbEl = document.getElementById("neighborhoodSection");
        nbEl.innerHTML = `
          <div class="section-title-row"><h3>Voisinage à risque (10 km)</h3></div>
          ${nb.alert ? `<p class="alert-description" style="color:#ef4444"><strong>⚠ ${nb.alert}</strong></p>` : ""}
          <p class="alert-description">${nb.sprayRiskCount} foyer(s) de pulvérisation à risque, ${nb.activeReportsNearby} signalement(s) au total, ${nb.apiariesWithin3km.length} rucher(s) à < 3 km, ${nb.livestockNearby.length} élevage(s) à < 10 km.</p>`;
      } catch { /* offline */ }
      try {
        const bm = await (await fetch(`/api/benchmark?lat=${cLat}&lng=${cLng}&radiusKm=10`)).json();
        const bmEl = document.getElementById("benchmarkSection");
        const aggr = Object.entries(bm.pressureByAggressor).map(([k, v]) => `<span class="stat-pill"><span class="stat-num">${v}</span> <span class="stat-label">${k}</span></span>`).join(" ");
        const yields = bm.yieldSamples.slice(0, 3).map(y => `<tr><td>${y.year}</td><td>${y.crop}</td><td>${y.value} ${y.unit}</td></tr>`).join("");
        bmEl.innerHTML = `
          <div class="section-title-row"><h3>Benchmark de territoire (10 km)</h3></div>
          <div class="alert-stats-strip">${aggr || '<span class="stat-pill"><span class="stat-label">aucun signalement</span></span>'}</div>
          ${yields ? `<table class="popup-history-table" style="margin-top:8px"><thead><tr><th>Année</th><th>Culture</th><th>Rendement</th></tr></thead><tbody>${yields}</tbody></table>` : ""}
          <p class="alert-description" style="margin-top:6px">Rendements moyens : ${Object.entries(bm.avgYieldByUnit).map(([u, v]) => `${v} ${u}`).join(", ") || "n.d."}</p>`;
      } catch { /* offline */ }
    } catch {
      // static/offline mode or live ilot: fall back to mock data or the ApiCarto properties
      let p = (typeof CROP_PARCELS !== "undefined" ? CROP_PARCELS : []).find(x => x.id === parcelId);
      if (!p && liveParcel) {
        p = { id: parcelId, name: liveParcel.name, farm: "Exploitation (RPG)", region: "—", areaHa: liveParcel.props.surf_parc || liveParcel.props.surf_ilot || null, currentCrop: cultureLabel(liveParcel.props.code_cultu || liveParcel.props.code_culture), variety: "", cropCode: liveParcel.props.code_cultu || "", history: [] };
      }
      if (p) {
        const historyRows = (p.history || []).map(h => `<tr><td><strong>${h.year}</strong></td><td>${h.crop}</td><td>${h.yield || h.status || ""}</td></tr>`).join("");
        sheet.innerHTML = `
          <div class="section-title-row"><h3><i data-lucide="map"></i> Fiche d'identité</h3><button class="close-modal-btn" id="closeParcelSheetBtn"><i data-lucide="x"></i></button></div>
          <div class="alert-banner-card">
            <h2 class="alert-headline" style="font-size:1.1rem">${p.name}</h2>
            <p class="alert-description">${p.farm} (${p.region}) • ${p.areaHa} ha</p>
            <p class="alert-description"><strong>Culture en cours :</strong> ${p.currentCrop} ${p.variety ? `— <em>${p.variety}</em>` : ""}</p>
          </div>
          <section class="layers-manager-section"><div class="section-title-row"><h3>Historique d'assolement (mode hors ligne / îlot live)</h3></div>
          <table class="popup-history-table"><thead><tr><th>Année</th><th>Culture</th><th>Obs.</th></tr></thead><tbody>${historyRows}</tbody></table></section>`;
        if (window.lucide) lucide.createIcons();
        document.getElementById("closeParcelSheetBtn").addEventListener("click", () => { sheet.style.display = "none"; });
      }
    }
  }

  // Mock parcels = OFFLINE fallback only (shown when the live RPG endpoint is unreachable).
  function renderMockParcels() {
    if (!state.layers.crop) return;
    CROP_PARCELS.forEach(parcel => {
      const polygon = L.polygon(parcel.coords, {
        color: "#3b82f6",
        weight: 2,
        fillColor: "#3b82f6",
        fillOpacity: 0.28,
        dashArray: "4, 4"
      });

      let historyHtml = parcel.history.map(h => `
        <tr>
          <td><strong>${h.year}</strong></td>
          <td>${h.crop}</td>
          <td>${h.yield || h.status}</td>
        </tr>
      `).join("");

      polygon.on("click", () => openParcelSheet(parcel.id));

      polygon.bindPopup(`
        <div class="map-popup map-popup-lg">
          <div class="popup-tag crop-tag">PARCELLE AGRICOLE RPG • IGN / ASP</div>
          <h4>${parcel.name}</h4>
          <div class="popup-sub">${parcel.farm} (${parcel.region}) • Surface: <strong>${parcel.areaHa} ha</strong> ${parcel.organicCertified ? '<span class="badge-bio">BIO 🌿</span>' : ''}</div>
          
          <div class="popup-current-crop">
            <strong>Culture en cours (2026) :</strong> ${parcel.currentCrop}
            <div class="crop-variety">Variété officielle : <em>${parcel.variety}</em> (Code: ${parcel.cropCode})</div>
          </div>

          <div class="history-table-wrap">
            <div class="table-title">Historique d'assolement & rotation :</div>
            <table class="popup-history-table">
              <thead><tr><th>Année</th><th>Culture</th><th>Observation</th></tr></thead>
              <tbody>${historyHtml}</tbody>
            </table>
          </div>
        </div>
      `);

      cropLayerGroup.addLayer(polygon);
    });
  }

  // Live RPG parcels from ApiCarto (through the server proxy), debounced on map move.
  // Falls back to the bundled mock parcels when offline/static.
  let liveParcelsLayer = null;
  let rpgDebounce = null;
  let rpgSeq = 0; // sequence guard: drop live responses that arrive after a newer render
  async function loadLiveRpgParcels() {
    if (!state.layers.crop) return;
    const seq = ++rpgSeq;
    const b = map.getBounds();
    const bbox = `${b.getWest().toFixed(4)},${b.getSouth().toFixed(4)},${b.getEast().toFixed(4)},${b.getNorth().toFixed(4)}`;
    try {
      const res = await fetch(`/api/rpg/parcels?bbox=${bbox}&_limit=1000`);
      if (!res.ok) throw new Error("api");
      if (seq !== rpgSeq) return; // a newer render already replaced this viewport: drop the stale response
      const data = await res.json();
      const feats = (data.features || []).slice(0, 1000); // ApiCarto caps at 1000 anyway
      if (liveParcelsLayer) cropLayerGroup.removeLayer(liveParcelsLayer);
      liveParcelsLayer = L.geoJSON(feats, {
        style: { color: "#f59e0b", weight: 1.5, fillColor: "#f59e0b", fillOpacity: 0.18 },
        onEachFeature: (feature, layer) => {
          const p = feature.properties || {};
          const ilotId = p.id_parcel || p.id_ilot || feature.id;
          layer.bindPopup(`<div class="map-popup"><div class="popup-tag crop-tag">PARCELLE RPG 2024 (donnée live IGN/ASP)</div><h4>Parcelle ${ilotId}</h4><div class="popup-sub">${cultureLabel(p.code_cultu)} <span class="badge-sev-low">${p.code_cultu || "?"}</span> • ${p.surf_parc ? p.surf_parc.toFixed(1) + " ha" : ""}</div></div>`);
          layer.on("click", () => {
            const c = layer.getBounds().getCenter();
            openParcelSheet(ilotId, { name: `Parcelle RPG ${ilotId}`, props: p, lat: c.lat, lng: c.lng });
          });
        }
      });
      cropLayerGroup.addLayer(liveParcelsLayer);
    } catch {
      // offline/static mode: show the bundled mock parcels instead
      if (seq !== rpgSeq) return; // a newer render is in flight: do not fall back over it
      renderMockParcels();
    }
  }

  map.on("moveend", () => {
    if (!state.layers.crop) return;
    if (map.getZoom() < 10) return; // overview below z10 uses the WMS raster
    clearTimeout(rpgDebounce);
    rpgDebounce = setTimeout(loadLiveRpgParcels, 600);
  });

  function renderCropLayer() {
    cropLayerGroup.clearLayers();
    if (!state.layers.crop) return;

    // 1. Add official IGN nationwide WMS layer (displays all agricultural parcels in France when zoomed in)
    cropLayerGroup.addLayer(nationalRpgWmsLayer);
    if (map.getZoom() >= 10) loadLiveRpgParcels();

    // 2. Add detailed interactive parcels with complete rotation history
    // 2. Live RPG parcelles load at zoom >= 10 (loadLiveRpgParcels); below that the
    //    nationwide WMS raster covers the overview. Mock parcels are an offline
    //    fallback only (renderMockParcels, called from loadLiveRpgParcels' catch).
  }

  // LAYER 4: Soil Water Status & Moisture Stations (Open-Meteo / Hub'Eau)
  let waterSeq = 0; // sequence guard: drop live enrichments that arrive after a newer render
  function renderWaterLayer() {
    waterLayerGroup.clearLayers();
    if (!state.layers.water) return;

    // NB: top-level `const` in mock-parcels.js does NOT attach to window — guard with typeof, not window.X
    if (typeof SOIL_WATER_STATIONS !== "undefined") {
      // Work on a copy: live enrichment must not mutate the shared seed data
      // (statusLabel used to accumulate " (live)" on every render).
      const stations = SOIL_WATER_STATIONS.map(st => ({ ...st }));
      // enrich with live Open-Meteo soil data per station (best effort, parallel, capped)
      const seq = ++waterSeq;
      Promise.all(stations.slice(0, 12).map(st =>
        Services.fetchLiveSoilWaterStatus(st.lat, st.lng)
          .then(live => {
            if (live && live.available) {
              st.surfaceMoisture = live.surfaceMoisturePct ?? st.surfaceMoisture;
              st.rootMoisture = live.rootMoisturePct ?? st.rootMoisture;
              st.soilTemp = live.soilTemp ?? st.soilTemp;
              st.status = live.statusCode || st.status; // badge color follows the live status
              st.statusLabel = live.statusLabel || st.statusLabel;
              st.isLive = true;
            }
          })
          .catch(() => {})
      )).then(() => { if (seq === waterSeq && state.layers.water) drawWaterStations(stations); });
      drawWaterStations(stations);
      return;
    }
  }

  function drawWaterStations(stations) {
    waterLayerGroup.clearLayers();
    {
      {
        stations.forEach(station => {
        let badgeColor = "#10b981";
        if (station.status === "drought") badgeColor = "#ef4444";
        else if (station.status === "deficit") badgeColor = "#f59e0b";
        else if (station.status === "saturated") badgeColor = "#3b82f6";

        const icon = L.divIcon({
          className: 'custom-div-icon',
          html: `<div class="water-station-marker" style="border-color:${badgeColor}; box-shadow:0 0 10px ${badgeColor}66;">💧</div>`,
          iconSize: [32, 32],
          iconAnchor: [16, 16]
        });

        const marker = L.marker([station.lat, station.lng], { icon: icon });

        marker.bindPopup(`
          <div class="map-popup">
            <div class="popup-tag" style="background:${badgeColor}22; color:${badgeColor}; border:1px solid ${badgeColor}44;">
              STATUT HYDRIQUE DES SOLS • OPEN-METEO
            </div>
            <h4>${escapeHtml(station.name)}</h4>
            <div style="margin: 6px 0; font-size: 0.8rem; font-weight:700; color:${badgeColor};">
              ● ${escapeHtml(station.statusLabel)}${station.isLive ? " (live)" : ""}
            </div>
            <div class="popup-metrics" style="grid-template-columns: 1fr 1fr; gap:6px; margin: 8px 0;">
              <div style="background:rgba(15,23,42,0.6); padding:6px 8px; border-radius:4px;">
                <span style="font-size:0.7rem; color:#94a3b8;">Surface (0-3cm):</span><br>
                <strong style="color:#38bdf8; font-size:0.95rem;">${station.surfaceMoisture}%</strong>
              </div>
              <div style="background:rgba(15,23,42,0.6); padding:6px 8px; border-radius:4px;">
                <span style="font-size:0.7rem; color:#94a3b8;">Racines (15-30cm):</span><br>
                <strong style="color:#38bdf8; font-size:0.95rem;">${station.rootMoisture}%</strong>
              </div>
            </div>
            <div style="font-size:0.75rem; color:#cbd5e1; margin-top:6px;">
              <strong>Température sol :</strong> ${station.soilTemp}°C • Bilan hydrique calculé en continu
            </div>
          </div>
        `);

        waterLayerGroup.addLayer(marker);
      });
      }
    }
  }

  // LAYER 4b: Groundwater piezometers (Hub'Eau / BRGM / ADES, live only — zero synthetic data)
  let nappeDebounce = null;
  let nappeSeq = 0;
  const NAPPE_STATION_CAP = 250;
  const NAPPE_ENRICH_CAP = 60;
  const nappeMarkers = new Map();

  async function renderNappeLayer() {
    nappeLayerGroup.clearLayers();
    nappeMarkers.clear();
    if (!state.layers.nappe) return;
    const seq = ++nappeSeq;
    const stations = await Services.fetchNappesStations(map.getBounds(), NAPPE_STATION_CAP);
    if (seq !== nappeSeq || !state.layers.nappe) return;
    drawNappeStations(stations);
    Promise.all(stations.slice(0, NAPPE_ENRICH_CAP).map(st =>
      Services.fetchNappeChronique(st.codeBss, 24).then(rows => {
        if (seq !== nappeSeq) return;
        st.monthly = Services.buildMonthlySeries(rows);
        st.niveauClass = Services.classifyNappeNiveau(st.monthly);
        st.lastMeasure = st.monthly[0] || null;
        updateNappeMarker(st);
      }).catch(() => {})
    ));
  }

  function nappeIcon(cls) {
    const color = cls && cls.color ? cls.color : "#9ca3af";
    const arrow = cls && cls.trendArrow ? `<span class="nappe-trend" style="color:${color}">${cls.trendArrow}</span>` : "";
    return L.divIcon({
      className: "custom-div-icon",
      html: `<div class="nappe-marker" style="border-color:${color}; box-shadow:0 0 10px ${color}66;">${arrow}</div>`,
      iconSize: [30, 30],
      iconAnchor: [15, 15]
    });
  }

  function nappeSparkline(monthly) {
    if (!monthly || monthly.length < 2) return "";
    const vals = monthly.slice().reverse().map(m => m.niveau);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const w = 230, h = 46, pad = 5;
    const range = (max - min) || 1;
    const step = (w - 2 * pad) / (vals.length - 1);
    const pts = vals.map((v, i) => `${(pad + i * step).toFixed(1)},${(h - pad - ((v - min) / range) * (h - 2 * pad)).toFixed(1)}`).join(" ");
    return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-width:240px;height:46px;background:rgba(15,23,42,0.6);border-radius:6px;margin-top:8px;"><polyline points="${pts}" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linejoin="round"/></svg>`;
  }

  function nappePopupHtml(st) {
    const cls = st.niveauClass;
    const color = cls && cls.color ? cls.color : "#9ca3af";
    const badge = cls && cls.level > 0
      ? `<div style="margin:6px 0;font-size:0.8rem;font-weight:700;color:${color};">● ${cls.label}${cls.trendArrow ? ` <span style="font-size:0.72rem;">(${cls.trendLabel} ${cls.trendArrow})</span>` : ""}</div>`
      : `<div style="margin:6px 0;font-size:0.8rem;font-weight:700;color:${color};">● ${cls ? cls.label : "Niveau en cours de chargement…"}</div>`;
    const last = st.lastMeasure;
    return `
      <div class="map-popup">
        <div class="popup-tag" style="background:${color}22; color:${color}; border:1px solid ${color}44;">
          NAPPE PHRÉATIQUE • HUB'EAU / BRGM (ADES) — LICENCE OUVERTE 2.0
        </div>
        <h4>${escapeHtml(st.name)}</h4>
        <div class="popup-sub">${st.commune ? `${escapeHtml(st.commune)}${st.departement ? ` (${escapeHtml(st.departement)})` : ""}` : ""}${st.aquifer ? ` • Aquifère : ${escapeHtml(st.aquifer)}` : ""}</div>
        ${badge}
        <div class="popup-metrics" style="grid-template-columns: 1fr 1fr; gap:6px; margin: 8px 0;">
          <div style="background:rgba(15,23,42,0.6); padding:6px 8px; border-radius:4px;">
            <span style="font-size:0.7rem; color:#94a3b8;">Dernier niveau (m NGF):</span><br>
            <strong style="color:#38bdf8; font-size:0.95rem;">${last ? last.niveau.toFixed(2) : "—"}${last ? ` <span style="font-size:0.7rem;color:#94a3b8">${escapeHtml(last.month)}</span>` : ""}</strong>
          </div>
          <div style="background:rgba(15,23,42,0.6); padding:6px 8px; border-radius:4px;">
            <span style="font-size:0.7rem; color:#94a3b8;">Profondeur / Altitude:</span><br>
            <strong style="color:#cbd5e1; font-size:0.9rem;">${st.profondeur != null ? `${escapeHtml(st.profondeur)} m` : "—"}${st.altitude != null ? ` • ${escapeHtml(st.altitude)} m NGF` : ""}</strong>
          </div>
        </div>
        ${nappeSparkline(st.monthly)}
        <div style="font-size:0.72rem; color:#94a3b8; margin-top:6px;">
          Code BSS : <code>${escapeHtml(st.codeBss)}</code>${st.nbMesures != null ? ` • ${escapeHtml(st.nbMesures)} mesures` : ""}${st.dateFinMesure ? ` • à jour au ${escapeHtml(st.dateFinMesure)}` : ""} •
          <a href="https://ades.eaufrance.fr/Fiche/PtEau?CodeSandre=${encodeURIComponent(st.codeBss)}" target="_blank" rel="noopener" style="color:#38bdf8;">Fiche ADES</a>
        </div>
      </div>
    `;
  }

  function drawNappeStations(stations) {
    nappeLayerGroup.clearLayers();
    nappeMarkers.clear();
    stations.forEach(st => {
      const marker = L.marker([st.lat, st.lng], { icon: nappeIcon(st.niveauClass) });
      marker.bindPopup(() => nappePopupHtml(st));
      nappeLayerGroup.addLayer(marker);
      nappeMarkers.set(st.codeBss, { marker, station: st });
    });
  }

  function updateNappeMarker(st) {
    const entry = nappeMarkers.get(st.codeBss);
    if (!entry) return;
    entry.marker.setIcon(nappeIcon(st.niveauClass));
    entry.marker.setPopupContent(nappePopupHtml(st));
  }

  // LAYER 5: Disease & Pest Outbreaks (The Crowdsourced Alert Engine)
  function renderDiseaseLayer(summary) {
    diseaseLayerGroup.clearLayers();
    if (!state.layers.disease) return;

    summary.allReports.forEach(report => {
      const photoUrl = safePhotoUrl(report.photoUrl);
      // Filter checkboxes
      if (report.disease === 'mildew' && !state.diseaseFilter.mildew) return;
      if (report.disease === 'rust' && !state.diseaseFilter.rust) return;
      if (report.disease !== 'mildew' && report.disease !== 'rust' && !state.diseaseFilter.pests) return;

      let markerColor = "#ef4444";
      let iconSymbol = "🍄";
      if (report.disease === "rust") {
        markerColor = "#f59e0b";
        iconSymbol = "🍂";
      } else if (report.disease !== "mildew") {
        markerColor = "#a855f7";
        iconSymbol = "🪲";
      }

      const isInside = report.isWithinRadius;
      const pulseClass = isInside && report.severity === 'high' ? 'pulse-danger' : '';

      const customIcon = L.divIcon({
        className: 'custom-div-icon',
        html: `
          <div class="outbreak-marker ${pulseClass}" style="background-color: ${markerColor};">
            <span>${iconSymbol}</span>
          </div>
        `,
        iconSize: [28, 28],
        iconAnchor: [14, 14]
      });

      const marker = L.marker([report.lat, report.lng], { icon: customIcon });

      marker.bindPopup(`
        <div class="map-popup">
          <div class="popup-tag danger-tag">SIGNALEMENT CITOYEN • OPEN DATA PARTICIPATIF</div>
          <h4>${escapeHtml(report.diseaseName)}</h4>
          <div class="popup-distance-badge">
            <i data-lucide="navigation"></i> À ${report.calculatedDistanceKm} km de votre zone
          </div>
          <div class="popup-metrics">
            <div><strong>Culture affectée :</strong> ${escapeHtml(report.crop)}</div>
            <div><strong>Sévérité :</strong> <span class="badge-sev-${report.severity}">${report.severity.toUpperCase()}</span></div>
            <div><strong>Observateur :</strong> ${escapeHtml(report.reporter)}</div>
            <div><strong>Date :</strong> ${escapeHtml(report.date)}</div>
            <div><strong>Modération :</strong> ${REPORT_STATUS_BADGE[report.status] || REPORT_STATUS_BADGE.pending_moderation}</div>
          </div>
          ${photoUrl ? `<div style="margin-top:6px"><img src="${photoUrl}" alt="photo du signalement" style="max-width:220px; border-radius:6px; border:1px solid #334155" /></div>` : ""}
          <div class="popup-notes">"${escapeHtml(report.notes)}"</div>
        </div>
      `);

      diseaseLayerGroup.addLayer(marker);
    });

    if (window.lucide) lucide.createIcons();
  }

  // 4. UPDATE SIDEBAR UI & RECENT REPORTS FEED
  function updateAlertUI(summary) {
    // Update Headline
    const headlineEl = document.getElementById("mainAlertHeadline");
    if (headlineEl) headlineEl.innerHTML = summary.headline;

    // Update Counts
    const mildewEl = document.getElementById("activeMildewCount");
    const rustEl = document.getElementById("activeRustCount");
    const pestEl = document.getElementById("activePestCount");
    if (mildewEl) mildewEl.textContent = summary.mildewCount;
    if (rustEl) rustEl.textContent = summary.rustCount;
    if (pestEl) pestEl.textContent = summary.pestCount;

    // Render surveillance radius circle on map
    renderRadiusCircle(summary);

    // Fetch live agro-weather risk for this center (Open-Meteo API)
    Services.fetchLiveAgroWeather(summary.centerLat, summary.centerLng).then(weather => {
      const detailsEl = document.getElementById("mainAlertDetails");
      if (detailsEl) {
        detailsEl.innerHTML = `
          <strong>Météo agricole en direct :</strong> ${weather.temperature}°C • Humidité: <strong>${weather.humidity}%</strong> • Pluie: ${weather.rain}mm.<br>
          <span style="color: ${weather.riskColor}; font-weight: 600;">⚠️ Risque bioclimatique d'infection : ${weather.riskLevel}</span> — ${weather.riskDetail}
        `;
      }
    });

    // Re-render disease markers with distance context
    renderDiseaseLayer(summary);

    // Populate recent reports stream
    const feedContainer = document.getElementById("reportsFeedContainer");
    if (feedContainer) {
      feedContainer.innerHTML = "";
      const recentList = summary.allReports.slice(0, 8);
      recentList.forEach(item => {
        let icon = "🍄";
        if (item.disease === 'rust') icon = "🍂";
        else if (item.disease !== 'mildew') icon = "🪲";

        const div = document.createElement("div");
        div.className = "feed-item";
        div.innerHTML = `
          <div class="feed-item-header">
            <span class="feed-item-disease">${icon} ${escapeHtml(item.diseaseName.split('(')[0])}</span>
            <span class="feed-item-time">${escapeHtml(item.date)}</span>
          </div>
          <div class="feed-item-meta">
            ${escapeHtml(item.crop)} • <strong>${item.calculatedDistanceKm} km</strong>
          </div>
        `;
        div.addEventListener("click", () => {
          map.flyTo([item.lat, item.lng], 14, { duration: 1.2 });
        });
        feedContainer.appendChild(div);
      });
    }
  }

  // Subscribe to Outbreak Engine updates
  outbreakEngine.subscribe(summary => updateAlertUI(summary));

  // 5. SOIL INSPECTOR TOOL (Live query ISRIC SoilGrids REST API)
  const soilInspectorPanel = document.getElementById("soilInspectorPanel");
  const inspectModeToggleBtn = document.getElementById("liveInspectSoilToggle");
  const inspectModeLabel = document.getElementById("inspectModeLabel");
  const soilOutsideFranceBanner = document.getElementById("soilOutsideFranceBanner");

  /**
   * Updates soil inspector button availability based on map center position.
   * The full soil inspector (INRAE/BRGM data) is only available inside France.
   */
  function setInspectMode(on) {
    state.inspectMode = on;
    inspectModeToggleBtn.classList.toggle("active", on);
    inspectModeLabel.textContent = on
      ? "Sondeur de Sol : ACTIF (Cliquez sur la carte)"
      : "Sondeur de Sol : OFF";
    if (!on) soilInspectorPanel.classList.add("hidden");
  }

  function updateSoilInspectorAvailability(lat, lng) {
    const inside = Services.isInsideFrance(lat, lng);
    state.isInsideFrance = inside;

    if (!inside) {
      // Disable the toggle button and deactivate inspect mode if active
      inspectModeToggleBtn.classList.add("soil-btn-disabled");
      inspectModeToggleBtn.setAttribute("title", "Sondeur de sol disponible uniquement sur le territoire fran\u00e7ais");
      if (state.inspectMode) setInspectMode(false);
      inspectModeLabel.textContent = "Sondeur de Sol : Hors France";
      if (soilOutsideFranceBanner) soilOutsideFranceBanner.classList.remove("hidden");
    } else {
      inspectModeToggleBtn.classList.remove("soil-btn-disabled");
      inspectModeToggleBtn.setAttribute("title", "Cliquer sur la carte pour sonder le sol via SoilGrids API");
      if (!state.inspectMode) {
        inspectModeLabel.textContent = "Sondeur de Sol : OFF";
      }
      if (soilOutsideFranceBanner) soilOutsideFranceBanner.classList.add("hidden");
    }
  }

  inspectModeToggleBtn.addEventListener("click", () => {
    // Block activation outside France
    if (!state.isInsideFrance) {
      showToast("\u26a0\ufe0f Le Sondeur de Sol est disponible uniquement sur le territoire fran\u00e7ais m\u00e9tropolitain (donn\u00e9es INRAE / BRGM).", "warning");
      return;
    }
    setInspectMode(!state.inspectMode);
    if (state.inspectMode) {
      showToast("Mode Sondeur ACTIF : Cliquez n'importe o\u00f9 sur la carte pour interroger l'API SoilGrids.", "info");
    }
  });

  document.getElementById("closeInspectorBtn").addEventListener("click", () => {
    soilInspectorPanel.classList.add("hidden");
  });

  // Exactly one inspector view is visible at any time: "loading" | "content" | "nodata" | "outside"
  function showInspectorView(view) {
    ["inspectorLoadingState", "inspectorContentState", "inspectorNoDataState"].forEach(id => {
      document.getElementById(id).classList.add("hidden");
    });
    if (view === "loading") document.getElementById("inspectorLoadingState").classList.remove("hidden");
    else if (view === "content") document.getElementById("inspectorContentState").classList.remove("hidden");
    else if (view === "nodata") document.getElementById("inspectorNoDataState").classList.remove("hidden");
    if (soilOutsideFranceBanner) soilOutsideFranceBanner.classList.toggle("hidden", view !== "outside");
  }

  // "nodata" has two variants: ocean coordinates vs. land without certified soil data
  function showInspectorNoData(variant, reason) {
    const cfg = variant === "ocean"
      ? {
          iconWrapClass: "nodata-icon-wrap ocean",
          badgeClass: "soil-source-badge ocean",
          badgeText: "🌊 Milieu marin / Océan",
          title: "Zone maritime non couverte",
          desc: "Le point sélectionné se situe en mer ou dans l'océan. Le sondeur pédologique ne s'applique qu'aux terres émergées et sols agricoles répertoriés.",
          hint: "Naviguez vers une terre émergée ou une parcelle agricole pour utiliser le sondeur de sol.",
          icon: "waves"
        }
      : {
          iconWrapClass: "nodata-icon-wrap nodata",
          badgeClass: "soil-source-badge nodata",
          badgeText: "🚫 Données inconnues",
          title: "Mesures non disponibles",
          desc: reason || "Données de sol non répertoriées pour ce point précis (plan d'eau, surface rocheuse ou absence de relevés). Le sondeur ne restitue que les mesures certifiées.",
          hint: "Sélectionnez une autre parcelle ou terre agricole pour interroger l'API ISRIC.",
          icon: "alert-circle"
        };
    const iconWrap = document.getElementById("inspectorNoDataIconWrap");
    const badge = document.getElementById("inspectorNoDataBadge");
    const title = document.getElementById("inspectorNoDataTitle");
    const desc = document.getElementById("inspectorNoDataDesc");
    const hint = document.getElementById("inspectorNoDataHint");
    const icon = document.getElementById("inspectorNoDataIcon");
    if (iconWrap) iconWrap.className = cfg.iconWrapClass;
    if (badge) {
      badge.className = cfg.badgeClass;
      badge.textContent = cfg.badgeText;
    }
    if (title) title.textContent = cfg.title;
    if (desc) desc.textContent = cfg.desc;
    if (hint) hint.textContent = cfg.hint;
    if (icon) icon.setAttribute("data-lucide", cfg.icon);
    if (window.lucide) lucide.createIcons();
    showInspectorView("nodata");
  }

  // Map Click Listener
  let soilSeq = 0; // sequence guard: drop soil responses that arrive after a newer click
  map.on("click", async (e) => {
    const { lat, lng } = e.latlng;

    if (state.inspectMode) {
      const seq = ++soilSeq;
      soilInspectorPanel.classList.remove("hidden");
      document.getElementById("inspectorCoordsLabel").textContent = `Lat: ${lat.toFixed(4)}, Lon: ${lng.toFixed(4)}`;

      // 1. Guardrail against Ocean / Sea coordinates
      if (Services.isMaritimeOrOcean(lat, lng)) {
        showInspectorNoData("ocean");
        showToast("🌊 Océan / Mer : aucune donnée de sol n'existe en milieu marin.", "warning");
        return;
      }

      // 2. Guardrail: Check European terrestrial territory
      if (!Services.isInsideEurope(lat, lng)) {
        showInspectorView("outside");
        showToast("⚠️ Le sondeur pédologique et hydrique est actif sur les terres européennes.", "warning");
        return;
      }

      // 3. Location is on land: prepare UI & query live service
      showInspectorView("loading");

      // Query live API service (ISRIC SoilGrids + Open-Meteo soil moisture)
      const soilData = await Services.querySoilProperties(lat, lng);

      if (seq !== soilSeq || !state.inspectMode) return; // a newer click or mode exit owns the panel now

      // 4. Guardrail: ensure data is KNOWN!
      if (!soilData || !soilData.hasData) {
        showInspectorNoData("nodata", soilData?.reason);
        showToast("⚠️ Données de sol inconnues pour ces coordonnées.", "warning");
        return;
      }

      // 5. Data is known: populate verified measurements
      showInspectorView("content");

      // Show source badge with country context
      const sourceBadgeEl = document.getElementById("soilSourceBadge");
      if (sourceBadgeEl) {
        const countryLabel = soilData.countryCode ? `${soilData.countryCode}` : 'Europe';
        sourceBadgeEl.textContent = `🟢 ISRIC SoilGrids 2.0 & Open-Meteo (${countryLabel})`;
        sourceBadgeEl.className = "soil-source-badge live";
      }

      // Populate UI with verified soil data
      document.getElementById("soilPhVal").textContent = soilData.ph !== null ? soilData.ph : "--";
      document.getElementById("soilPhStatus").textContent = soilData.ph !== null ? (soilData.ph < 6.5 ? "Acide" : (soilData.ph > 7.5 ? "Calcaire" : "Neutre")) : "Non mesuré";
      document.getElementById("soilTextureVal").textContent = soilData.textureClass;
      document.getElementById("soilTextureDetail").textContent = soilData.textureAdvice;
      document.getElementById("soilDrainageVal").textContent = soilData.drainageClass;
      document.getElementById("soilDrainageDetail").textContent = soilData.drainageDesc;

      const granuloBox = document.getElementById("soilGranuloBox");
      if (soilData.hasSoilTexture) {
        if (granuloBox) granuloBox.style.display = "block";
        document.getElementById("clayPct").textContent = `${soilData.clayPct}%`;
        document.getElementById("siltPct").textContent = `${soilData.siltPct}%`;
        document.getElementById("sandPct").textContent = `${soilData.sandPct}%`;

        document.getElementById("clayBar").style.width = `${soilData.clayPct}%`;
        document.getElementById("siltBar").style.width = `${soilData.siltPct}%`;
        document.getElementById("sandBar").style.width = `${soilData.sandPct}%`;
      } else {
        if (granuloBox) granuloBox.style.display = "none";
      }

      // Populate Live Water Status Section
      if (soilData.waterStatus) {
        const ws = soilData.waterStatus;
        const sVal = document.getElementById("soilWaterSurfaceVal");
        const rVal = document.getElementById("soilWaterRootVal");
        const tVal = document.getElementById("soilTempVal");
        const wBadge = document.getElementById("soilWaterStatusBadge");
        const wBar = document.getElementById("soilWaterBar");
        const wDiag = document.getElementById("soilWaterDiagText");

        if (sVal) sVal.textContent = `${ws.surfaceMoisturePct}%`;
        if (rVal) rVal.textContent = `${ws.rootMoisturePct}%`;
        if (tVal) tVal.textContent = `${ws.soilTemp}°C`;
        if (wBadge) {
          wBadge.className = `soil-water-badge ${ws.statusBadgeClass}`;
          wBadge.textContent = `💧 ${ws.statusLabel}`;
        }
        if (wBar) {
          wBar.style.width = `${ws.barWidth}%`;
          wBar.style.background = `linear-gradient(90deg, ${ws.statusColor}, #0284c7)`;
        }
        if (wDiag) wDiag.textContent = ws.diagnostic;
      }

      document.getElementById("soilRecText").textContent = soilData.recommendation;

      if (window.lucide) lucide.createIcons();
      showToast(`Sol analysé : ${soilData.textureClass} • Statut hydrique : ${soilData.waterStatus?.statusLabel || 'Mesuré'}`, "success");
    }
  });

  // 6. SEARCH BAR (IGN Geocodage API)
  const searchInput = document.getElementById("communeSearchInput");
  const searchDropdown = document.getElementById("searchResultsDropdown");
  const clearSearchBtn = document.getElementById("clearSearchBtn");

  let searchDebounce = null;
  searchInput.addEventListener("input", (e) => {
    const val = e.target.value.trim();
    clearTimeout(searchDebounce);
    if (val.length < 2) {
      searchDropdown.classList.add("hidden");
      return;
    }

    searchDebounce = setTimeout(async () => {
      const results = await Services.searchCommune(val);
      if (results.length === 0) {
        searchDropdown.classList.add("hidden");
        return;
      }

      searchDropdown.innerHTML = "";
      results.forEach(res => {
        const item = document.createElement("div");
        item.className = "search-dropdown-item";
        item.innerHTML = `<i data-lucide="map-pin"></i> <span><strong>${escapeHtml(res.label)}</strong> <small style="color:#94a3b8">(${escapeHtml(res.context)})</small></span>`;
        item.addEventListener("click", () => {
          map.flyTo([res.lat, res.lng], 13, { duration: 1.5 });
          outbreakEngine.setCenter(res.lat, res.lng);
          searchDropdown.classList.add("hidden");
          searchInput.value = res.label;
          showToast(`Carte centrée sur ${res.label}. Rayon de veille recalculé.`, "success");
        });
        searchDropdown.appendChild(item);
      });
      searchDropdown.classList.remove("hidden");
      if (window.lucide) lucide.createIcons();
    }, 250);
  });

  clearSearchBtn.addEventListener("click", () => {
    searchInput.value = "";
    searchDropdown.classList.add("hidden");
  });

  // Automatically recalculate vigilance proximity & reload live GBIF biodiversity when user pans map
  let mapMoveTimeout = null;
  map.on("moveend", () => {
    clearTimeout(mapMoveTimeout);
    mapMoveTimeout = setTimeout(() => {
      const c = map.getCenter();
      outbreakEngine.setCenter(c.lat, c.lng);
      // Check if map center is still inside France for soil inspector
      updateSoilInspectorAvailability(c.lat, c.lng);
      if (state.layers.bio) {
        renderBiodiversityLayer();
      }
    }, 350);
    // Reload community vigilance reports for the new viewport (debounced separately)
    clearTimeout(reportsDebounce);
    reportsDebounce = setTimeout(loadReportsFromApi, 500);
    // Reload live groundwater piezometers for the new viewport (debounced separately)
    clearTimeout(nappeDebounce);
    nappeDebounce = setTimeout(() => {
      if (state.layers.nappe) renderNappeLayer();
    }, 600);
  });

  // 7. RADIUS SLIDER EVENT
  const radiusSlider = document.getElementById("alertRadiusSlider");
  const radiusLabel = document.getElementById("radiusValueLabel");

  radiusSlider.addEventListener("input", (e) => {
    const r = parseInt(e.target.value, 10);
    radiusLabel.textContent = `${r} km`;
    outbreakEngine.setRadius(r);
  });

  // 8. LAYER TOGGLES & RADIO CONTROLS
  document.getElementById("toggleBioLayer").addEventListener("change", (e) => {
    state.layers.bio = e.target.checked;
    renderBiodiversityLayer();
  });
  document.getElementById("toggleCropLayer").addEventListener("change", (e) => {
    state.layers.crop = e.target.checked;
    renderCropLayer();
  });
  const toggleWater = document.getElementById("toggleWaterLayer");
  if (toggleWater) toggleWater.addEventListener("change", (e) => {
    state.layers.water = e.target.checked;
    renderWaterLayer();
  });
  const toggleNappe = document.getElementById("toggleNappeLayer");
  if (toggleNappe) toggleNappe.addEventListener("change", (e) => {
    state.layers.nappe = e.target.checked;
    renderNappeLayer();
  });
  document.getElementById("toggleDiseaseLayer").addEventListener("change", (e) => {
    state.layers.disease = e.target.checked;
    outbreakEngine.notify();
  });

  document.querySelectorAll('[data-bio-filter]').forEach(btn => {
    btn.addEventListener("click", (e) => {
      document.querySelectorAll('[data-bio-filter]').forEach(b => b.classList.remove('active'));
      e.target.classList.add('active');
      state.bioFilter = e.target.getAttribute('data-bio-filter');
      renderBiodiversityLayer();
    });
  });

  document.getElementById("filterMildew").addEventListener("change", (e) => {
    state.diseaseFilter.mildew = e.target.checked;
    outbreakEngine.notify();
  });
  document.getElementById("filterRust").addEventListener("change", (e) => {
    state.diseaseFilter.rust = e.target.checked;
    outbreakEngine.notify();
  });
  document.getElementById("filterPests").addEventListener("change", (e) => {
    state.diseaseFilter.pests = e.target.checked;
    outbreakEngine.notify();
  });

  // Basemap Switcher
  document.querySelectorAll('[data-basemap]').forEach(btn => {
    btn.addEventListener("click", (e) => {
      const target = e.currentTarget.getAttribute("data-basemap");
      document.querySelectorAll('[data-basemap]').forEach(b => b.classList.remove('active'));
      e.currentTarget.classList.add('active');

      Object.values(tileLayers).forEach(layer => map.removeLayer(layer));
      if (tileLayers[target]) tileLayers[target].addTo(map);
      else if (!map.hasLayer(tileLayers.osmfr)) tileLayers.osmfr.addTo(map); // unknown key -> keep a basemap
    });
  });

  // Country Selector for GBIF Data Streams
  const countrySelector = document.getElementById("gbifCountrySelector");
  if (countrySelector) {
    countrySelector.addEventListener("change", (e) => {
      state.selectedCountry = e.target.value;
      const profile = COUNTRY_PROFILES[state.selectedCountry];
      const profileName = profile ? profile.name : state.selectedCountry;
      showToast(`🌍 Flux de données GBIF basculé sur : ${profileName}`, "info");
      if (state.layers.bio) {
        renderBiodiversityLayer();
      }
      // Update country info banner
      const countryInfoEl = document.getElementById("countryInfoDesc");
      if (countryInfoEl && profile) {
        countryInfoEl.textContent = profile.description;
      }
    });
  }

  // 9. MODALS: REPORT OUTBREAK & OPEN DATA SOURCES
  const reportModal = document.getElementById("reportModal");
  const sourcesModal = document.getElementById("sourcesModal");

  document.getElementById("openReportModalBtn").addEventListener("click", () => {
    const center = map.getCenter();
    document.getElementById("reportLatitude").value = center.lat.toFixed(4);
    document.getElementById("reportLongitude").value = center.lng.toFixed(4);
    reportModal.classList.remove("hidden");
  });

  document.getElementById("closeReportModalBtn").addEventListener("click", () => reportModal.classList.add("hidden"));
  document.getElementById("cancelReportModalBtn").addEventListener("click", () => reportModal.classList.add("hidden"));

  document.getElementById("openSourcesModalBtn").addEventListener("click", () => sourcesModal.classList.remove("hidden"));

  // Glossary modal: complete RPG culture-code table, searchable
  const glossaryModal = document.getElementById("glossaryModal");
  const glossaryBody = document.getElementById("glossaryTableBody");
  function renderGlossary(filter = "") {
    const q = filter.trim().toUpperCase();
    glossaryBody.innerHTML = Object.entries(CULTURE_CODES)
      .filter(([code, label]) => !q || code.includes(q) || label.toUpperCase().includes(q))
      .map(([code, label]) => `<tr><td><strong>${code}</strong></td><td>${label}</td></tr>`)
      .join("");
  }
  document.getElementById("openGlossaryModalBtn").addEventListener("click", () => {
    renderGlossary();
    glossaryModal.classList.remove("hidden");
  });
  document.getElementById("closeGlossaryModalBtn").addEventListener("click", () => glossaryModal.classList.add("hidden"));
  document.getElementById("confirmGlossaryModalBtn").addEventListener("click", () => glossaryModal.classList.add("hidden"));
  document.getElementById("glossarySearchInput").addEventListener("input", (e) => renderGlossary(e.target.value));
  document.getElementById("closeSourcesModalBtn").addEventListener("click", () => sourcesModal.classList.add("hidden"));
  document.getElementById("confirmSourcesModalBtn").addEventListener("click", () => sourcesModal.classList.add("hidden"));

  // P5 gamification: live level badge for the entered display name
  const levelBadge = document.getElementById("reporterLevelBadge");
  async function refreshLevelBadge() {
    const name = document.getElementById("reportDisplayName").value.trim();
    if (!name || !levelBadge) return;
    try {
      const res = await fetch(`/api/reporters/${encodeURIComponent(name)}/reputation`);
      if (res.ok) {
        const data = await res.json();
        const lvl = data.level || { icon: "🌱", name: "Graine" };
        levelBadge.textContent = `${lvl.icon} ${lvl.name}`;
      }
    } catch { /* offline: keep default badge */ }
  }
  document.getElementById("reportDisplayName").addEventListener("change", refreshLevelBadge);

  document.getElementById("useMyMapLocationBtn").addEventListener("click", () => {
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          document.getElementById("reportLatitude").value = pos.coords.latitude.toFixed(4);
          document.getElementById("reportLongitude").value = pos.coords.longitude.toFixed(4);
          showToast("Position GPS du terrain insérée.", "success");
        },
        () => {
          const c = map.getCenter();
          document.getElementById("reportLatitude").value = c.lat.toFixed(4);
          document.getElementById("reportLongitude").value = c.lng.toFixed(4);
          showToast("GPS indisponible, coordonnées de la vue cartographique insérées.", "info");
        },
        { enableHighAccuracy: true, timeout: 8000 }
      );
    } else {
      const c = map.getCenter();
      document.getElementById("reportLatitude").value = c.lat.toFixed(4);
      document.getElementById("reportLongitude").value = c.lng.toFixed(4);
      showToast("Coordonnées de la vue cartographique insérées.", "info");
    }
  });

  // Form Submission
  const reportSubmitBtn = document.querySelector("#outbreakReportForm button[type=submit]");
  let reportSubmitInFlight = false;
  document.getElementById("outbreakReportForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (reportSubmitInFlight) return; // no double submission while a report is being sent
    const disease = document.getElementById("reportDiseaseType").value;
    const severity = document.getElementById("reportSeverity").value;
    const crop = document.getElementById("reportCropAffected").value;
    const lat = document.getElementById("reportLatitude").value;
    const lng = document.getElementById("reportLongitude").value;
    const reporterRole = document.getElementById("reportUserRole").value;
    const reporterName = document.getElementById("reportDisplayName").value.trim();
    const notes = document.getElementById("reportNotes").value;
    const photoInput = document.getElementById("reportPhoto");
    const photoFile = photoInput && photoInput.files && photoInput.files[0];

    if (!reporterName) {
      showToast("Un nom d'affichage est requis : les signalements anonymes sont refusés.", "error");
      return;
    }

    reportSubmitInFlight = true;
    if (reportSubmitBtn) {
      reportSubmitBtn.disabled = true;
      reportSubmitBtn.textContent = "Envoi en cours…";
    }
    const releaseSubmit = () => {
      reportSubmitInFlight = false;
      if (reportSubmitBtn) {
        reportSubmitBtn.disabled = false;
        reportSubmitBtn.innerHTML = '<i data-lucide="send"></i> Diffuser le signalement (Open Data)';
        if (window.lucide) lucide.createIcons();
      }
    };

    // Photo evidence: uploaded to the backend (POST /api/uploads/photo) before submitting,
    // so the stored observation only carries the served /uploads/ URL.
    let photoUrl = "";
    if (photoFile) {
      try {
        const up = await ApiClient.uploadPhoto(photoFile);
        photoUrl = up.url;
      } catch (err) {
        console.warn("photo upload failed, submitting without photo:", err.message);
        showToast("Photo non envoyée (limite atteinte ou hors ligne) : signalement envoyé sans photo.", "warning");
      }
    }

    const observation = {
      bioaggressor: disease,
      severity,
      crop,
      location: { lat: parseFloat(lat), lng: parseFloat(lng) },
      observedAt: new Date().toISOString(),
      notes,
      ...(photoUrl ? { photoUrl } : {}),
      reporter: { role: reporterRole, displayName: reporterName }
    };

    let persisted = false;
    let clientId = null;
    try {
      const saved = await ApiClient.submitReport(observation);
      persisted = true;
      observation.id = saved.id;
    } catch (err) {
      if (err.status === 422) {
        const detail = (err.details || []).join(" ; ");
        showToast(`Signalement refusé par le schéma d'observation : ${detail}`, "error");
        releaseSubmit();
        return;
      }
      if (err.code !== "NETWORK_ERROR") {
        const retry = err.status === 429 && err.retryAfterSeconds ? ` Réessaie dans ${err.retryAfterSeconds} s.` : "";
        showToast(`Signalement non enregistré : ${err.message}${retry}`, "error");
        releaseSubmit();
        return;
      }
      clientId = ApiClient.enqueueReport(observation);
    }

    const newReport = outbreakEngine.addReport({
      id: observation.id || clientId,
      disease,
      severity,
      crop,
      lat,
      lng,
      reporter: reporterName,
      reporterRole,
      notes,
      status: persisted ? "pending_moderation" : "local",
      ...(photoUrl ? { photoUrl } : {})
    });

    reportModal.classList.add("hidden");
    document.getElementById("outbreakReportForm").reset();

    // Fly smoothly to new report and open popup
    map.flyTo([lat, lng], 13);
    showToast(persisted
      ? `Signalement enregistré (en attente de modération). Il sera public après validation.`
      : `Signalement mis en file d'attente hors ligne : il sera envoyé quand la connexion reviendra.`, persisted ? "success" : "info");
    refreshLevelBadge();
    releaseSubmit();
  });

  // 10. TOAST NOTIFICATION HELPER
  function showToast(message, type = "info") {
    const container = document.getElementById("toastContainer");
    const toast = document.createElement("div");
    toast.className = `toast toast-${type}`;
    toast.innerHTML = `<i data-lucide="check-circle-2"></i> <span>${escapeHtml(message)}</span>`;
    container.appendChild(toast);
    if (window.lucide) lucide.createIcons();

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      toast.style.transition = 'all 0.3s ease';
      setTimeout(() => toast.remove(), 300);
    }, 4000);
  }

  window.addEventListener("oam:report-synced", (event) => {
    outbreakEngine.reports = outbreakEngine.reports.filter((report) => report.id !== event.detail.clientId);
    loadReportsFromApi();
  });
  window.addEventListener("oam:report-sync-error", (event) => {
    showToast(`Un signalement hors ligne a été refusé : ${event.detail.error.message}`, "error");
  });

  // Initial trigger to populate everything
  renderBiodiversityLayer();
  renderCropLayer();
  renderWaterLayer();
  renderNappeLayer();
  loadReportsFromApi();
  ApiClient.syncOutbox().then((result) => {
    if (result.synced > 0) loadReportsFromApi();
  }).catch(() => {});
  outbreakEngine.notify();
  // Initial soil inspector availability check
  updateSoilInspectorAvailability(DEFAULT_CENTER.lat, DEFAULT_CENTER.lng);

  console.log("OpenAgriMap Multi-Country initialized successfully.");
});
