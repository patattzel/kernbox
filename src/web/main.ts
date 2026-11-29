import "@xterm/xterm/css/xterm.css";
import "./styles.css";

import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import {
  api,
  type AuthStatus,
  type DistroId,
  type DistroOption,
  type EffectiveSecretSummary,
  type InstanceView,
  type SecretSummary,
  type UserLimits,
  type WorkFileEntry
} from "./api";

const BRAND_SVG = `<svg class="brand-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#0f172a"/>
  <rect x="5" y="5" width="54" height="54" rx="10" fill="none" stroke="#38bdf8" stroke-width="3"/>
  <path d="M18 23l11 9-11 9" fill="none" stroke="#38bdf8" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>
  <line x1="33" y1="41" x2="46" y2="41" stroke="#34d399" stroke-width="4.5" stroke-linecap="round"/>
</svg>`;

interface AppState {
  auth: AuthStatus | null;
  limits: UserLimits | null;
  distros: DistroOption[];
  instances: InstanceView[];
  selectedId: string | null;
  activeTabId: string | null;
  connState: "disconnected" | "connecting" | "connected";
  fontSize: number;
  filesOpen: boolean;
  filesPath: string;
  files: WorkFileEntry[];
  filesLoading: boolean;
  searchOpen: boolean;
  modal: null | "create" | "reset" | "preview" | "rename" | "user-secrets" | "instance-secrets";
  userSecrets: SecretSummary[];
  instanceSecrets: EffectiveSecretSummary[];
  busyAction: string | null;
}

const state: AppState = {
  auth: null,
  limits: null,
  distros: [],
  instances: [],
  selectedId: localStorage.getItem("kernbox:selectedId"),
  activeTabId: null,
  connState: "disconnected",
  fontSize: Number(localStorage.getItem("kernbox:fontSize")) || 14,
  filesOpen: localStorage.getItem("kernbox:filesOpen") === "1",
  filesPath: "",
  files: [],
  filesLoading: false,
  searchOpen: false,
  modal: null,
  userSecrets: [],
  instanceSecrets: [],
  busyAction: null
};

const rootEl = document.getElementById("app")!;
let toastStackEl: HTMLDivElement | null = null;

// Terminal singleton mounted into `.xterm-host`
let term: Terminal | null = null;
let fitAddon: FitAddon | null = null;
let searchAddon: SearchAddon | null = null;
let resizeObserver: ResizeObserver | null = null;
let activeWs: WebSocket | null = null;
let activeWsKey: string | null = null;
let pollTimer: number | null = null;

