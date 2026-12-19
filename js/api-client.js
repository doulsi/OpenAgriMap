const ApiClient = (() => {
  const baseUrl = window.location.protocol === "file:" ? "" : window.location.origin;
  const OUTBOX_KEY = "oam_outbox";
  let online = true;

  function networkError() {
    const err = new Error("offline");
    err.code = "NETWORK_ERROR";
    return err;
  }

  function readOutbox() {
    try {
      const value = JSON.parse(window.localStorage.getItem(OUTBOX_KEY) || "[]");
      return Array.isArray(value) ? value.filter((item) => item && item.clientId && item.observation) : [];
    } catch {
      return [];
    }
  }

  function writeOutbox(items) {
    try {
      window.localStorage.setItem(OUTBOX_KEY, JSON.stringify(items));
    } catch {}
  }

  function emit(name, detail) {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  }

  function enqueueReport(observation) {
    const clientId = `local-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    writeOutbox([...readOutbox(), { clientId, observation }]);
    return clientId;
  }

  async function request(path, options = {}) {
    if (!baseUrl) throw networkError();
    const { headers: extraHeaders, ...rest } = options;
    let res;
    try {
      res = await fetch(`${baseUrl}${path}`, {
        ...rest,
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          ...(extraHeaders || {})
        }
      });
    } catch {
      online = false;
      throw networkError();
    }
    online = true;
    if (!res.ok) {
      let body = null;
      try { body = await res.json(); } catch {}
      const err = new Error(body && body.error ? body.error : `API error ${res.status}`);
      err.status = res.status;
      err.details = body && Array.isArray(body.details) ? body.details : [];
      err.retryAfterSeconds = body && body.retryAfterSeconds;
      throw err;
    }
    if (res.status === 204) return null;
    return res.json();
  }

  async function healthCheck() {
    try {
      await request("/api/health");
      online = true;
      return true;
    } catch {
      online = false;
      return false;
    }
  }

  async function fetchReports(bbox, status) {
    const params = new URLSearchParams();
    if (bbox) params.set("bbox", Array.isArray(bbox) ? bbox.join(",") : bbox);
    if (status) params.set("status", status);
    const query = params.toString() ? `?${params.toString()}` : "";
    return request(`/api/reports${query}`);
  }

  async function submitReport(observation) {
    return request("/api/reports", {
      method: "POST",
      body: JSON.stringify(observation)
    });
  }

  async function uploadPhoto(file) {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("lecture du fichier impossible"));
      reader.readAsDataURL(file);
    });
    return request("/api/uploads/photo", {
      method: "POST",
      body: JSON.stringify({ dataUrl })
    });
  }

  async function register(email, password, displayName) {
    return request("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password, displayName })
    });
  }

  async function login(email, password) {
    return request("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password })
    });
  }

  async function logout() {
    return request("/api/auth/logout", { method: "POST" });
  }

  async function me() {
    return request("/api/me");
  }

  async function syncOutbox() {
    const queue = readOutbox();
    if (!baseUrl || queue.length === 0) return { synced: 0, remaining: queue.length };
    const remaining = [];
    let synced = 0;
    for (let index = 0; index < queue.length; index += 1) {
      const item = queue[index];
      try {
        const saved = await submitReport(item.observation);
        synced += 1;
        emit("oam:report-synced", { clientId: item.clientId, saved });
      } catch (err) {
        if (err.code === "NETWORK_ERROR") {
          remaining.push(...queue.slice(index));
          break;
        }
        if (err.status === 409 || err.status === 422) {
          emit("oam:report-sync-error", { clientId: item.clientId, error: err });
        } else {
          remaining.push(item);
        }
      }
    }
    writeOutbox(remaining);
    return { synced, remaining: remaining.length };
  }

  return {
    healthCheck,
    fetchReports,
    submitReport,
    uploadPhoto,
    register,
    login,
    logout,
    me,
    enqueueReport,
    syncOutbox,
    getOutboxCount: () => readOutbox().length,
    isOnline: () => online
  };
})();