function toast(message: string, kind: "info" | "success" | "error" = "info"): void {
  if (!toastStackEl) {
    toastStackEl = document.createElement("div");
    toastStackEl.className = "toast-stack";
    document.body.appendChild(toastStackEl);
  }
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  toastStackEl.appendChild(el);
  window.setTimeout(() => {
    el.remove();
  }, 4200);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function formatUptime(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function selectedInstance(): InstanceView | null {
  return state.instances.find((i) => i.id === state.selectedId) ?? null;
}

function initials(name: string): string {
  const parts = name.trim().split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase() || "U";
}

function disconnectWs(): void {
  if (activeWs) {
    activeWs.onclose = null;
    activeWs.onerror = null;
    activeWs.onmessage = null;
    activeWs.close();
    activeWs = null;
  }
  activeWsKey = null;
  state.connState = "disconnected";
}

function disposeTerminal(): void {
  disconnectWs();
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
  if (term) {
    term.dispose();
    term = null;
    fitAddon = null;
    searchAddon = null;
  }
}

function mountTerminal(hostEl: HTMLElement): void {
  if (term && term.element && term.element.parentElement === hostEl) {
    fitAddon?.fit();
    return;
  }
  if (term) {
    term.dispose();
    term = null;
  }
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }

  term = new Terminal({
    allowProposedApi: true,
    cursorBlink: true,
    fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace',
    fontSize: state.fontSize,
    scrollback: 5000,
    theme: {
      background: "#080b10",
      foreground: "#e6edf6",
      cursor: "#38bdf8",
      selectionBackground: "rgba(56, 189, 248, 0.28)",
      black: "#111722",
      brightBlack: "#475569",
      red: "#f87171",
      brightRed: "#fca5a5",
      green: "#34d399",
      brightGreen: "#6ee7b7",
      yellow: "#fbbf24",
      brightYellow: "#fde68a",
      blue: "#38bdf8",
      brightBlue: "#7dd3fc",
      magenta: "#a78bfa",
      brightMagenta: "#c4b5fd",
      cyan: "#22d3ee",
      brightCyan: "#67e8f9",
      white: "#e2e8f0",
      brightWhite: "#f8fafc"
    }
  });

  fitAddon = new FitAddon();
  searchAddon = new SearchAddon();
  const unicodeAddon = new Unicode11Addon();
  term.loadAddon(fitAddon);
  term.loadAddon(searchAddon);
  term.loadAddon(unicodeAddon);
  term.loadAddon(new WebLinksAddon());
  term.unicode.activeVersion = "11";

  hostEl.innerHTML = "";
  term.open(hostEl);
  fitAddon.fit();

  term.onData((data) => {
    if (activeWs && activeWs.readyState === WebSocket.OPEN) {
      activeWs.send(new TextEncoder().encode(data));
    }
  });

  term.onResize(({ cols, rows }) => {
    if (activeWs && activeWs.readyState === WebSocket.OPEN) {
      activeWs.send(JSON.stringify({ type: "resize", cols, rows }));
    }
  });

  resizeObserver = new ResizeObserver(() => {
    try {
      fitAddon?.fit();
    } catch {
      // ignore hidden
    }
  });
  resizeObserver.observe(hostEl);
}

function connectTerminalWs(instanceId: string, tabId: string, force = false): void {
  const key = `${instanceId}:${tabId}`;
  if (!force && activeWsKey === key && activeWs && (activeWs.readyState === WebSocket.OPEN || activeWs.readyState === WebSocket.CONNECTING)) {
    return;
  }

  disconnectWs();
  if (!term) return;

  term.reset();
  const cols = term.cols || 100;
  const rows = term.rows || 30;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${proto}//${location.host}/ws/instances/${encodeURIComponent(instanceId)}/terminals/${encodeURIComponent(tabId)}?cols=${cols}&rows=${rows}`;

  state.connState = "connecting";
  activeWsKey = key;
  updateConnBadge();

  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";
  activeWs = ws;

  ws.onopen = () => {
    if (activeWs !== ws) return;
    state.connState = "connected";
    updateConnBadge();
    fitAddon?.fit();
    term?.focus();
  };

  ws.onmessage = (event) => {
    if (activeWs !== ws) return;
    if (typeof event.data === "string") {
      try {
        const msg = JSON.parse(event.data) as { type?: string; tabId?: string };
        if (msg.type === "ready" && msg.tabId) {
          state.activeTabId = msg.tabId;
          activeWsKey = `${instanceId}:${msg.tabId}`;
          void refreshInstances(false);
        }
      } catch {
        term?.write(event.data);
      }
      return;
    }
    if (event.data instanceof ArrayBuffer) {
      term?.write(new Uint8Array(event.data));
    }
  };

  ws.onclose = () => {
    if (activeWs !== ws) return;
    state.connState = "disconnected";
    activeWs = null;
    updateConnBadge();
    void refreshInstances(false);
  };

  ws.onerror = () => {
    if (activeWs !== ws) return;
    state.connState = "disconnected";
    updateConnBadge();
  };
}

function updateConnBadge(): void {
  const el = document.getElementById("conn-pill");
  if (!el) return;
  el.className = `conn-pill ${state.connState}`;
  el.textContent = state.connState;
}

async function refreshInstances(reconnectIfNeeded = true): Promise<void> {
  if (!state.auth?.authenticated) return;
  try {
    const [{ instances }, { distros }] = await Promise.all([api.listInstances(), api.distros()]);
    state.instances = instances;
    state.distros = distros;

    if (!state.selectedId || !instances.some((i) => i.id === state.selectedId)) {
      state.selectedId = instances[0]?.id ?? null;
      if (state.selectedId) localStorage.setItem("kernbox:selectedId", state.selectedId);
      else localStorage.removeItem("kernbox:selectedId");
      state.activeTabId = null;
      state.filesPath = "";
      disconnectWs();
    }

    const active = selectedInstance();
    if (active) {
      if (active.status === "running") {
        if (!state.activeTabId || !active.terminals.some((t) => t.id === state.activeTabId)) {
          state.activeTabId = active.terminals[0]?.id ?? "default";
        }
      } else {
        if (activeWsKey?.startsWith(`${active.id}:`)) {
          disconnectWs();
        }
      }
    }

    renderApp(reconnectIfNeeded);
  } catch (err) {
    console.error("Failed to refresh instances:", err);
  }
}

async function refreshFiles(): Promise<void> {
  const inst = selectedInstance();
  if (!inst || !state.filesOpen) return;
  state.filesLoading = true;
  renderFilesDrawer();
  try {
    const res = await api.listFiles(inst.id, state.filesPath);
    state.files = res.files;
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  } finally {
    state.filesLoading = false;
    renderFilesDrawer();
  }
}

async function selectInstance(id: string): Promise<void> {
  if (state.selectedId === id) return;
  state.selectedId = id;
  localStorage.setItem("kernbox:selectedId", id);
  state.activeTabId = null;
  state.filesPath = "";
  state.files = [];
  disconnectWs();
  const inst = selectedInstance();
  if (inst && inst.status === "running") {
    state.activeTabId = inst.terminals[0]?.id ?? "default";
  }
  renderApp(true);
  if (state.filesOpen) {
    void refreshFiles();
  }
}

async function handleStart(id: string): Promise<void> {
  state.busyAction = `start:${id}`;
  renderApp(false);
  try {
    await api.startInstance(id);
    state.selectedId = id;
    state.activeTabId = "default";
    await refreshInstances(true);
    toast("Instance booted", "success");
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
    await refreshInstances(false);
  } finally {
    state.busyAction = null;
    renderApp(true);
  }
}

async function handleStop(id: string): Promise<void> {
  state.busyAction = `stop:${id}`;
  disconnectWs();
  renderApp(false);
  try {
    await api.stopInstance(id);
    await refreshInstances(false);
    toast("Instance stopped cleanly", "success");
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  } finally {
    state.busyAction = null;
    renderApp(false);
  }
}

async function handleRestart(id: string): Promise<void> {
  state.busyAction = `restart:${id}`;
  disconnectWs();
  renderApp(false);
  try {
    await api.restartInstance(id);
    state.activeTabId = "default";
    await refreshInstances(true);
    toast("Instance restarted", "success");
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  } finally {
    state.busyAction = null;
    renderApp(true);
  }
}

async function handleClone(id: string): Promise<void> {
  state.busyAction = `clone:${id}`;
  renderApp(false);
  try {
    const { instance } = await api.cloneInstance(id);
    state.selectedId = instance.id;
    localStorage.setItem("kernbox:selectedId", instance.id);
    state.activeTabId = null;
    disconnectWs();
    await refreshInstances(false);
    toast(`Cloned as "${instance.name}"`, "success");
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  } finally {
    state.busyAction = null;
    renderApp(false);
  }
}

async function handleDelete(inst: InstanceView): Promise<void> {
  if (!window.confirm(`Delete instance "${inst.name}" and all its files in /work and OS overlay? This cannot be undone.`)) {
    return;
  }
  state.busyAction = `delete:${inst.id}`;
  renderApp(false);
  try {
    disconnectWs();
    await api.deleteInstance(inst.id);
    await refreshInstances(false);
    toast(`Deleted "${inst.name}"`, "success");
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  } finally {
    state.busyAction = null;
    renderApp(false);
  }
}

async function handleNewTab(id: string): Promise<void> {
  try {
    const cols = term?.cols || 100;
    const rows = term?.rows || 30;
    const { terminal } = await api.spawnTerminal(id, cols, rows);
    state.activeTabId = terminal.id;
    await refreshInstances(true);
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  }
}

async function handleCloseTab(id: string, tabId: string): Promise<void> {
  try {
    await api.closeTerminal(id, tabId);
    if (state.activeTabId === tabId) {
      state.activeTabId = null;
      disconnectWs();
    }
    await refreshInstances(true);
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  }
}

async function handleLogout(): Promise<void> {
  disposeTerminal();
  if (pollTimer) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  try {
    const res = await api.logout();
    if (res.logoutUrl) {
      window.location.href = res.logoutUrl;
      return;
    }
  } catch {
    // ignore
  }
  state.auth = await api.authStatus();
  state.instances = [];
  renderApp(false);
}

function renderLogin(): void {
  disposeTerminal();
  const auth = state.auth!;
  rootEl.innerHTML = `
    <div class="login-shell">
      <div class="login-card">
        <div class="brand-lockup">
          ${BRAND_SVG}
          <div>
            <div class="brand-title">Kernbox</div>
            <div class="brand-subtitle">Personal Linux Playgrounds on Cloudron</div>
          </div>
        </div>
        <p class="login-desc">
          Boot isolated Alpine, Debian, or BusyBox Linux instances in under a second — with persistent
          server-side storage in Cloudron and automatic backups.
        </p>

        ${
          auth.oidcEnabled
            ? `<a href="/auth/login" class="btn btn-primary" style="width:100%;padding:10px 14px;text-decoration:none;">
                 Sign in with ${escapeHtml(auth.providerName)}
               </a>`
            : ""
        }

        ${
          auth.oidcEnabled && auth.devAuthEnabled
            ? `<div class="login-divider">or local dev login</div>`
            : ""
        }

        ${
          auth.devAuthEnabled
            ? `<form id="dev-login-form">
                 <div class="field">
                   <label for="dev-username">Local Developer Username</label>
                   <input id="dev-username" class="input" type="text" required minlength="2" maxlength="32"
                     value="${escapeHtml(auth.defaultDevUser || "developer")}" placeholder="e.g. alice" />
                 </div>
                 <button type="submit" class="btn btn-primary" style="width:100%;padding:10px 14px;">
                   Sign in (Local Mode)
                 </button>
                 <div class="quick-users">
                   <span style="font-size:11.5px;color:var(--text-muted);align-self:center;">Quick switch:</span>
                   <button type="button" class="btn btn-sm quick-user-btn" data-user="alice">alice</button>
                   <button type="button" class="btn btn-sm quick-user-btn" data-user="bob">bob</button>
                   <button type="button" class="btn btn-sm quick-user-btn" data-user="developer">developer</button>
                 </div>
               </form>`
            : ""
        }
      </div>
    </div>
  `;

  const form = document.getElementById("dev-login-form") as HTMLFormElement | null;
  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("dev-username") as HTMLInputElement;
    await doDevLogin(input.value);
  });

  document.querySelectorAll<HTMLButtonElement>(".quick-user-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      void doDevLogin(btn.dataset.user || "developer");
    });
  });
}

async function doDevLogin(username: string): Promise<void> {
  try {
    await api.devLogin(username);
    await bootstrapAuthenticated();
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  }
}

function renderFilesDrawer(): void {
  const drawer = document.getElementById("files-drawer");
  const inst = selectedInstance();
  if (!drawer || !inst) return;

  const segments = state.filesPath ? state.filesPath.split("/").filter(Boolean) : [];
  let accum = "";
  const crumbsHtml = [
    `<button class="crumb-btn" data-dir="">/work</button>`,
    ...segments.map((seg) => {
      accum = accum ? `${accum}/${seg}` : seg;
      return `<span>/</span><button class="crumb-btn" data-dir="${escapeHtml(accum)}">${escapeHtml(seg)}</button>`;
    })
  ].join("");

  const listHtml = state.filesLoading
    ? `<div style="padding:18px;color:var(--text-muted);text-align:center;">Loading /work...</div>`
    : state.files.length === 0
      ? `<div style="padding:18px;color:var(--text-muted);text-align:center;">
           Empty directory.<br/>Drop files here or create them inside the VM at <code>/work</code>.
         </div>`
      : state.files
          .map((f) => {
            const icon = f.type === "directory" ? "📁" : f.type === "symlink" ? "🔗" : "📄";
            return `
              <div class="file-row">
                <span>${icon}</span>
                <button class="file-name" data-open-type="${f.type}" data-path="${escapeHtml(f.path)}" title="${escapeHtml(f.path)}">
                  ${escapeHtml(f.name)}
                </button>
                ${f.type === "file" ? `<span class="file-size">${formatBytes(f.size)}</span>` : ""}
                <button class="btn-ghost btn-sm" data-del-path="${escapeHtml(f.path)}" title="Delete">✕</button>
              </div>
            `;
          })
          .join("");

  drawer.innerHTML = `
    <div class="files-header">
      <div class="files-title">/work Files</div>
      <div style="display:flex;gap:4px;">
        <button class="btn btn-sm" id="btn-mkdir" title="New folder">+ Dir</button>
        <button class="btn btn-sm" id="btn-upload" title="Upload file">Upload</button>
        <button class="btn-ghost btn-sm" id="btn-files-refresh" title="Refresh">↻</button>
      </div>
      <input type="file" id="file-upload-input" multiple style="display:none;" />
    </div>
    <div class="files-breadcrumb">${crumbsHtml}</div>
    <div class="files-list">${listHtml}</div>
    <div class="files-hint">
      Synced live to <code>/work</code> inside your VM and stored in Cloudron <code>/app/data</code> backups.
    </div>
  `;

  drawer.querySelectorAll<HTMLButtonElement>(".crumb-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.filesPath = btn.dataset.dir || "";
      void refreshFiles();
    });
  });

  drawer.querySelectorAll<HTMLButtonElement>(".file-name").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = btn.dataset.path || "";
      if (btn.dataset.openType === "directory") {
        state.filesPath = p;
        void refreshFiles();
      } else if (btn.dataset.openType === "file") {
        window.open(api.downloadUrl(inst.id, p), "_blank");
      }
    });
  });

  drawer.querySelectorAll<HTMLButtonElement>("[data-del-path]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const p = btn.dataset.delPath || "";
      if (!window.confirm(`Delete "/work/${p}"?`)) return;
      try {
        await api.deleteFile(inst.id, p);
        await refreshFiles();
        toast("Deleted", "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
  });

  drawer.querySelector("#btn-files-refresh")?.addEventListener("click", () => void refreshFiles());

  drawer.querySelector("#btn-mkdir")?.addEventListener("click", async () => {
    const folder = window.prompt("New folder name:");
    if (!folder?.trim()) return;
    const target = state.filesPath ? `${state.filesPath}/${folder.trim()}` : folder.trim();
    try {
      await api.mkdir(inst.id, target);
      await refreshFiles();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  });

  const fileInput = drawer.querySelector("#file-upload-input") as HTMLInputElement | null;
  drawer.querySelector("#btn-upload")?.addEventListener("click", () => fileInput?.click());
  fileInput?.addEventListener("change", async () => {
    if (!fileInput.files?.length) return;
    await uploadFileList(inst.id, fileInput.files);
    fileInput.value = "";
  });

  // Drag-and-drop upload
  drawer.ondragover = (e) => {
    e.preventDefault();
    drawer.classList.add("drag-over");
  };
  drawer.ondragleave = () => drawer.classList.remove("drag-over");
  drawer.ondrop = async (e) => {
    e.preventDefault();
    drawer.classList.remove("drag-over");
    if (e.dataTransfer?.files?.length) {
      await uploadFileList(inst.id, e.dataTransfer.files);
    }
  };
}

async function uploadFileList(instanceId: string, files: FileList): Promise<void> {
  for (const file of Array.from(files)) {
    const target = state.filesPath ? `${state.filesPath}/${file.name}` : file.name;
    try {
      await api.uploadFile(instanceId, target, file);
      toast(`Uploaded ${file.name}`, "success");
    } catch (err) {
      toast(`Upload failed (${file.name}): ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }
  await refreshFiles();
}

function renderModal(): void {
  let layer = document.getElementById("modal-layer");
  if (!state.modal) {
    layer?.remove();
    return;
  }
  if (!layer) {
    layer = document.createElement("div");
    layer.id = "modal-layer";
    document.body.appendChild(layer);
  }

  const inst = selectedInstance();

  if (state.modal === "create") {
    const limits = state.limits!;
    let chosenDistro: DistroId = "alpine";
    const defaultName = `playground-${state.instances.length + 1}`;
    const memOptions = [128, 256, 512, 1024, 2048].filter((m) => m >= limits.minMemoryMiB && m <= limits.maxMemoryMiB);
    if (!memOptions.includes(limits.defaultMemoryMiB)) memOptions.push(limits.defaultMemoryMiB);
    memOptions.sort((a, b) => a - b);
    const cpuOptions = [1, 2, 4].filter((c) => c <= limits.maxCpusPerInstance);
    if (!cpuOptions.includes(limits.defaultCpus)) cpuOptions.push(limits.defaultCpus);
    cpuOptions.sort((a, b) => a - b);

    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal">
          <h3>Create Linux Playground</h3>
          <form id="create-form">
            <div class="field">
              <label for="new-name">Instance Name</label>
              <input id="new-name" class="input" type="text" required maxlength="48" value="${escapeHtml(defaultName)}" placeholder="e.g. python-lab" />
            </div>
            <div class="field">
              <label>Distribution</label>
              <div class="distro-grid">
                ${state.distros
                  .map(
                    (d) => `
                  <button type="button" class="distro-card ${d.id === chosenDistro ? "selected" : ""}" data-distro="${d.id}">
                    <div class="distro-card-head">
                      <span>${escapeHtml(d.label)}</span>
                      <span class="badge ${d.cached ? "badge-base" : "badge-muted"}">${d.cached ? "Ready" : "Downloads on boot"}</span>
                    </div>
                    <div class="distro-card-desc">${escapeHtml(d.description)}</div>
                  </button>`
                  )
                  .join("")}
              </div>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
              <div class="field">
                <label for="new-mem">Guest Memory (RAM)</label>
                <select id="new-mem" class="input">
                  ${memOptions
                    .map(
                      (m) =>
                        `<option value="${m}" ${m === limits.defaultMemoryMiB ? "selected" : ""}>${m} MiB</option>`
                    )
                    .join("")}
                </select>
              </div>
              <div class="field">
                <label for="new-cpus">vCPUs (SMP)</label>
                <select id="new-cpus" class="input">
                  ${cpuOptions
                    .map(
                      (c) =>
                        `<option value="${c}" ${c === limits.defaultCpus ? "selected" : ""}>${c} ${c === 1 ? "CPU" : "CPUs"}</option>`
                    )
                    .join("")}
                </select>
              </div>
            </div>
            <label class="checkbox-row">
              <input type="checkbox" id="new-net" checked />
              <span>Enable internet access (via SSRF-safe proxy)</span>
            </label>
            <label class="checkbox-row">
              <input type="checkbox" id="new-autostart" checked />
              <span>Start instance immediately</span>
            </label>
            <div class="modal-actions">
              <button type="button" class="btn" id="modal-cancel">Cancel</button>
              <button type="submit" class="btn btn-primary" id="create-submit">Create Instance</button>
            </div>
          </form>
        </div>
      </div>
    `;

    layer.querySelectorAll<HTMLButtonElement>(".distro-card").forEach((card) => {
      card.addEventListener("click", () => {
        chosenDistro = card.dataset.distro as DistroId;
        layer!.querySelectorAll(".distro-card").forEach((c) => c.classList.remove("selected"));
        card.classList.add("selected");
      });
    });

    layer.querySelector("#modal-cancel")?.addEventListener("click", () => {
      state.modal = null;
      renderModal();
    });

    layer.querySelector("#create-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const submitBtn = document.getElementById("create-submit") as HTMLButtonElement;
      const name = (document.getElementById("new-name") as HTMLInputElement).value.trim();
      const memoryMiB = Number((document.getElementById("new-mem") as HTMLSelectElement).value);
      const cpus = Number((document.getElementById("new-cpus") as HTMLSelectElement).value);
      const network = (document.getElementById("new-net") as HTMLInputElement).checked;
      const autoStart = (document.getElementById("new-autostart") as HTMLInputElement).checked;

      submitBtn.disabled = true;
      submitBtn.textContent = autoStart ? "Creating & booting..." : "Creating...";
      try {
        const { instance } = await api.createInstance({ name, distro: chosenDistro, memoryMiB, cpus, network, autoStart });
        state.modal = null;
        renderModal();
        state.selectedId = instance.id;
        localStorage.setItem("kernbox:selectedId", instance.id);
        state.activeTabId = autoStart ? "default" : null;
        disconnectWs();
        await refreshInstances(autoStart);
        toast(`Created "${instance.name}"`, "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
        submitBtn.disabled = false;
        submitBtn.textContent = "Create Instance";
      }
    });
  } else if (state.modal === "reset" && inst) {
    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal">
          <h3>Reset "${escapeHtml(inst.name)}"</h3>
          <p style="color:var(--text-secondary);margin:0 0 12px;">
            This wipes the instance's OS overlay (<code>kwdata.img</code>) — installed packages and system changes will reset to a fresh <strong>${escapeHtml(inst.distro)}</strong> image.
          </p>
          <label class="checkbox-row">
            <input type="checkbox" id="reset-keep-work" checked />
            <span>Keep all files in <code>/work</code></span>
          </label>
          <div class="modal-actions">
            <button type="button" class="btn" id="modal-cancel">Cancel</button>
            <button type="button" class="btn btn-danger" id="reset-confirm">Reset OS</button>
          </div>
        </div>
      </div>
    `;
    layer.querySelector("#modal-cancel")?.addEventListener("click", () => {
      state.modal = null;
      renderModal();
    });
    layer.querySelector("#reset-confirm")?.addEventListener("click", async () => {
      const keepWork = (document.getElementById("reset-keep-work") as HTMLInputElement).checked;
      state.modal = null;
      renderModal();
      disconnectWs();
      try {
        await api.resetInstance(inst.id, keepWork);
        await refreshInstances(false);
        if (state.filesOpen) void refreshFiles();
        toast(`Reset "${inst.name}" cleanly`, "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
  } else if (state.modal === "preview" && inst) {
    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal">
          <h3>Preview Guest HTTP Port</h3>
          <p style="color:var(--text-secondary);margin:0 0 12px;">
            Open a web server listening on <code>127.0.0.1:&lt;port&gt;</code> inside <strong>${escapeHtml(inst.name)}</strong> (proxied securely over vsock for your account only).
          </p>
          <form id="preview-form">
            <div class="field">
              <label for="preview-port">Guest Port</label>
              <input id="preview-port" class="input" type="number" min="1" max="65535" value="8000" required />
            </div>
            <div class="modal-actions">
              <button type="button" class="btn" id="modal-cancel">Cancel</button>
              <button type="submit" class="btn btn-primary">Open Preview</button>
            </div>
          </form>
        </div>
      </div>
    `;
    layer.querySelector("#modal-cancel")?.addEventListener("click", () => {
      state.modal = null;
      renderModal();
    });
    layer.querySelector("#preview-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const port = Number((document.getElementById("preview-port") as HTMLInputElement).value);
      if (port >= 1 && port <= 65535) {
        window.open(`/preview/${encodeURIComponent(inst.id)}/${port}/`, "_blank", "noopener");
        state.modal = null;
        renderModal();
      }
    });
  } else if (state.modal === "rename" && inst) {
    const limits = state.limits!;
    const memOptions = [128, 256, 512, 1024, 2048].filter((m) => m >= limits.minMemoryMiB && m <= limits.maxMemoryMiB);
    if (!memOptions.includes(inst.memoryMiB)) memOptions.push(inst.memoryMiB);
    memOptions.sort((a, b) => a - b);
    const cpuOptions = [1, 2, 4].filter((c) => c <= limits.maxCpusPerInstance);
    if (!cpuOptions.includes(inst.cpus)) cpuOptions.push(inst.cpus);
    cpuOptions.sort((a, b) => a - b);

    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal">
          <h3>Instance Settings</h3>
          <form id="rename-form">
            <div class="field">
              <label for="edit-name">Instance Name</label>
              <input id="edit-name" class="input" type="text" required maxlength="48" value="${escapeHtml(inst.name)}" />
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
              <div class="field">
                <label for="edit-mem">Guest Memory (RAM)</label>
                <select id="edit-mem" class="input">
                  ${memOptions.map((m) => `<option value="${m}" ${m === inst.memoryMiB ? "selected" : ""}>${m} MiB</option>`).join("")}
                </select>
              </div>
              <div class="field">
                <label for="edit-cpus">vCPUs (SMP)</label>
                <select id="edit-cpus" class="input">
                  ${cpuOptions.map((c) => `<option value="${c}" ${c === inst.cpus ? "selected" : ""}>${c} ${c === 1 ? "CPU" : "CPUs"}</option>`).join("")}
                </select>
              </div>
            </div>
            <label class="checkbox-row">
              <input type="checkbox" id="edit-net" ${inst.network ? "checked" : ""} />
              <span>Enable internet access (RAM/CPU/net changes apply on next start)</span>
            </label>
            <div class="modal-actions">
              <button type="button" class="btn" id="modal-cancel">Cancel</button>
              <button type="submit" class="btn btn-primary">Save</button>
            </div>
          </form>
        </div>
      </div>
    `;
    layer.querySelector("#modal-cancel")?.addEventListener("click", () => {
      state.modal = null;
      renderModal();
    });
    layer.querySelector("#rename-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = (document.getElementById("edit-name") as HTMLInputElement).value.trim();
      const memoryMiB = Number((document.getElementById("edit-mem") as HTMLSelectElement).value);
      const cpus = Number((document.getElementById("edit-cpus") as HTMLSelectElement).value);
      const network = (document.getElementById("edit-net") as HTMLInputElement).checked;
      state.modal = null;
      renderModal();
      try {
        await api.updateInstance(inst.id, { name, memoryMiB, cpus, network });
        await refreshInstances(false);
        toast("Settings saved", "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
  } else if (state.modal === "user-secrets" || (state.modal === "instance-secrets" && inst)) {
    const isInstanceScope = state.modal === "instance-secrets" && inst !== null;
    const rowsHtml = isInstanceScope
      ? state.instanceSecrets.length === 0
        ? `<div style="padding:14px;color:var(--text-muted);text-align:center;font-size:12.5px;">No secrets configured yet for this instance.</div>`
        : state.instanceSecrets
            .map((s) => {
              const badgeCls =
                s.source === "inherited" ? "badge-muted" : s.source === "override" ? "badge-debian" : "badge-alpine";
              return `
                <div class="secret-row">
                  <div>
                    <div class="secret-key">${escapeHtml(s.name)}</div>
                    <div class="secret-meta">•••••••• (${s.valueLength} B) · <span class="badge ${badgeCls}">${s.source}</span></div>
                  </div>
                  <div style="display:flex;gap:6px;">
                    <button type="button" class="btn btn-sm secret-edit-btn" data-name="${escapeHtml(s.name)}">
                      ${s.source === "inherited" ? "Override" : "Rotate"}
                    </button>
                    ${
                      s.source !== "inherited"
                        ? `<button type="button" class="btn btn-danger btn-sm secret-del-btn" data-name="${escapeHtml(s.name)}">Remove</button>`
                        : ""
                    }
                  </div>
                </div>
              `;
            })
            .join("")
      : state.userSecrets.length === 0
        ? `<div style="padding:14px;color:var(--text-muted);text-align:center;font-size:12.5px;">No global user secrets yet. Add API keys or tokens once to share them across all your playgrounds.</div>`
        : state.userSecrets
            .map(
              (s) => `
              <div class="secret-row">
                <div>
                  <div class="secret-key">${escapeHtml(s.name)}</div>
                  <div class="secret-meta">•••••••• (${s.valueLength} B) · global</div>
                </div>
                <div style="display:flex;gap:6px;">
                  <button type="button" class="btn btn-sm secret-edit-btn" data-name="${escapeHtml(s.name)}">Rotate</button>
                  <button type="button" class="btn btn-danger btn-sm secret-del-btn" data-name="${escapeHtml(s.name)}">Delete</button>
                </div>
              </div>
            `
            )
            .join("");

    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-wide">
          <h3>${isInstanceScope ? `Secrets — ${escapeHtml(inst!.name)}` : "Encrypted Secret Vault (All Instances)"}</h3>
          <p style="color:var(--text-secondary);font-size:12.5px;margin:0 0 8px;">
            Stored encrypted with <strong>AES-256-GCM</strong> per user and never readable back in the UI.
            Injected RAM-only as <code>$SECRET_NAME</code> (new shells) and live read-only files at <code>/run/kernbox/secrets/&lt;NAME&gt;</code> — never written to <code>kwdata.img</code>.
          </p>
          <div class="secret-list">${rowsHtml}</div>
          <form id="secret-form">
            <div style="display:grid;grid-template-columns:1fr 1.3fr;gap:10px;">
              <div class="field" style="margin-bottom:8px;">
                <label for="secret-name">Secret Name</label>
                <input id="secret-name" class="input" type="text" required placeholder="OPENAI_API_KEY" style="font-family:var(--font-mono);" />
              </div>
              <div class="field" style="margin-bottom:8px;">
                <label for="secret-value">Secret Value (write-only)</label>
                <input id="secret-value" class="input" type="password" required placeholder="sk-..." autocomplete="off" />
              </div>
            </div>
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-bottom:14px;">
              <button type="submit" class="btn btn-primary btn-sm" id="secret-save-btn">Save Secret</button>
            </div>
          </form>
          <details style="border-top:1px solid var(--border);padding-top:10px;">
            <summary style="cursor:pointer;font-size:12.5px;color:var(--text-secondary);">Bulk import from .env snippet</summary>
            <div class="field" style="margin-top:8px;">
              <textarea id="secret-env-paste" class="input" placeholder="GITHUB_TOKEN=ghp_...&#10;OPENAI_API_KEY=sk-..."></textarea>
            </div>
            <button type="button" class="btn btn-sm" id="secret-env-import">Import .env Lines</button>
          </details>
          <div class="modal-actions">
            <button type="button" class="btn" id="modal-cancel">Close</button>
          </div>
        </div>
      </div>
    `;

    layer.querySelector("#modal-cancel")?.addEventListener("click", () => {
      state.modal = null;
      renderModal();
    });

    layer.querySelectorAll<HTMLButtonElement>(".secret-edit-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nameInput = document.getElementById("secret-name") as HTMLInputElement;
        const valInput = document.getElementById("secret-value") as HTMLInputElement;
        nameInput.value = btn.dataset.name || "";
        valInput.value = "";
        valInput.focus();
      });
    });

    layer.querySelectorAll<HTMLButtonElement>(".secret-del-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const name = btn.dataset.name || "";
        if (!window.confirm(`Remove secret "${name}"?`)) return;
        try {
          if (isInstanceScope) {
            await api.deleteInstanceSecret(inst!.id, name);
            state.instanceSecrets = (await api.listInstanceSecrets(inst!.id)).secrets;
          } else {
            await api.deleteUserSecret(name);
            state.userSecrets = (await api.listUserSecrets()).secrets;
          }
          await refreshInstances(false);
          renderModal();
          toast(`Removed ${name}`, "success");
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
        }
      });
    });

    layer.querySelector("#secret-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const nameInput = document.getElementById("secret-name") as HTMLInputElement;
      const valInput = document.getElementById("secret-value") as HTMLInputElement;
      const name = nameInput.value.trim().toUpperCase();
      const value = valInput.value;
      try {
        if (isInstanceScope) {
          await api.setInstanceSecret(inst!.id, name, value);
          state.instanceSecrets = (await api.listInstanceSecrets(inst!.id)).secrets;
        } else {
          await api.setUserSecret(name, value);
          state.userSecrets = (await api.listUserSecrets()).secrets;
        }
        await refreshInstances(false);
        renderModal();
        toast(`Saved ${name} (live in /run/kernbox/secrets/${name})`, "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });

    layer.querySelector("#secret-env-import")?.addEventListener("click", async () => {
      const textarea = document.getElementById("secret-env-paste") as HTMLTextAreaElement;
      const lines = textarea.value.split(/\r?\n/);
      let imported = 0;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
        const eq = cleaned.indexOf("=");
        if (eq <= 0) continue;
        const key = cleaned.slice(0, eq).trim().toUpperCase();
        let val = cleaned.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (!key || !val) continue;
        try {
          if (isInstanceScope) await api.setInstanceSecret(inst!.id, key, val);
          else await api.setUserSecret(key, val);
          imported++;
        } catch (err) {
          toast(`${key}: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
      }
      if (imported > 0) {
        if (isInstanceScope) state.instanceSecrets = (await api.listInstanceSecrets(inst!.id)).secrets;
        else state.userSecrets = (await api.listUserSecrets()).secrets;
        await refreshInstances(false);
        renderModal();
        toast(`Imported ${imported} secret${imported === 1 ? "" : "s"}`, "success");
      }
    });
  }

  layer.querySelector("#modal-backdrop")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) {
      state.modal = null;
      renderModal();
    }
  });
}

function ensureWorkspaceShell(): void {
  if (document.getElementById("workspace-root")) return;
  rootEl.innerHTML = `
    <div class="workspace" id="workspace-root">
      <aside class="sidebar">
        <div class="sidebar-header">
          <div class="brand-lockup" style="gap:9px;">
            ${BRAND_SVG}
            <div>
              <div class="brand-title" style="font-size:16px;">Kernbox</div>
              <div class="brand-subtitle" style="font-size:11px;">Linux Playgrounds</div>
            </div>
          </div>
          <button class="btn btn-primary btn-sm" id="btn-new-instance">+ New</button>
        </div>
        <div class="sidebar-section-title">
          <span>Your Instances</span>
          <span id="instance-quota"></span>
        </div>
        <div class="instance-list" id="instance-list"></div>
        <div class="sidebar-footer" id="sidebar-footer"></div>
      </aside>
      <main class="main-area">
        <div class="topbar" id="topbar"></div>
        <div class="tabbar" id="tabbar" style="display:none;"></div>
        <div class="main-body">
          <div class="terminal-stage" id="terminal-stage">
            <div id="search-bar" class="search-bar" style="display:none;">
              <input id="search-input" class="input" type="text" placeholder="Search terminal..." />
              <button class="btn btn-sm" id="search-prev">↑</button>
              <button class="btn btn-sm" id="search-next">↓</button>
              <button class="btn-ghost btn-sm" id="search-close">✕</button>
            </div>
            <div class="xterm-host" id="xterm-host"></div>
            <div id="stage-overlay"></div>
          </div>
          <aside class="files-drawer" id="files-drawer" style="display:none;"></aside>
        </div>
      </main>
    </div>
  `;

  document.getElementById("btn-new-instance")!.addEventListener("click", () => {
    state.modal = "create";
    renderModal();
  });

  const searchInput = document.getElementById("search-input") as HTMLInputElement;
  searchInput.addEventListener("input", () => {
    if (searchInput.value) searchAddon?.findNext(searchInput.value);
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      if (e.shiftKey) searchAddon?.findPrevious(searchInput.value);
      else searchAddon?.findNext(searchInput.value);
    } else if (e.key === "Escape") {
      state.searchOpen = false;
      document.getElementById("search-bar")!.style.display = "none";
      term?.focus();
    }
  });
  document.getElementById("search-prev")!.addEventListener("click", () => searchAddon?.findPrevious(searchInput.value));
  document.getElementById("search-next")!.addEventListener("click", () => searchAddon?.findNext(searchInput.value));
  document.getElementById("search-close")!.addEventListener("click", () => {
    state.searchOpen = false;
    document.getElementById("search-bar")!.style.display = "none";
    term?.focus();
  });
}

function renderApp(connectIfRunning: boolean): void {
  if (!state.auth?.authenticated) {
    renderLogin();
    return;
  }

  ensureWorkspaceShell();

  // Quota counter
  const quotaEl = document.getElementById("instance-quota")!;
  const runningCount = state.instances.filter((i) => i.status === "running" || i.status === "starting").length;
  quotaEl.textContent = state.limits
    ? `${state.instances.length}/${state.limits.maxInstancesPerUser} · ${runningCount} on`
    : `${state.instances.length}`;

  // Sidebar instance list
  const listEl = document.getElementById("instance-list")!;
  if (state.instances.length === 0) {
    listEl.innerHTML = `<div style="padding:18px 10px;color:var(--text-muted);font-size:12.5px;text-align:center;">
      No instances yet. Click <strong>+ New</strong> to spin up your first Linux sandbox.
    </div>`;
  } else {
    listEl.innerHTML = state.instances
      .map((inst) => {
        const active = inst.id === state.selectedId;
        const totalDisk = formatBytes(inst.diskUsageBytes + inst.workUsageBytes);
        return `
          <button class="instance-item ${active ? "active" : ""}" data-select-id="${escapeHtml(inst.id)}">
            <div class="instance-item-top">
              <span class="status-dot ${inst.status}"></span>
              <span class="instance-name">${escapeHtml(inst.name)}</span>
              <span class="badge badge-${inst.distro}">${inst.distro}</span>
            </div>
            <div class="instance-meta-row">
              <span>${inst.memoryMiB} MiB</span>
              <span>·</span>
              <span>${totalDisk}</span>
              ${inst.stats ? `<span>·</span><span>${formatUptime(inst.stats.uptimeMs)}</span>` : ""}
            </div>
          </button>
        `;
      })
      .join("");

    listEl.querySelectorAll<HTMLButtonElement>("[data-select-id]").forEach((btn) => {
      btn.addEventListener("click", () => void selectInstance(btn.dataset.selectId!));
    });
  }

  // Sidebar footer
  const user = state.auth.user!;
  const footerEl = document.getElementById("sidebar-footer")!;
  footerEl.innerHTML = `
    <div class="avatar">${escapeHtml(initials(user.name))}</div>
    <div class="user-info">
      <div class="user-name">${escapeHtml(user.name)}</div>
      <div class="user-sub">${escapeHtml(user.authMode === "oidc" ? state.auth.providerName : "Local Dev")} · @${escapeHtml(user.username)}</div>
    </div>
    <button class="btn-ghost btn-sm" id="btn-user-secrets" title="Encrypted Secret Vault">Secrets</button>
    <button class="btn-ghost btn-sm" id="btn-logout" title="Sign out">Out</button>
  `;
  document.getElementById("btn-user-secrets")!.addEventListener("click", async () => {
    try {
      state.userSecrets = (await api.listUserSecrets()).secrets;
      state.modal = "user-secrets";
      renderModal();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  });
  document.getElementById("btn-logout")!.addEventListener("click", () => void handleLogout());

  // Topbar + Tabs + Terminal Stage
  const inst = selectedInstance();
  const topbarEl = document.getElementById("topbar")!;
  const tabbarEl = document.getElementById("tabbar")!;
  const overlayEl = document.getElementById("stage-overlay")!;
  const xtermHostEl = document.getElementById("xterm-host")!;
  const filesDrawerEl = document.getElementById("files-drawer")!;

  if (!inst) {
    topbarEl.innerHTML = `
      <div class="topbar-left">
        <span class="active-title">Welcome to Kernbox</span>
      </div>
      <div class="topbar-actions">
        <button class="btn btn-primary btn-sm" id="empty-create-btn">+ Create Playground</button>
      </div>
    `;
    document.getElementById("empty-create-btn")?.addEventListener("click", () => {
      state.modal = "create";
      renderModal();
    });
    tabbarEl.style.display = "none";
    filesDrawerEl.style.display = "none";
    overlayEl.innerHTML = `
      <div class="stopped-overlay">
        <h2>Spin up a personal Linux playground</h2>
        <p style="color:var(--text-secondary);max-width:460px;margin:0;">
          Each instance runs an isolated Linux 7.x kernel with its own persistent OS overlay and <code>/work</code>
          folder stored safely on your Cloudron server.
        </p>
        <button class="btn btn-primary" id="hero-create-btn" style="margin-top:8px;">+ New Linux Instance</button>
      </div>
    `;
    document.getElementById("hero-create-btn")?.addEventListener("click", () => {
      state.modal = "create";
      renderModal();
    });
    return;
  }

  const isRunning = inst.status === "running";
  const isBusy = state.busyAction !== null || inst.status === "starting" || inst.status === "stopping";

  topbarEl.innerHTML = `
    <div class="topbar-left">
      <span class="status-dot ${inst.status}"></span>
      <span class="active-title">${escapeHtml(inst.name)}</span>
      <span class="badge badge-${inst.distro}">${inst.distro}</span>
      <div class="stat-pills">
        <span class="stat-pill">${inst.cpus} vCPU · ${inst.memoryMiB} MiB</span>
        <span class="stat-pill">OS ${formatBytes(inst.diskUsageBytes)}</span>
        <span class="stat-pill">/work ${formatBytes(inst.workUsageBytes)}</span>
        ${inst.stats ? `<span class="stat-pill">JIT ${inst.stats.jitCompiled} · up ${formatUptime(inst.stats.uptimeMs)}</span>` : ""}
        ${inst.network ? `<span class="stat-pill">net on</span>` : `<span class="stat-pill">offline</span>`}
      </div>
    </div>
    <div class="topbar-actions">
      ${
        isRunning
          ? `<button class="btn btn-sm" id="act-stop" ${isBusy ? "disabled" : ""}>Stop</button>
             <button class="btn btn-sm" id="act-restart" ${isBusy ? "disabled" : ""}>Restart</button>
             <button class="btn btn-sm" id="act-preview" title="Open guest localhost HTTP port">Preview Port</button>`
          : `<button class="btn btn-primary btn-sm" id="act-start" ${isBusy ? "disabled" : ""}>Start</button>`
      }
      <button class="btn btn-sm" id="act-files">${state.filesOpen ? "Hide /work" : "/work Files"}</button>
      <button class="btn btn-sm" id="act-secrets">Secrets${inst.secretCount > 0 ? ` (${inst.secretCount})` : ""}</button>
      <button class="btn btn-sm" id="act-clone" ${isBusy ? "disabled" : ""}>Clone</button>
      <button class="btn btn-sm" id="act-rename" ${isBusy ? "disabled" : ""}>Settings</button>
      <button class="btn btn-sm" id="act-reset" ${isBusy ? "disabled" : ""}>Reset OS</button>
      <button class="btn btn-danger btn-sm" id="act-delete" ${isBusy ? "disabled" : ""}>Delete</button>
    </div>
  `;

  document.getElementById("act-start")?.addEventListener("click", () => void handleStart(inst.id));
  document.getElementById("act-stop")?.addEventListener("click", () => void handleStop(inst.id));
  document.getElementById("act-restart")?.addEventListener("click", () => void handleRestart(inst.id));
  document.getElementById("act-clone")?.addEventListener("click", () => void handleClone(inst.id));
  document.getElementById("act-delete")?.addEventListener("click", () => void handleDelete(inst));
  document.getElementById("act-preview")?.addEventListener("click", () => {
    state.modal = "preview";
    renderModal();
  });
  document.getElementById("act-rename")?.addEventListener("click", () => {
    state.modal = "rename";
    renderModal();
  });
  document.getElementById("act-reset")?.addEventListener("click", () => {
    state.modal = "reset";
    renderModal();
  });
  document.getElementById("act-secrets")?.addEventListener("click", async () => {
    try {
      state.instanceSecrets = (await api.listInstanceSecrets(inst.id)).secrets;
      state.modal = "instance-secrets";
      renderModal();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  });
  document.getElementById("act-files")?.addEventListener("click", () => {
    state.filesOpen = !state.filesOpen;
    localStorage.setItem("kernbox:filesOpen", state.filesOpen ? "1" : "0");
    renderApp(false);
    if (state.filesOpen) void refreshFiles();
    window.setTimeout(() => fitAddon?.fit(), 50);
  });

  // Files drawer visibility
  filesDrawerEl.style.display = state.filesOpen ? "flex" : "none";
  if (state.filesOpen) {
    renderFilesDrawer();
  }

  // Terminal tabs bar
  if (isRunning) {
    tabbarEl.style.display = "flex";
    const tabsHtml = inst.terminals
      .map(
        (t) => `
        <div class="term-tab ${t.id === state.activeTabId ? "active" : ""}" data-tab-id="${escapeHtml(t.id)}">
          <span>${escapeHtml(t.title)}</span>
          ${
            inst.terminals.length > 1
              ? `<button class="term-tab-close" data-close-tab="${escapeHtml(t.id)}" title="Close shell">×</button>`
              : ""
          }
        </div>`
      )
      .join("");

    tabbarEl.innerHTML = `
      <div class="tabs-scroll">
        ${tabsHtml}
        <button class="btn-ghost btn-sm" id="btn-add-tab" title="New shell tab">+ Shell</button>
      </div>
      <div class="tabbar-tools">
        <button class="btn-ghost btn-sm" id="btn-search-toggle" title="Find in terminal">Find</button>
        <button class="btn-ghost btn-sm" id="btn-font-dec" title="Smaller font">A-</button>
        <button class="btn-ghost btn-sm" id="btn-font-inc" title="Larger font">A+</button>
        <button class="btn-ghost btn-sm" id="btn-reconnect" title="Reconnect terminal">↻</button>
        <span id="conn-pill" class="conn-pill ${state.connState}">${state.connState}</span>
      </div>
    `;

    tabbarEl.querySelectorAll<HTMLElement>("[data-tab-id]").forEach((el) => {
      el.addEventListener("click", (e) => {
        if ((e.target as HTMLElement).closest("[data-close-tab]")) return;
        const tabId = el.dataset.tabId!;
        state.activeTabId = tabId;
        renderApp(true);
      });
    });

    tabbarEl.querySelectorAll<HTMLButtonElement>("[data-close-tab]").forEach((btn) => {
      btn.addEventListener("click", () => void handleCloseTab(inst.id, btn.dataset.closeTab!));
    });

    document.getElementById("btn-add-tab")?.addEventListener("click", () => void handleNewTab(inst.id));
    document.getElementById("btn-reconnect")?.addEventListener("click", () => {
      connectTerminalWs(inst.id, state.activeTabId || "default", true);
    });
    document.getElementById("btn-font-dec")?.addEventListener("click", () => adjustFont(-1));
    document.getElementById("btn-font-inc")?.addEventListener("click", () => adjustFont(1));
    document.getElementById("btn-search-toggle")?.addEventListener("click", () => {
      state.searchOpen = !state.searchOpen;
      const bar = document.getElementById("search-bar")!;
      bar.style.display = state.searchOpen ? "flex" : "none";
      if (state.searchOpen) {
        (document.getElementById("search-input") as HTMLInputElement).focus();
      } else {
        term?.focus();
      }
    });

    overlayEl.innerHTML = "";
    mountTerminal(xtermHostEl);
    if (connectIfRunning) {
      connectTerminalWs(inst.id, state.activeTabId || "default");
    }
  } else {
    tabbarEl.style.display = "none";
    const statusLabel =
      inst.status === "starting"
        ? "Booting Linux kernel..."
        : inst.status === "stopping"
          ? "Syncing disks & shutting down..."
          : inst.status === "error"
            ? `Failed to start: ${inst.errorMessage || "Unknown error"}`
            : "Instance is stopped";

    overlayEl.innerHTML = `
      <div class="stopped-overlay">
        <div class="badge badge-${inst.distro}" style="font-size:12px;padding:3px 10px;">${inst.distro}</div>
        <h2 style="margin:4px 0 0;">${escapeHtml(inst.name)}</h2>
        <p style="color:var(--text-secondary);margin:0;">${escapeHtml(statusLabel)}</p>
        ${
          inst.status === "stopped" || inst.status === "error"
            ? `<button class="btn btn-primary" id="overlay-start-btn" style="margin-top:8px;">Start Instance</button>`
            : ""
        }
      </div>
    `;
    document.getElementById("overlay-start-btn")?.addEventListener("click", () => void handleStart(inst.id));
  }
}

function adjustFont(delta: number): void {
  state.fontSize = Math.max(11, Math.min(22, state.fontSize + delta));
  localStorage.setItem("kernbox:fontSize", String(state.fontSize));
  if (term) {
    term.options.fontSize = state.fontSize;
    fitAddon?.fit();
  }
}

async function bootstrapAuthenticated(): Promise<void> {
  state.auth = await api.authStatus();
  if (!state.auth.authenticated) {
    renderLogin();
    return;
  }
  const me = await api.me();
  state.limits = me.limits;
  await refreshInstances(true);
  if (state.filesOpen) void refreshFiles();

  if (pollTimer) window.clearInterval(pollTimer);
  pollTimer = window.setInterval(() => {
    void refreshInstances(false);
  }, 5000);
}

async function init(): Promise<void> {
  try {
    await bootstrapAuthenticated();
  } catch (err) {
    rootEl.innerHTML = `<div class="login-shell"><div class="login-card">
      <h3>Failed to reach Kernbox server</h3>
      <p style="color:var(--text-secondary);">${escapeHtml(err instanceof Error ? err.message : String(err))}</p>
    </div></div>`;
  }
}

void init();
