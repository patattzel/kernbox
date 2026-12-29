import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { formatQuota, quotaReached } from "../server/quotas.js";

import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import {
  api,
  type ApiTokenSummary,
  type AuthStatus,
  type ComputeMode,
  type DesktopBackend,
  type DesktopSizePreset,
  type DistroId,
  type DistroOption,
  type DomainRoute,
  type DomainRouteAccess,
  type EffectiveSecretSummary,
  type EgressPolicyMode,
  type InstanceSnapshotSummary,
  type InstanceView,
  type PublicShare,
  type SecretSummary,
  type SharedMountMode,
  type SshInfoResponse,
  type SwapMode,
  type TemplateBuildJob,
  type TemplateView,
  type TokenScope,
  type UserLimits,
  type WorkFileEntry,
  type WorkspaceImportJob
} from "./api";
import { STARTER_BLUEPRINT_PRESETS as BLUEPRINT_PRESETS } from "../server/blueprints";
import { revision } from "./work-sync";
import { BrowserVmManager } from "./browser-vm";
import {
  buildDesktopInstallScript,
  buildDesktopStartScript,
  isBrowserComputeSupported,
  type DesktopKeyboardLayout
} from "./desktop-keys";
import { DesktopViewController } from "./desktop-view";
import { WaylandViewController } from "./wayland-view";

const DESKTOP_TAB_ID = "__desktop__";

const K3S_STARTUP_PRESET = [
  "set -e",
  "command -v apk >/dev/null || { echo 'Use Alpine for the k3s preset'; exit 1; }",
  "sudo -n apk add --no-cache openrc iptables curl",
  "if ! command -v k3s >/dev/null; then",
  "  curl -fsSL https://get.k3s.io -o /tmp/kernbox-k3s-install.sh",
  "  INSTALL_K3S_SKIP_ENABLE=true sh /tmp/kernbox-k3s-install.sh",
  "fi",
  "guest_ip=$(ip -4 addr show dev eth0 scope global | awk '/inet / { sub(/\\/.*/, \"\", $2); print $2; exit }')",
  "case $guest_ip in 10.*) ;; *) echo 'Expected the private guest IPv4 address on eth0'; exit 1 ;; esac",
  "exec sudo -n k3s server --disable=traefik --bind-address=$guest_ip --snapshotter=native"
].join("\n");
const RUNNER_PRESET = "cd /work/runner && test -x ./act_runner && test -s .runner || { echo 'Install and register act_runner in /work/runner first'; exit 1; }\nexec ./act_runner daemon";

function startupPresets(prefix: "new" | "edit", memory: number[], cpus: number[]) {
  const field = (name: string) => document.getElementById(prefix + "-" + name) as HTMLInputElement;
  const command = field("startup-cmd");
  const hint = document.createElement("small");
  hint.setAttribute("role", "status");
  command.after(hint);
  let undo: Array<() => void> = [];
  const set = (name: string, value: string | boolean) => {
    const el = field(name);
    const key = typeof value === "boolean" ? "checked" : "value";
    const old = el[key];
    undo.push(() => { if (el[key] === value) Object.assign(el, { [key]: old }); });
    Object.assign(el, { [key]: value });
  };
  const reset = () => {
    undo.forEach(fn => fn());
    undo = [];
    hint.textContent = "";
  };
  command.addEventListener("input", reset);
  for (const preset of ["bootsh", "runner", "k3s"]) {
    field("preset-" + preset).addEventListener("click", () => {
      reset();
      if (preset === "bootsh") {
        command.value = "sh /work/boot.sh";
        return;
      }
      set("idle-policy", "keep");
      if (preset === "runner") {
        command.value = RUNNER_PRESET;
        set("autostart-boot", true);
        hint.textContent = "Install /work/runner/act_runner and register it first (.runner). Server stays on and restarts on boot.";
        return;
      }
      command.value = K3S_STARTUP_PRESET;
      hint.textContent = "Alpine with internet, sudo, 1024 MiB and 2 CPUs required. The API listens on the VM’s private eth0 address. Check nodes and system pods with sudo k3s kubectl get nodes,pods -A.";
      if (+field("mem").value < 1024) set("mem", String(memory.find(m => m >= 1024) ?? memory.at(-1)));
      if (+field("cpus").value < 2) set("cpus", String(cpus.find(c => c >= 2) ?? cpus.at(-1)));
    });
  }
}

const BRAND_SVG = `<svg class="brand-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#0f172a"/>
  <rect x="5" y="5" width="54" height="54" rx="10" fill="none" stroke="#38bdf8" stroke-width="3"/>
  <path d="M18 23l11 9-11 9" fill="none" stroke="#38bdf8" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>
  <line x1="33" y1="41" x2="46" y2="41" stroke="#34d399" stroke-width="4.5" stroke-linecap="round"/>
</svg>`;

const DOCS_URL = "https://patattzel.github.io/kernbox";

interface GuestPortMeta {
  label?: string;
  internal: boolean;
  note?: string;
}

function classifyGuestPort(port: number): GuestPortMeta {
  switch (port) {
    case 43110:
      return { label: "ZeroNetX UI", internal: false };
    case 6443:
    case 10250:
      return { label: "Kubernetes", internal: true, note: "Keep Kubernetes control ports inside the VM." };
    case 9050:
    case 9052:
      return { label: "Tor SOCKS", internal: true, note: "Internal Tor SOCKS proxy — keep private inside the VM." };
    case 9051:
    case 9053:
      return { label: "Tor Control", internal: true, note: "Internal Tor ControlPort — never expose to a web domain." };
    case 15441:
      return { label: "ZeroNetX P2P", internal: true, note: "Internal ZeroNetX P2P FileServer (uses Tor hidden services, not browser HTTP)." };
    case 22:
      return { label: "SSH", internal: true, note: "Non-HTTP SSH port." };
    case 5432:
      return { label: "PostgreSQL", internal: true, note: "Internal database port." };
    case 3306:
      return { label: "MySQL", internal: true, note: "Internal database port." };
    case 6379:
      return { label: "Redis", internal: true, note: "Internal cache port." };
    case 27017:
      return { label: "MongoDB", internal: true, note: "Internal database port." };
    case 5173:
      return { label: "Vite", internal: false };
    case 8888:
      return { label: "Jupyter", internal: false };
    case 7860:
      return { label: "Gradio", internal: false };
    case 8501:
      return { label: "Streamlit", internal: false };
    default:
      return { internal: false };
  }
}

interface SnippetItem {
  id: string;
  title: string;
  command: string;
}

const DEFAULT_SNIPPETS: SnippetItem[] = [
  { id: "sys", title: "System & vCPUs", command: 'uname -a && echo "vCPUs: $(nproc)"' },
  { id: "kbx", title: "Kernbox Host CLI Help", command: "kernbox help" },
  { id: "ports", title: "List Listening Ports", command: "kernbox ports" },
  { id: "work", title: "List /work files", command: "ls -la /work" },
  { id: "sec", title: "List Secrets (RAM)", command: "ls -la /run/kernbox/secrets" },
  { id: "tools", title: "Install git, curl & jq (Alpine)", command: "sudo apk add --no-cache git curl jq" },
  { id: "agy", title: "Patch & install Antigravity CLI", command: "kernbox-compat ~/.local/bin/agy && ~/.local/bin/agy install" },
  { id: "clear", title: "Clear screen", command: "clear" }
];

const BINARY_FILE_EXT_RE =
  /\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tgz|tar|xz|bz2|7z|rar|wasm|exe|bin|so|dll|dylib|o|a|mp4|webm|mp3|wav|ogg|woff2?|ttf|otf|eot|sqlite|db|img|iso|pyc)$/i;

function isLikelyEditableTextFile(entry: WorkFileEntry): boolean {
  if (entry.type !== "file") return false;
  if (entry.size > 512 * 1024) return false;
  return !BINARY_FILE_EXT_RE.test(entry.name);
}

function loadSnippets(): SnippetItem[] {
  try {
    const raw = localStorage.getItem("kernbox:snippets");
    if (raw) {
      const parsed = JSON.parse(raw) as SnippetItem[];
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch {
    // fallback to defaults
  }
  return [...DEFAULT_SNIPPETS];
}

function saveSnippets(list: SnippetItem[]): void {
  localStorage.setItem("kernbox:snippets", JSON.stringify(list));
}

function isMobileViewport(): boolean {
  return window.matchMedia("(max-width: 860px)").matches;
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

interface EditingFileState {
  instanceId: string;
  revision: string;
  saving?: boolean;
  path: string;
  content: string;
  size: number;
  modifiedAt: string;
  dirty: boolean;
  isNew?: boolean;
}

type SidebarSortMode = "custom" | "name" | "uptime" | "status" | "created";

function loadSidebarSort(): SidebarSortMode {
  const raw = localStorage.getItem("kernbox:sidebarSort");
  if (raw === "custom" || raw === "name" || raw === "uptime" || raw === "status" || raw === "created") {
    return raw;
  }
  return "custom";
}

function loadInstanceOrder(): string[] {
  try {
    const raw = localStorage.getItem("kernbox:instanceOrder");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    // ignore corrupted storage
  }
  return [];
}

function saveInstanceOrder(order: string[]): void {
  localStorage.setItem("kernbox:instanceOrder", JSON.stringify(order));
}

interface AppState {
  auth: AuthStatus | null;
  limits: UserLimits | null;
  unkernelVersion: string;
  distros: DistroOption[];
  templates: TemplateView[];
  templateBuilds: TemplateBuildJob[];
  activeBuildJob: TemplateBuildJob | null;
  createFromTemplateId: string | null;
  instances: InstanceView[];
  selectedId: string | null;
  activeTabId: string | null;
  connState: "disconnected" | "connecting" | "connected";
  fontSize: number;
  filesOpen: boolean;
  filesPath: string;
  files: WorkFileEntry[];
  filesLoading: boolean;
  editingFile: EditingFileState | null;
  instancePorts: number[];
  portsLoading: boolean;
  lastNotificationId: number;
  notificationsPrimed: boolean;
  searchOpen: boolean;
  sidebarOpen: boolean;
  sidebarCollapsed: boolean;
  sidebarFilter: string;
  sidebarSort: SidebarSortMode;
  instanceOrder: string[];
  moreMenuOpen: boolean;
  keybarVisible: boolean;
  ctrlArmed: boolean;
  altArmed: boolean;
  snippets: SnippetItem[];
  installPrompt: BeforeInstallPromptEvent | null;
  modal:
    | null
    | "create"
    | "import"
    | "reset"
    | "preview"
    | "snapshots"
    | "hardware"
    | "edit-file"
    | "templates"
    | "save-template"
    | "rename"
    | "user-secrets"
    | "instance-secrets"
    | "api-tokens"
    | "snippets"
    | "mobile-actions"
    | "paste"
    | "copy"
    | "migrate"
    | "ssh"
    | "git-import";
  sshInfo: SshInfoResponse | null;
  activeWorkspaceImport: WorkspaceImportJob | null;
  userSecrets: SecretSummary[];
  instanceSecrets: EffectiveSecretSummary[];
  instanceShares: PublicShare[];
  instanceDomains: DomainRoute[];
  instanceSnapshots: InstanceSnapshotSummary[];
  apiTokens: ApiTokenSummary[];
  newlyCreatedToken: string | null;
  busyAction: string | null;
}

const storedFont = Number(localStorage.getItem("kernbox:fontSize"));
const defaultFont = storedFont || (window.innerWidth <= 520 ? 12 : 14);

const state: AppState = {
  auth: null,
  limits: null,
  unkernelVersion: "",
  distros: [],
  templates: [],
  templateBuilds: [],
  activeBuildJob: null,
  createFromTemplateId: null,
  instances: [],
  selectedId: localStorage.getItem("kernbox:selectedId"),
  activeTabId: null,
  connState: "disconnected",
  fontSize: defaultFont,
  filesOpen: localStorage.getItem("kernbox:filesOpen") === "1" && !isMobileViewport(),
  filesPath: "",
  files: [],
  filesLoading: false,
  editingFile: null,
  instancePorts: [],
  portsLoading: false,
  lastNotificationId: 0,
  notificationsPrimed: false,
  searchOpen: false,
  sidebarOpen: false,
  sidebarCollapsed: localStorage.getItem("kernbox:sidebarCollapsed") === "1",
  sidebarFilter: "",
  sidebarSort: loadSidebarSort(),
  instanceOrder: loadInstanceOrder(),
  moreMenuOpen: false,
  keybarVisible: isMobileViewport() || window.matchMedia("(pointer: coarse)").matches,
  ctrlArmed: false,
  altArmed: false,
  snippets: loadSnippets(),
  installPrompt: null,
  modal: null,
  sshInfo: null,
  activeWorkspaceImport: null,
  userSecrets: [],
  instanceSecrets: [],
  instanceShares: [],
  instanceDomains: [],
  instanceSnapshots: [],
  apiTokens: [],
  newlyCreatedToken: null,
  busyAction: null
};

let templateBuildPollTimer: number | null = null;
function stopTemplateBuildPoll(): void {
  if (templateBuildPollTimer !== null) {
    window.clearInterval(templateBuildPollTimer);
    templateBuildPollTimer = null;
  }
}

async function refreshTemplates(): Promise<void> {
  try {
    const res = await api.listTemplates();
    state.templates = res.templates;
    state.templateBuilds = res.builds;
    const running = res.builds.find((b) => b.status === "running");
    state.activeBuildJob = running ?? res.builds.find(b => b.id === state.activeBuildJob?.id) ?? state.activeBuildJob;
  } catch {
    // ignore transient fetch errors
  }
}

const rootEl = document.getElementById("app")!;
let toastStackEl: HTMLDivElement | null = null;

// Terminal singleton mounted into `.xterm-host`
let term: Terminal | null = null;
let fitAddon: FitAddon | null = null;
let searchAddon: SearchAddon | null = null;
let resizeObserver: ResizeObserver | null = null;
let activeWs: WebSocket | null = null;
let activeWsKey: string | null = null;
let activeLocalTermKey: string | null = null;
let activeLocalUnsub: (() => void) | null = null;
let desktopCtrl: DesktopViewController | null = null;
let waylandCtrl: WaylandViewController | null = null;
let pollTimer: number | null = null;

const browserVms = new BrowserVmManager(
  () => {
    if (state.auth?.authenticated) {
      renderApp(false);
    }
  },
  (msg, kind) => toast(msg, kind ?? "info")
);

function toast(message: string, kind: "info" | "success" | "error" = "info"): void {
  if (!toastStackEl) {
    toastStackEl = document.createElement("div");
    toastStackEl.className = "toast-stack";
    document.body.appendChild(toastStackEl);
  }
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.setAttribute("role", kind === "error" ? "alert" : "status");
  el.title = "Click to dismiss";
  const icon = document.createElement("span");
  icon.className = "toast-icon";
  icon.textContent = kind === "success" ? "✓" : kind === "error" ? "!" : "ℹ";
  const text = document.createElement("span");
  text.textContent = message;
  el.append(icon, text);
  const timer = window.setTimeout(() => el.remove(), 4200);
  el.addEventListener("click", () => {
    window.clearTimeout(timer);
    el.remove();
  });
  toastStackEl.appendChild(el);
}

function closeActiveModal(refocusTerminal = false): void {
  if (!state.modal) return;
  if (state.modal === "templates" && !canLeaveBuilder()) return;
  if (state.modal === "edit-file") {
    if (state.editingFile?.saving) return;
    if (state.editingFile?.dirty && !window.confirm("Discard unsaved changes? Cancel to keep editing.")) {
      document.getElementById("inline-file-editor")?.focus();
      return;
    }
    state.editingFile = null;
  }
  stopTemplateBuildPoll();
  state.newlyCreatedToken = null;
  state.modal = null;
  renderModal();
  if (refocusTerminal && document.activeElement === document.body) term?.focus();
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

function effectiveInstance(raw: InstanceView): InstanceView {
  if (raw.computeMode !== "browser") return raw;
  const rec = browserVms.getRecord(raw.id);
  return {
    ...raw,
    status: rec?.status ?? "stopped",
    errorMessage: rec?.errorMessage,
    diskError: rec?.diskError,
    terminals: browserVms.getTerminalSummaries(raw.id),
    stats: browserVms.getStats(raw.id),
    displayActive: browserVms.isDisplayActive(raw.id)
  };
}

function serverRunning() {
  return state.instances.filter(i => i.computeMode === "server" && ["running","starting","waking"].includes(i.status)).length;
}

function selectedInstance(): InstanceView | null {
  const raw = state.instances.find((i) => i.id === state.selectedId) ?? null;
  return raw ? effectiveInstance(raw) : null;
}

function initials(name: string): string {
  const parts = name.trim().split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase() || "U";
}

function disconnectWs(resetTerm = true): void {
  if (activeWs) {
    activeWs.onclose = null;
    activeWs.onerror = null;
    activeWs.onmessage = null;
    activeWs.close();
    activeWs = null;
  }
  activeWsKey = null;
  if (activeLocalUnsub) {
    activeLocalUnsub();
    activeLocalUnsub = null;
  }
  activeLocalTermKey = null;
  searchAddon?.clearDecorations();
  if (resetTerm && term) {
    term.reset();
  }
  state.connState = "disconnected";
}

function disposeDesktop(): void {
  desktopCtrl?.unmount();
  waylandCtrl?.unmount();
}

function disposeTerminal(): void {
  disposeDesktop();
  disconnectWs(false);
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
  const hostEl = document.getElementById("xterm-host");
  if (hostEl) {
    hostEl.innerHTML = "";
  }
}

function sendTerminalBytes(text: string): void {
  if (activeLocalTermKey) {
    const sep = activeLocalTermKey.indexOf(":");
    const instId = activeLocalTermKey.slice(0, sep);
    const tabId = activeLocalTermKey.slice(sep + 1);
    browserVms.writeTerminal(instId, tabId, text);
    return;
  }
  if (activeWs && activeWs.readyState === WebSocket.OPEN) {
    activeWs.send(new TextEncoder().encode(text));
  }
}

function applyStickyModifiers(data: string): string {
  if (!state.ctrlArmed && !state.altArmed) return data;
  let out = data;
  if (state.ctrlArmed && data.length === 1) {
    const ch = data.toUpperCase().charCodeAt(0);
    if (ch >= 64 && ch <= 95) {
      out = String.fromCharCode(ch - 64);
    } else if (data === "?") {
      out = "\x7f";
    }
    state.ctrlArmed = false;
    updateKeybarModifiers();
  }
  if (state.altArmed && out.length > 0) {
    out = `\x1b${out}`;
    state.altArmed = false;
    updateKeybarModifiers();
  }
  return out;
}

function updateKeybarModifiers(): void {
  const ctrlBtn = document.getElementById("key-ctrl");
  const altBtn = document.getElementById("key-alt");
  ctrlBtn?.classList.toggle("armed", state.ctrlArmed);
  altBtn?.classList.toggle("armed", state.altArmed);
}

function setSidebarOpen(open: boolean): void {
  state.sidebarOpen = open;
  document.getElementById("sidebar")?.classList.toggle("open", open);
  document.getElementById("mobile-drawer-backdrop")?.classList.toggle("open", open);
}

function setSidebarCollapsed(collapsed: boolean): void {
  state.sidebarCollapsed = collapsed;
  localStorage.setItem("kernbox:sidebarCollapsed", collapsed ? "1" : "0");
  document.getElementById("workspace-root")?.classList.toggle("sidebar-collapsed", collapsed);
  renderApp(false);
  window.setTimeout(() => fitAddon?.fit(), 200);
}

function statusLabel(status: InstanceView["status"]): string {
  switch (status) {
    case "running":
      return "Running";
    case "starting":
      return "Starting…";
    case "waking":
      return "Waking…";
    case "hibernating":
      return "Hibernating…";
    case "hibernated":
      return "Hibernated";
    case "stopping":
      return "Stopping…";
    case "error":
      return "Error";
    default:
      return "Stopped";
  }
}

const STATUS_SORT_RANK: Record<InstanceView["status"], number> = {
  running: 0,
  waking: 1,
  starting: 2,
  hibernating: 3,
  hibernated: 4,
  stopping: 5,
  error: 6,
  stopped: 7
};

function sortInstancesForSidebar(list: InstanceView[]): InstanceView[] {
  const copy = [...list];
  if (state.sidebarSort === "name") {
    copy.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
    return copy;
  }
  if (state.sidebarSort === "uptime") {
    copy.sort((a, b) => {
      const aRunning = a.status === "running" ? 1 : 0;
      const bRunning = b.status === "running" ? 1 : 0;
      if (aRunning !== bRunning) return bRunning - aRunning;
      const aUp = a.stats?.uptimeMs ?? 0;
      const bUp = b.stats?.uptimeMs ?? 0;
      if (aUp !== bUp) return bUp - aUp;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
    });
    return copy;
  }
  if (state.sidebarSort === "status") {
    copy.sort((a, b) => {
      const diff = STATUS_SORT_RANK[a.status] - STATUS_SORT_RANK[b.status];
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
    });
    return copy;
  }
  if (state.sidebarSort === "created") {
    copy.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return copy;
  }
  // Custom order (drag-and-drop)
  const orderIndex = new Map<string, number>();
  state.instanceOrder.forEach((id, idx) => orderIndex.set(id, idx));
  copy.sort((a, b) => {
    const ai = orderIndex.has(a.id) ? orderIndex.get(a.id)! : Number.MAX_SAFE_INTEGER;
    const bi = orderIndex.has(b.id) ? orderIndex.get(b.id)! : Number.MAX_SAFE_INTEGER;
    if (ai !== bi) return ai - bi;
    return a.createdAt.localeCompare(b.createdAt);
  });
  return copy;
}

function moveInstanceOrder(dragId: string, targetId: string, placeAfter: boolean): void {
  if (!dragId || !targetId || dragId === targetId) return;
  const currentIds = sortInstancesForSidebar(state.instances.map(effectiveInstance)).map((i) => i.id);
  const filtered = currentIds.filter((id) => id !== dragId);
  const targetIdx = filtered.indexOf(targetId);
  if (targetIdx < 0) return;
  filtered.splice(placeAfter ? targetIdx + 1 : targetIdx, 0, dragId);
  state.instanceOrder = filtered;
  saveInstanceOrder(filtered);
  if (state.sidebarSort !== "custom") {
    state.sidebarSort = "custom";
    localStorage.setItem("kernbox:sidebarSort", "custom");
  }
  renderApp(false);
}

let tooltipEl: HTMLDivElement | null = null;
let tooltipShowTimer: number | null = null;
let tooltipActiveTarget: HTMLElement | null = null;

function hideHoverTooltip(): void {
  if (tooltipShowTimer !== null) {
    window.clearTimeout(tooltipShowTimer);
    tooltipShowTimer = null;
  }
  tooltipActiveTarget = null;
  if (tooltipEl) {
    tooltipEl.classList.remove("visible");
    tooltipEl.hidden = true;
  }
}

function setupHoverTooltips(): void {
  if (window.matchMedia("(pointer: coarse)").matches) return;
  if (!tooltipEl) {
    tooltipEl = document.createElement("div");
    tooltipEl.className = "kb-tooltip";
    tooltipEl.hidden = true;
    tooltipEl.setAttribute("role", "tooltip");
    document.body.appendChild(tooltipEl);
  }

  const findTarget = (start: EventTarget | null): HTMLElement | null => {
    let el = start instanceof HTMLElement ? start : null;
    while (el && el !== document.body) {
      if (el.hasAttribute("data-tooltip") || el.hasAttribute("title")) {
        const text = (el.getAttribute("data-tooltip") || el.getAttribute("title") || "").trim();
        if (text) return el;
      }
      el = el.parentElement;
    }
    return null;
  };

  const positionAndShow = (target: HTMLElement) => {
    if (!tooltipEl || !document.body.contains(target)) return;
    const text = (target.getAttribute("data-tooltip") || target.getAttribute("title") || "").trim();
    if (!text) return;
    // Promote native title to data-tooltip so browser doesn't render a duplicate slow tooltip
    if (target.hasAttribute("title")) {
      target.setAttribute("data-tooltip", text);
      if (!target.hasAttribute("aria-label") && !target.textContent?.trim()) {
        target.setAttribute("aria-label", text);
      }
      target.removeAttribute("title");
    }
    (target.closest("dialog") ?? document.body).appendChild(tooltipEl);
    tooltipEl.hidden = false;
    tooltipEl.textContent = text;
    tooltipEl.style.left = "-9999px";
    tooltipEl.style.top = "-9999px";
    tooltipEl.classList.add("visible");

    const rect = target.getBoundingClientRect();
    const tipRect = tooltipEl.getBoundingClientRect();
    const margin = 8;
    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(margin, Math.min(window.innerWidth - tipRect.width - margin, left));

    let top = rect.bottom + 7;
    if (top + tipRect.height > window.innerHeight - margin) {
      top = Math.max(margin, rect.top - tipRect.height - 7);
    }
    tooltipEl.style.left = `${Math.round(left)}px`;
    tooltipEl.style.top = `${Math.round(top)}px`;
  };

  document.addEventListener("mouseover", (e) => {
    const target = findTarget(e.target);
    if (!target) {
      hideHoverTooltip();
      return;
    }
    if (target === tooltipActiveTarget) return;
    hideHoverTooltip();
    tooltipActiveTarget = target;
    tooltipShowTimer = window.setTimeout(() => {
      tooltipShowTimer = null;
      if (tooltipActiveTarget === target) {
        positionAndShow(target);
      }
    }, 140);
  });

  document.addEventListener("mouseout", (e) => {
    if (!tooltipActiveTarget) return;
    const related = e.relatedTarget as Node | null;
    if (related && tooltipActiveTarget.contains(related)) return;
    hideHoverTooltip();
  });

  document.addEventListener("mousedown", hideHoverTooltip, true);
  document.addEventListener("scroll", hideHoverTooltip, true);
  window.addEventListener("blur", hideHoverTooltip);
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
    sendTerminalBytes(applyStickyModifiers(data));
  });

  term.onResize(({ cols, rows }) => {
    if (activeLocalTermKey) {
      const sep = activeLocalTermKey.indexOf(":");
      browserVms.resizeTerminal(activeLocalTermKey.slice(0, sep), activeLocalTermKey.slice(sep + 1), cols, rows);
      return;
    }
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

function connectLocalTerminal(instanceId: string, tabId: string, force = false): void {
  const key = `${instanceId}:${tabId}`;
  if (!force && activeLocalTermKey === key && activeLocalUnsub) {
    return;
  }
  disconnectWs();
  if (!term) return;
  term.reset();
  const cols = term.cols || 100;
  const rows = term.rows || 30;
  browserVms.resizeTerminal(instanceId, tabId, cols, rows);
  activeLocalTermKey = key;
  state.connState = "connected";
  updateConnBadge();
  activeLocalUnsub = browserVms.attachTerminal(instanceId, tabId, (chunk) => {
    term?.write(chunk);
  });
  fitAddon?.fit();
  term.focus();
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
  el.textContent = "Shell · " + state.connState;
}

async function refreshInstances(reconnectIfNeeded = true, initial = false): Promise<void> {
  if (!state.auth?.authenticated) return;
  try {
    const [{ instances }, { distros }] = await Promise.all([api.listInstances(), api.distros()]);
    if (!Array.isArray(instances) || !Array.isArray(distros)) throw new Error("Invalid server response");
    state.instances = instances;
    state.distros = distros;

    let selectionChanged = false;
    if (!state.selectedId || !instances.some((i) => i.id === state.selectedId)) {
      changeSelection(instances[0]?.id ?? null);
      if (state.selectedId) localStorage.setItem("kernbox:selectedId", state.selectedId);
      else localStorage.removeItem("kernbox:selectedId");
      state.activeTabId = null;
      state.filesPath = "";
      disposeTerminal();
      selectionChanged = true;
    }

    const active = selectedInstance();
    if (active) {
      if (active.status === "running") {
        const isDesktop = state.activeTabId === DESKTOP_TAB_ID && active.desktop;
        if (!isDesktop && (!state.activeTabId || !active.terminals.some((t) => t.id === state.activeTabId))) {
          state.activeTabId = active.desktop && active.desktopBackend === "wayland"
            ? DESKTOP_TAB_ID
            : active.terminals[0]?.id ?? (active.computeMode === "browser" ? null : "default");
        }
      } else {
        if (term || activeWsKey?.startsWith(`${active.id}:`) || activeLocalTermKey?.startsWith(`${active.id}:`)) {
          disposeTerminal();
        }
      }
    }

    const shouldConnect = reconnectIfNeeded || (selectionChanged && !state.busyAction && state.modal !== "create");
    renderApp(shouldConnect);
  } catch (err) {
    if (initial) throw err;
    console.error("Failed to refresh instances:", err);
  }
}

let filesRequest = 0;
let filesOwner: string | null = null;
function changeSelection(id: string | null) {
  if (id === state.selectedId) return;
  state.selectedId = id;
  filesRequest++;
  filesOwner = null;
  state.files = [];
  state.filesPath = "";
  state.filesLoading = false;
  document.getElementById("files-drawer")?.replaceChildren();
}

async function refreshFiles(): Promise<void> {
  const inst = selectedInstance();
  if (!inst || !state.filesOpen) return;
  const request = ++filesRequest;
  const path = state.filesPath;
  filesOwner = inst.id;
  const current = () => request === filesRequest && state.selectedId === inst.id && path === state.filesPath;
  state.filesLoading = true;
  state.files = [];
  renderFilesDrawer();
  try {
    if (browserVms.getRecord(inst.id)?.workDirty) await browserVms.syncWorkToServer(inst.id);
    const res = await api.listFiles(inst.id, path);
    if (current()) state.files = res.files;
  } catch (err) {
    if (current()) toast(err instanceof Error ? err.message : String(err), "error");
  } finally {
    if (current()) {
      state.filesLoading = false;
      renderFilesDrawer();
    }
  }
}

async function selectInstance(id: string): Promise<void> {
  if (state.selectedId === id) return;
  changeSelection(id);
  localStorage.setItem("kernbox:selectedId", id);
  state.activeTabId = null;
  state.filesPath = "";
  state.files = [];
  disposeTerminal();
  const inst = selectedInstance();
  if (inst && inst.status === "running") {
    state.activeTabId = inst.desktop && inst.desktopBackend === "wayland"
      ? DESKTOP_TAB_ID
      : inst.terminals[0]?.id ?? (inst.computeMode === "browser" ? (inst.desktop ? DESKTOP_TAB_ID : null) : "default");
  }
  renderApp(true);
  if (state.filesOpen) {
    void refreshFiles();
  }
}

async function handleStart(id: string, opts?: { cold?: boolean }): Promise<void> {
  const raw = state.instances.find((i) => i.id === id);
  if (opts?.cold && !window.confirm("Discard saved RAM and restart? Running processes and unsaved changes will be lost.")) return;
  const wasHibernated = raw?.status === "hibernated" && !opts?.cold;
  state.busyAction = `start:${id}`;
  renderApp(false);
  try {
    if (raw?.computeMode === "browser") {
      await browserVms.start(raw);
      changeSelection(id);
      const tabs = browserVms.getTerminalSummaries(id);
      state.activeTabId = raw.desktop ? DESKTOP_TAB_ID : tabs[0]?.id ?? null;
      toast("Local Browser-VM booted (0% server load)", "success");
    } else {
      const previousTab = wasHibernated && state.selectedId === id ? state.activeTabId : null;
      const { instance } = await api.startInstance(id, opts);
      changeSelection(id);
      state.activeTabId = previousTab && instance.terminals.some(tab => tab.id === previousTab)
        ? previousTab
        : instance.desktop ? DESKTOP_TAB_ID : "default";
      await refreshInstances(true);
      toast(wasHibernated ? "Instance woke from hibernation" : "Instance booted", "success");
    }
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
    await refreshInstances(false);
  } finally {
    state.busyAction = null;
    renderApp(true);
  }
}

async function handleHibernate(id: string): Promise<void> {
  state.busyAction = `hibernate:${id}`;
  disposeTerminal();
  renderApp(false);
  try {
    await api.hibernateInstance(id);
    await refreshInstances(false);
    toast("Instance hibernated (RAM checkpoint saved, 0 B RAM in use)", "success");
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
    await refreshInstances(false);
  } finally {
    state.busyAction = null;
    renderApp(false);
  }
}

async function handleStop(id: string): Promise<void> {
  const raw = state.instances.find((i) => i.id === id);
  state.busyAction = `stop:${id}`;
  disposeTerminal();
  renderApp(false);
  try {
    if (raw?.computeMode === "browser") {
      await browserVms.stop(id);
      if (state.filesOpen) void refreshFiles();
      toast("Browser-VM stopped & /work synced", "success");
    } else {
      await api.stopInstance(id);
      await refreshInstances(false);
      toast("Instance stopped cleanly", "success");
    }
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  } finally {
    state.busyAction = null;
    renderApp(false);
  }
}

async function handleRestart(id: string): Promise<void> {
  const raw = state.instances.find((i) => i.id === id);
  state.busyAction = `restart:${id}`;
  disposeTerminal();
  renderApp(false);
  try {
    if (raw?.computeMode === "browser") {
      await browserVms.stop(id);
      await browserVms.start(raw);
      const tabs = browserVms.getTerminalSummaries(id);
      state.activeTabId = raw.desktop ? DESKTOP_TAB_ID : tabs[0]?.id ?? null;
      toast("Browser-VM restarted", "success");
    } else {
      await api.restartInstance(id);
      state.activeTabId = raw?.desktop ? DESKTOP_TAB_ID : "default";
      await refreshInstances(true);
      toast("Instance restarted", "success");
    }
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
    changeSelection(instance.id);
    localStorage.setItem("kernbox:selectedId", instance.id);
    state.activeTabId = null;
    disposeTerminal();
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
    disposeTerminal();
    if (inst.computeMode === "browser") {
      await browserVms.resetLocalDisk(inst.id);
    }
    await api.deleteInstance(inst.id);
    state.busyAction = null;
    await refreshInstances(true);
    toast(`Deleted "${inst.name}"`, "success");
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  } finally {
    state.busyAction = null;
    renderApp(true);
  }
}

async function handleNewTab(id: string): Promise<void> {
  const inst = selectedInstance();
  try {
    const cols = term?.cols || 100;
    const rows = term?.rows || 30;
    if (inst?.computeMode === "browser") {
      const tab = await browserVms.spawnTerminal(inst, cols, rows);
      state.activeTabId = tab.id;
      renderApp(true);
    } else {
      const { terminal } = await api.spawnTerminal(id, cols, rows);
      state.activeTabId = terminal.id;
      await refreshInstances(true);
    }
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  }
}

async function handleCloseTab(id: string, tabId: string): Promise<void> {
  const inst = selectedInstance();
  try {
    if (inst?.computeMode === "browser") {
      browserVms.closeTerminal(id, tabId);
      if (state.activeTabId === tabId) {
        const remaining = browserVms.getTerminalSummaries(id);
        state.activeTabId = remaining[0]?.id ?? (inst.desktop ? DESKTOP_TAB_ID : null);
        disconnectWs();
      }
      renderApp(true);
    } else {
      await api.closeTerminal(id, tabId);
      if (state.activeTabId === tabId) {
        state.activeTabId = null;
        disconnectWs();
      }
      await refreshInstances(true);
    }
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  }
}

async function launchDesktopSession(
  inst: InstanceView,
  install: boolean,
  layout: DesktopKeyboardLayout = "us"
): Promise<void> {
  const script = install ? buildDesktopInstallScript(inst.distro, layout) : buildDesktopStartScript();
  try {
    if (inst.computeMode === "browser") {
      if (install) {
        const tab = await browserVms.runCommandInNewTab(inst, "🖥️ Xorg", script);
        state.activeTabId = tab.id;
        renderApp(true);
        toast("Installing lightweight desktop — switch back to 🖥️ Desktop once Xorg starts!", "info");
      } else {
        toast("Launching Xorg on /dev/fb0…", "info");
        const res = await browserVms.exec(inst.id, "/bin/sh", ["-c", script]);
        const out = `${res.stdout}\n${res.stderr}`.trim();
        if (out.includes("Desktop not installed yet")) {
          toast("Desktop not installed yet — click Install & Start Desktop first.", "error");
        } else if (out.includes("did not start")) {
          toast("Xorg did not start — check /tmp/xorg.log in Shell.", "error");
        } else {
          toast("Xorg desktop started on /dev/fb0", "success");
        }
      }
    } else {
      const { terminal } = await api.spawnTerminal(inst.id, 100, 30);
      if (install) {
        state.activeTabId = terminal.id;
        await refreshInstances(true);
        window.setTimeout(() => {
          sendTerminalBytes(`${script}\n`);
        }, 450);
        toast("Installing lightweight desktop in Shell — switch back to 🖥️ Desktop when Xorg starts!", "info");
      } else {
        // Connect briefly to send startx, keeping user on Desktop tab
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const tmpWs = new WebSocket(
          `${proto}//${location.host}/ws/instances/${encodeURIComponent(inst.id)}/terminals/${encodeURIComponent(terminal.id)}?cols=100&rows=30`
        );
        tmpWs.onopen = () => {
          tmpWs.send(new TextEncoder().encode(`${script}\n`));
          window.setTimeout(() => tmpWs.close(), 600);
        };
        toast("Launching Xorg on /dev/fb0…", "info");
      }
    }
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  }
}

async function launchWaylandSession(inst: InstanceView, install: boolean, appCmd = "foot"): Promise<void> {
  const safeCmd = appCmd.replace(/[\r\n\0]/g, " ").trim() || "foot";
  const installScript =
    inst.distro === "alpine"
      ? [
          'grep -q "/community" /etc/apk/repositories || sed -n "s#/main#/community#p" /etc/apk/repositories >> /etc/apk/repositories',
          "sudo apk add --no-cache foot mousepad xwayland wl-clipboard font-dejavu mesa-dri-gallium",
          "echo 'Wayland apps installed — starting foot...'",
          "wland foot"
        ].join(" && ")
      : [
          "sudo env DEBIAN_FRONTEND=noninteractive apt-get update -q",
          "sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends foot mousepad xwayland wl-clipboard libwayland-client0 libwayland-egl1 libegl1 libgles2 fonts-dejavu-core",
          "echo 'Wayland apps installed — starting foot...'",
          "wland foot"
        ].join(" && ");
  const launchCmd = safeCmd.startsWith("wland ") ? safeCmd : `wland ${safeCmd}`;
  const script = install ? installScript : `${launchCmd} >/tmp/wland-app.log 2>&1 &`;
  try {
    if (inst.computeMode === "browser") {
      if (install) {
        const tab = await browserVms.runCommandInNewTab(inst, "🪟 Wayland", script);
        state.activeTabId = tab.id;
        renderApp(true);
        toast("Installing Wayland apps — switch back to 🪟 Desktop once foot opens!", "info");
      } else {
        await browserVms.runCommandInNewTab(inst, `🪟 ${safeCmd.split(/\s+/)[0]}`, launchCmd);
        toast(`Launched \`${launchCmd}\` — window will appear in Wayland Desktop`, "success");
      }
    } else {
      const { terminal } = await api.spawnTerminal(inst.id, 100, 30);
      if (install) {
        state.activeTabId = terminal.id;
        await refreshInstances(true);
        window.setTimeout(() => {
          sendTerminalBytes(`${script}\n`);
        }, 450);
        toast("Installing Wayland apps in Shell — switch back to 🪟 Desktop when foot opens!", "info");
      } else {
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const tmpWs = new WebSocket(
          `${proto}//${location.host}/ws/instances/${encodeURIComponent(inst.id)}/terminals/${encodeURIComponent(terminal.id)}?cols=100&rows=30`
        );
        tmpWs.onopen = () => {
          tmpWs.send(new TextEncoder().encode(`${launchCmd}\n`));
          window.setTimeout(() => tmpWs.close(), 600);
        };
        toast(`Launched \`${launchCmd}\` in Wayland Desktop`, "success");
      }
    }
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

function completePostLoginRedirect(): boolean {
  const params = new URLSearchParams(window.location.search);
  const returnTo = params.get("returnTo");
  if (returnTo && returnTo.startsWith("/") && !returnTo.startsWith("//") && !returnTo.includes("\\")) {
    window.location.assign(returnTo);
    return true;
  }
  return false;
}

function renderLogin(localMode: "login" | "register" = "login"): void {
  disposeTerminal();
  const auth = state.auth!;
  const params = new URLSearchParams(window.location.search);
  const rawReturnTo = params.get("returnTo");
  const safeReturnTo =
    rawReturnTo && rawReturnTo.startsWith("/") && !rawReturnTo.startsWith("//") && !rawReturnTo.includes("\\")
      ? rawReturnTo
      : "";
  const oidcHref = safeReturnTo ? `/auth/login?returnTo=${encodeURIComponent(safeReturnTo)}` : "/auth/login";
  const showLocal = Boolean(auth.localAuthEnabled);
  const showSetup = showLocal && Boolean(auth.needsLocalSetup);
  const showRegister = showLocal && !showSetup && Boolean(auth.localSignupEnabled) && localMode === "register";

  rootEl.innerHTML = `
    <div class="login-shell">
      <div class="login-card">
        <div class="brand-lockup">
          ${BRAND_SVG}
          <div>
            <div class="brand-title">Kernbox</div>
            <div class="brand-subtitle">Self-Hosted Linux Playgrounds &amp; AI Sandboxes</div>
          </div>
        </div>
        <p class="login-desc">
          Boot isolated Alpine, Debian, or BusyBox Linux instances in under a second — with persistent
          storage, live snapshots, auto-hibernate, and MCP 2026 agent access.
        </p>

        ${
          auth.oidcEnabled
            ? `<a href="${escapeHtml(oidcHref)}" class="btn btn-primary" style="width:100%;padding:10px 14px;text-decoration:none;">
                 Sign in with ${escapeHtml(auth.providerName)}
               </a>`
            : ""
        }

        ${
          auth.oidcEnabled && showLocal
            ? `<div class="login-divider">or local account</div>`
            : ""
        }

        ${
          showSetup
            ? `<form id="local-setup-form">
                 <div style="font-size:12.5px;color:var(--accent);margin-bottom:10px;font-weight:600;">
                   First-run setup: create your local administrator account
                 </div>
                 <div class="field">
                   <label for="setup-username">Admin Username</label>
                   <input id="setup-username" class="input" type="text" required minlength="2" maxlength="32"
                     autocomplete="username" placeholder="admin" value="admin" />
                 </div>
                 <div class="field">
                   <label for="setup-display-name">Display Name (optional)</label>
                   <input id="setup-display-name" class="input" type="text" maxlength="64" placeholder="Administrator" />
                 </div>
                 <div class="field">
                   <label for="setup-password">Password (min 8 characters)</label>
                   <input id="setup-password" class="input" type="password" required minlength="8" maxlength="256"
                     autocomplete="new-password" placeholder="••••••••" />
                 </div>
                 <button type="submit" class="btn btn-primary" style="width:100%;padding:10px 14px;">
                   Create Admin Account
                 </button>
               </form>`
            : showRegister
              ? `<form id="local-register-form">
                   <div class="field">
                     <label for="reg-username">Username</label>
                     <input id="reg-username" class="input" type="text" required minlength="2" maxlength="32"
                       autocomplete="username" placeholder="alice" />
                   </div>
                   <div class="field">
                     <label for="reg-display-name">Display Name (optional)</label>
                     <input id="reg-display-name" class="input" type="text" maxlength="64" placeholder="Alice" />
                   </div>
                   <div class="field">
                     <label for="reg-password">Password (min 8 characters)</label>
                     <input id="reg-password" class="input" type="password" required minlength="8" maxlength="256"
                       autocomplete="new-password" placeholder="••••••••" />
                   </div>
                   <button type="submit" class="btn btn-primary" style="width:100%;padding:10px 14px;">
                     Create Account
                   </button>
                   <div style="margin-top:8px;text-align:center;">
                     <button type="button" class="btn btn-sm btn-ghost" id="btn-switch-local-login">Already have an account? Sign in</button>
                   </div>
                 </form>`
              : showLocal
                ? `<form id="local-login-form">
                     <div class="field">
                       <label for="local-username">Username</label>
                       <input id="local-username" class="input" type="text" required minlength="2" maxlength="32"
                         autocomplete="username" placeholder="admin" />
                     </div>
                     <div class="field">
                       <label for="local-password">Password</label>
                       <input id="local-password" class="input" type="password" required minlength="1" maxlength="256"
                         autocomplete="current-password" placeholder="••••••••" />
                     </div>
                     <button type="submit" class="btn ${auth.oidcEnabled ? "" : "btn-primary"}" style="width:100%;padding:10px 14px;">
                       Sign in
                     </button>
                     ${
                       auth.localSignupEnabled
                         ? `<div style="margin-top:8px;text-align:center;">
                              <button type="button" class="btn btn-sm btn-ghost" id="btn-switch-local-register">Create a local account</button>
                            </div>`
                         : ""
                     }
                   </form>`
                : ""
        }

        ${
          (auth.oidcEnabled || showLocal) && auth.devAuthEnabled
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
        <div class="login-footer-links">
          <span>Powered by unkernel</span>
          <a href="${DOCS_URL}/" target="_blank" rel="noopener">📖 Documentation &amp; Guides ↗</a>
        </div>
      </div>
    </div>
  `;

  document.getElementById("btn-switch-local-register")?.addEventListener("click", () => renderLogin("register"));
  document.getElementById("btn-switch-local-login")?.addEventListener("click", () => renderLogin("login"));

  (document.getElementById("local-setup-form") as HTMLFormElement | null)?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const username = (document.getElementById("setup-username") as HTMLInputElement).value.trim();
    const displayName = (document.getElementById("setup-display-name") as HTMLInputElement).value.trim() || undefined;
    const password = (document.getElementById("setup-password") as HTMLInputElement).value;
    try {
      await api.localSetup({ username, password, displayName });
      if (!completePostLoginRedirect()) {
        await bootstrapAuthenticated();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  });

  (document.getElementById("local-login-form") as HTMLFormElement | null)?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const username = (document.getElementById("local-username") as HTMLInputElement).value.trim();
    const password = (document.getElementById("local-password") as HTMLInputElement).value;
    try {
      await api.localLogin(username, password);
      if (!completePostLoginRedirect()) {
        await bootstrapAuthenticated();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  });

  (document.getElementById("local-register-form") as HTMLFormElement | null)?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const username = (document.getElementById("reg-username") as HTMLInputElement).value.trim();
    const displayName = (document.getElementById("reg-display-name") as HTMLInputElement).value.trim() || undefined;
    const password = (document.getElementById("reg-password") as HTMLInputElement).value;
    try {
      await api.localRegister({ username, password, displayName });
      if (!completePostLoginRedirect()) {
        await bootstrapAuthenticated();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  });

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
    if (!completePostLoginRedirect()) {
      await bootstrapAuthenticated();
    }
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  }
}

function renderFilesDrawer(): void {
  const drawer = document.getElementById("files-drawer");
  const inst = selectedInstance();
  if (!drawer || !inst) return;

  if (filesOwner !== inst.id && state.filesOpen) {
    void refreshFiles();
    return;
  }
  const rec = browserVms.getRecord(inst.id);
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
           Empty directory.<br/>Drop files here, click <strong>+ File</strong>, or create them at <code>/work</code>.
         </div>`
      : state.files
          .map((f) => {
            const editable = isLikelyEditableTextFile(f);
            const icon = f.type === "directory" ? "📁" : f.type === "symlink" ? "🔗" : editable ? "📝" : "📄";
            const iconTip =
              f.type === "directory"
                ? "Folder"
                : f.type === "symlink"
                  ? "Symbolic link"
                  : editable
                    ? "Editable text file"
                    : "Binary / downloadable file";
            return `
              <div class="file-row">
                <span title="${iconTip}">${icon}</span>
                <button class="file-name" data-open-type="${f.type}" data-editable="${editable ? "1" : "0"}" data-path="${escapeHtml(f.path)}" title="${editable ? `Click to edit /work/${escapeHtml(f.path)}` : escapeHtml(f.path)}">
                  ${escapeHtml(f.name)}
                </button>
                ${f.type === "file" ? `<span class="file-size">${formatBytes(f.size)}</span>` : ""}
                ${
                  f.type === "file"
                    ? `<button class="btn-ghost btn-sm" data-download-path="${escapeHtml(f.path)}" title="Download file">⬇</button>`
                    : ""
                }
                <button class="btn-ghost btn-sm" data-del-path="${escapeHtml(f.path)}" title="Delete">✕</button>
              </div>
            `;
          })
          .join("");

  drawer.innerHTML = `
    <div class="files-header">
      <div class="files-title">/work Files</div>
      <div style="display:flex;gap:4px;">
        <button class="btn btn-sm" id="btn-new-file" title="Create &amp; edit new text file">+ File</button>
        <button class="btn btn-sm" id="btn-mkdir" title="New folder">+ Dir</button>
        <button class="btn btn-sm" id="btn-upload" title="Upload file">Upload</button>
        <button class="btn-ghost btn-sm" id="btn-files-refresh" aria-label="Refresh files" title="Refresh">↻</button>
        <button class="btn-ghost btn-sm mobile-only" id="btn-files-close" title="Close">✕</button>
      </div>
      <input type="file" id="file-upload-input" multiple style="display:none;" />
    </div>
    <div class="files-hint" role="status">${escapeHtml(inst.name)}${rec ? " · " + escapeHtml(rec.workNotice ?? (rec.workSyncing ? "Syncing…" : rec.workDirty ? "Guest changes pending" : "Browser ↔ Cloudron")) : ""}</div>
    <div class="files-breadcrumb">${crumbsHtml}</div>
    <div class="files-list">${listHtml}</div>
    <div class="files-hint">
      Click a text file to edit${rec ? " · Sync to fetch external changes · 2 MiB/file, 16 MiB total" : ""}${inst.sharedMount !== "off" ? ` · <code>/shared</code> (${inst.sharedMount})` : ""}.
    </div>
  `;

  if (state.filesLoading) drawer.querySelectorAll<HTMLButtonElement>("button:not(#btn-files-close)").forEach(b => b.disabled = true);
  drawer.querySelectorAll<HTMLButtonElement>(".crumb-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.filesPath = btn.dataset.dir || "";
      void refreshFiles();
    });
  });

  drawer.querySelectorAll<HTMLButtonElement>(".file-name").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const p = btn.dataset.path || "";
      if (btn.dataset.openType === "directory") {
        state.filesPath = p;
        void refreshFiles();
      } else if (btn.dataset.openType === "file") {
        if (btn.dataset.editable === "1") {
          try {
            const request = filesRequest;
            if (browserVms.getRecord(inst.id)?.workDirty) await browserVms.syncWorkToServer(inst.id);
            const loaded = await api.readFileContent(inst.id, p);
            if (request !== filesRequest || state.modal || !state.filesOpen || inst.id !== state.selectedId) return;
            state.editingFile = {
              instanceId: inst.id,
              revision: loaded.revision,
              path: loaded.path,
              content: loaded.content,
              size: loaded.size,
              modifiedAt: loaded.modifiedAt,
              dirty: false
            };
            state.modal = "edit-file";
            renderModal();
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.toLowerCase().includes("binary") || msg.toLowerCase().includes("limit")) {
              toast(`${msg} — downloading instead`, "info");
              window.open(api.downloadUrl(inst.id, p), "_blank");
            } else {
              toast(msg, "error");
            }
          }
        } else {
          window.open(api.downloadUrl(inst.id, p), "_blank");
        }
      }
    });
  });

  drawer.querySelectorAll<HTMLButtonElement>("[data-download-path]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const p = btn.dataset.downloadPath || "";
      if (p) window.open(api.downloadUrl(inst.id, p), "_blank");
    });
  });

  drawer.querySelectorAll<HTMLButtonElement>("[data-del-path]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const p = btn.dataset.delPath || "";
      if (!window.confirm(`Delete "/work/${p}"?`)) return;
      try {
        await api.deleteFile(inst.id, p);
        await browserVms.syncWorkToServer(inst.id, true);
        await refreshFiles();
        toast("Deleted", "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
  });

  drawer.querySelector("#btn-files-refresh")?.addEventListener("click", () => void refreshFiles());
  drawer.querySelector("#btn-files-close")?.addEventListener("click", () => {
    state.filesOpen = false;
    localStorage.setItem("kernbox:filesOpen", "0");
    renderApp(false);
    window.setTimeout(() => fitAddon?.fit(), 50);
  });

  drawer.querySelector("#btn-new-file")?.addEventListener("click", () => {
    const fileName = window.prompt("New file name (e.g. app.py or boot.sh):");
    if (!fileName?.trim()) return;
    const clean = fileName.trim().replace(/^\/+/, "");
    const target = state.filesPath ? `${state.filesPath}/${clean}` : clean;
    state.editingFile = {
      instanceId: inst.id,
      revision: "new",
      path: target,
      content: "",
      size: 0,
      modifiedAt: new Date().toISOString(),
      dirty: true,
      isNew: true
    };
    state.modal = "edit-file";
    renderModal();
  });

  drawer.querySelector("#btn-mkdir")?.addEventListener("click", async () => {
    const folder = window.prompt("New folder name:");
    if (!folder?.trim()) return;
    const target = state.filesPath ? `${state.filesPath}/${folder.trim()}` : folder.trim();
    try {
      await api.mkdir(inst.id, target);
      await browserVms.syncWorkToServer(inst.id, true);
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
    if (!state.filesLoading && inst.id === state.selectedId && e.dataTransfer?.files?.length) {
      await uploadFileList(inst.id, e.dataTransfer.files);
    }
  };
}

async function uploadFileList(instanceId: string, files: FileList): Promise<void> {
  const path = state.filesPath;
  const entries = state.files;
  for (const file of Array.from(files)) {
    const target = path ? path + "/" + file.name : file.name;
    try {
      if (browserVms.isRunning(instanceId) && file.size > 2 * 1024 * 1024)
        throw new Error("Browser /work supports files up to 2 MiB.");
      const existing = entries.find(f => f.path === target);
      let expected: string | undefined = "new";
      if (existing) {
        if (!window.confirm("Replace /work/" + target + "?")) continue;
        if (existing.size <= 2 * 1024 * 1024) {
          const res = await fetch(api.downloadUrl(instanceId, target), {cache: "no-store"});
          if (!res.ok) throw new Error("Refresh the file list first.");
          expected = await revision(new Uint8Array(await res.arrayBuffer()));
        } else expected = undefined;
      }
      await api.uploadFile(instanceId, target, file, expected);
      await browserVms.syncWorkToServer(instanceId, true);
      toast(`Uploaded ${file.name}`, "success");
    } catch (err) {
      toast(`Upload failed (${file.name}): ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }
  await refreshFiles();
}

async function openSshModal(instanceId: string) {
  state.moreMenuOpen = false;
  state.sshInfo = null;
  state.modal = "ssh";
  renderApp(false);
  renderModal();
  try {
    const info = await api.getSshInfo(instanceId);
    if (state.modal !== "ssh" || state.selectedId !== instanceId) return;
    state.sshInfo = info;
    renderModal();
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), "error");
  }
}

function idlePolicy(prefix: "new" | "edit", keep: boolean, hibernate: boolean): string {
  return `<div class="field">
    <label for="${prefix}-idle-policy">When idle</label>
    <select id="${prefix}-idle-policy" class="input">
      <option value="keep" ${keep ? "selected" : ""}>Keep running</option>
      <option value="hibernate" ${!keep && hibernate ? "selected" : ""}>Hibernate · save RAM</option>
      <option value="stop" ${!keep && !hibernate ? "selected" : ""}>Stop · discard RAM</option>
    </select>
  </div>`;
}

function canLeaveBuilder(selector = ".blueprint-builder") {
  return !document.querySelector(selector + "[data-dirty]") || window.confirm("Discard your template draft? Cancel to keep editing.");
}

// Transfer drafts only within the open dialog. No registry credentials in storage.
function captureBuilder(layer: HTMLElement) {
  const forms = [...layer.querySelectorAll<HTMLDetailsElement>(".blueprint-builder")];
  const active = document.activeElement;
  const scroll = layer.querySelector(".modal")?.scrollTop;
  return () => {
    for (const old of forms) {
      const next = layer.querySelector<HTMLDetailsElement>("#" + old.id);
      if (!next) continue;
      next.open = old.open;
      Object.assign(next.dataset, old.dataset);
      for (const input of old.querySelectorAll<HTMLInputElement>("input, select, textarea")) {
        const target = next.querySelector<HTMLInputElement>("#" + input.id);
        if (!target) continue;
        target.value = input.value;
        target.disabled = input.disabled;
        if (input.type === "checkbox") target.checked = input.checked;
        if (input === active) {
          target.focus({ preventScroll: true });
          if (input.selectionStart !== null) target.setSelectionRange(input.selectionStart, input.selectionEnd);
          target.scrollTop = input.scrollTop;
        }
      }
      old.querySelectorAll("details").forEach((d,i) => { next.querySelectorAll("details")[i].open = d.open; });
      old.querySelectorAll(".preset-pill").forEach((p,i) => {
        next.querySelectorAll(".preset-pill")[i].classList.toggle("is-active", p.classList.contains("is-active"));
      });
    }
    if (scroll != null) layer.querySelector(".modal")!.scrollTop = scroll;
  };
}

let modalTrigger: HTMLElement | null = null;

function renderModal(): void {
  if (state.modal !== "templates") {
    stopTemplateBuildPoll();
  }
  let layer = document.querySelector<HTMLDialogElement>("#modal-layer");
  if (!state.modal) {
    layer?.close();
    layer?.remove();
    if (modalTrigger) {
      const target = modalTrigger.isConnected ? modalTrigger : document.getElementById(modalTrigger.id);
      target?.focus({ preventScroll: true });
      modalTrigger = null;
    }
    return;
  }
  if (!layer) {
    hideHoverTooltip();
    modalTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    layer = document.createElement("dialog");
    layer.addEventListener("cancel", e => {
      e.preventDefault();
      closeActiveModal(true);
    });
    layer.id = "modal-layer";
    document.body.appendChild(layer);
  }

  const inst = selectedInstance();

  if (state.modal === "create") {
    const limits = state.limits!;
    let chosenTemplateId: string | null =
      state.createFromTemplateId && state.templates.some((t) => t.id === state.createFromTemplateId)
        ? state.createFromTemplateId
        : null;
    state.createFromTemplateId = null;
    const initialTpl = chosenTemplateId ? state.templates.find((t) => t.id === chosenTemplateId) ?? null : null;
    let sourceMode: "base" | "template" = initialTpl ? "template" : "base";
    let chosenDistro: DistroId = initialTpl ? initialTpl.distro : "alpine";
    let chosenCompute: ComputeMode = initialTpl ? initialTpl.computeMode : "server";
    const defaultName = initialTpl
      ? `${initialTpl.name.slice(0, 32)}-${state.instances.length + 1}`
      : `playground-${state.instances.length + 1}`;
    const memOptions = [128, 256, 512, 1024, 2048].filter((m) => m >= limits.minMemoryMiB && m <= limits.maxMemoryMiB);
    if (!memOptions.includes(limits.defaultMemoryMiB)) memOptions.push(limits.defaultMemoryMiB);
    if (
      initialTpl &&
      !memOptions.includes(initialTpl.memoryMiB) &&
      initialTpl.memoryMiB >= limits.minMemoryMiB &&
      initialTpl.memoryMiB <= limits.maxMemoryMiB
    ) {
      memOptions.push(initialTpl.memoryMiB);
    }
    memOptions.sort((a, b) => a - b);
    const cpuOptions = [1, 2, 4].filter((c) => c <= limits.maxCpusPerInstance);
    if (!cpuOptions.includes(limits.defaultCpus)) cpuOptions.push(limits.defaultCpus);
    cpuOptions.sort((a, b) => a - b);
    const minDiskGiB = limits.minDiskGiB ?? 4;
    const maxDiskGiB = limits.maxDiskGiB ?? 32;
    const defaultDiskGiB = limits.defaultDiskGiB ?? 4;
    const diskOptions = [4, 8, 16, 32, 64, 128, 256].filter((g) => g >= minDiskGiB && g <= maxDiskGiB);
    if (!diskOptions.includes(defaultDiskGiB)) diskOptions.push(defaultDiskGiB);
    if (!diskOptions.includes(maxDiskGiB)) diskOptions.push(maxDiskGiB);
    if (
      initialTpl?.diskSizeGiB &&
      !diskOptions.includes(initialTpl.diskSizeGiB) &&
      initialTpl.diskSizeGiB >= minDiskGiB &&
      initialTpl.diskSizeGiB <= maxDiskGiB
    ) {
      diskOptions.push(initialTpl.diskSizeGiB);
    }
    diskOptions.sort((a, b) => a - b);
    const initialMem = initialTpl
      ? Math.max(limits.minMemoryMiB, Math.min(limits.maxMemoryMiB, initialTpl.memoryMiB))
      : limits.defaultMemoryMiB;
    const initialCpus = initialTpl
      ? Math.max(1, Math.min(limits.maxCpusPerInstance, initialTpl.cpus))
      : limits.defaultCpus;
    const initialDiskGiB = initialTpl?.diskSizeGiB
      ? Math.max(minDiskGiB, Math.min(maxDiskGiB, initialTpl.diskSizeGiB))
      : defaultDiskGiB;

    const templatesPanelHtml =
      state.templates.length > 0
        ? `<div class="distro-grid">
             ${state.templates
               .map(
                 (t) => `
               <button type="button" class="distro-card template-pick-card ${t.id === chosenTemplateId ? "selected" : ""}" data-template-id="${escapeHtml(t.id)}">
                 <div class="distro-card-head">
                   <span>📦 ${escapeHtml(t.name)}</span>
                   <span class="badge badge-${t.distro}">${escapeHtml(t.distro)}${t.shared ? " · Shared" : ""}</span>
                 </div>
                 <div class="distro-card-desc">${escapeHtml(t.description || `Golden image (${formatBytes(t.diskBytes)} / ${t.diskSizeGiB ?? 4} GiB)`)}${t.startupCommand ? " · ⚡ startup" : ""}</div>
               </button>`
               )
               .join("")}
           </div>
           <label class="checkbox-row" id="new-tpl-work-wrap" style="margin-top:8px;display:${initialTpl?.includeWork ? "flex" : "none"};">
             <input type="checkbox" id="new-tpl-include-work" checked />
             <span>Copy template's <code>/work</code> skeleton files</span>
           </label>
           <div style="display:flex;justify-content:flex-end;margin-top:6px;">
             <button type="button" class="btn btn-sm btn-ghost" id="new-open-templates">Manage / Build Templates →</button>
           </div>`
        : `<div class="template-empty">
             <div style="margin-bottom:8px;">No custom templates yet. Build a reusable golden image with <code>git</code>, <code>uv</code>, Go CLI tools, or OpenTerminal — or save any configured instance as a template.</div>
             <button type="button" class="btn btn-sm btn-primary" id="new-open-templates">📦 Open Blueprint Builder</button>
           </div>`;

    const advOpen = Boolean(initialTpl && (initialTpl.keepAlive || initialTpl.startupCommand));

    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-flex">
          <div class="modal-head">
            <div class="modal-head-title">
              <h3>Create instance</h3>
            </div>
            <button type="button" class="btn-icon" id="modal-close-x" aria-label="Close">✕</button>
          </div>
          <form id="create-form">
            <div class="modal-scroll">
              <div class="field">
                <label for="new-name">Instance Name</label>
                <input id="new-name" autofocus class="input" type="text" required maxlength="48" value="${escapeHtml(defaultName)}" placeholder="e.g. VpTechops or python-lab" />
              </div>

              <div class="field">
                <label>Image Source</label>
                <div class="seg-tabs" role="tablist">
                  <button type="button" class="seg-tab ${sourceMode === "base" ? "active" : ""}" id="src-tab-base" role="tab" aria-selected="${sourceMode === "base"}">
                    💿 Base OS
                  </button>
                  <button type="button" class="seg-tab ${sourceMode === "template" ? "active" : ""}" id="src-tab-template" role="tab" aria-selected="${sourceMode === "template"}">
                    📦 Custom Templates${state.templates.length > 0 ? ` (${state.templates.length})` : ""}
                  </button>
                </div>

                <div id="src-panel-base" style="display:${sourceMode === "base" ? "block" : "none"};">
                  <div class="distro-grid">
                    ${state.distros
                      .map(
                        (d) => `
                      <button type="button" class="distro-card base-distro-card ${!chosenTemplateId && d.id === chosenDistro ? "selected" : ""}" data-distro="${d.id}">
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

                <div id="src-panel-template" style="display:${sourceMode === "template" ? "block" : "none"};">
                  ${templatesPanelHtml}
                </div>
              </div>

              <div class="field">
                <label>Compute Runtime</label>
                <div class="runtime-grid">
                  <button type="button" class="runtime-card ${chosenCompute === "server" ? "selected" : ""}" data-compute="server">
                    <div class="runtime-card-head">
                      <span>☁️ Server</span>
                      <span class="badge badge-alpine">Hosted</span>
                    </div>
                    <div class="runtime-card-desc">MCP, REST /exec, public shares &amp; NetBird</div>
                  </button>
                  <button type="button" class="runtime-card ${chosenCompute === "browser" ? "selected" : ""}" data-compute="browser">
                    <div class="runtime-card-head">
                      <span>💻 Browser</span>
                      <span class="badge ${isBrowserComputeSupported().ok ? "badge-teal" : "badge-muted"}">${isBrowserComputeSupported().ok ? "Local CPU" : "Chrome / Firefox"}</span>
                    </div>
                    <div class="runtime-card-desc">${isBrowserComputeSupported().ok ? "0% server load, local 60 FPS desktop, OPFS &amp; /work sync" : "Needs WebAssembly JSPI (Chrome 137+ / Firefox 139+)"}</div>
                  </button>
                </div>
              </div>

              <div class="form-grid-3">
                <div class="field">
                  <label for="new-mem">Guest Memory</label>
                  <select id="new-mem" class="input">
                    ${memOptions
                      .map((m) => `<option value="${m}" ${m === initialMem ? "selected" : ""}>${m} MiB</option>`)
                      .join("")}
                  </select>
                </div>
                <div class="field">
                  <label for="new-cpus">vCPUs (SMP)</label>
                  <select id="new-cpus" class="input">
                    ${cpuOptions
                      .map(
                        (c) =>
                          `<option value="${c}" ${c === initialCpus ? "selected" : ""}>${c} ${c === 1 ? "CPU" : "CPUs"}</option>`
                      )
                      .join("")}
                  </select>
                </div>
                <div class="field" id="new-disk-wrap" title="Sparse ext4 OS overlay size (only written blocks use real host space)">
                  <label for="new-disk">OS Disk (Sparse)</label>
                  <select id="new-disk" class="input">
                    ${diskOptions
                      .map(
                        (g) =>
                          `<option value="${g}" ${g === initialDiskGiB ? "selected" : ""}>${g} GiB</option>`
                      )
                      .join("")}
                  </select>
                </div>
              </div>
              <div class="field" style="margin-bottom:8px;">
                <label for="new-swap-mode">Guest Swap (prevents OOM on builds &amp; Desktop)</label>
                <select id="new-swap-mode" class="input">
                  <option value="zram" ${!initialTpl?.swapMode || initialTpl.swapMode === "zram" ? "selected" : ""}>zram · 50% RAM</option>
                  <option value="zswap" ${initialTpl?.swapMode === "zswap" ? "selected" : ""}>zswap · 100% RAM + disk</option>
                  <option value="off" ${initialTpl?.swapMode === "off" ? "selected" : ""}>Off — No swap</option>
                </select>
              </div>

              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin:2px 0 6px;flex-wrap:wrap;">
                <label class="checkbox-row" style="margin:0;">
                  <input type="checkbox" id="new-desktop" ${initialTpl?.desktop ? "checked" : ""} />
                  <span>🖥️ Graphical Desktop</span>
                </label>
                <div id="desktop-options">
                  <label for="new-desktop-backend">Desktop backend</label>
                  <select id="new-desktop-backend" class="input" style="width:auto;padding:4px 8px;font-size:12px;" title="Display backend: Framebuffer (/dev/fb0 Xorg + Computer-Use) or Wayland (wland multi-window compositor)">
                    <option value="fbdev" ${!initialTpl || initialTpl.desktopBackend !== "wayland" ? "selected" : ""}>Framebuffer (/dev/fb0 · Xorg)</option>
                    <option value="wayland" ${initialTpl?.desktopBackend === "wayland" ? "selected" : ""}>🪟 Wayland (wland Multi-Window)</option>
                  </select>
                  <label for="new-desktop-size">Resolution</label>
                  <select id="new-desktop-size" class="input" style="width:auto;padding:4px 8px;font-size:12px;">
                    <option value="800x600" ${initialTpl?.desktopSize === "800x600" ? "selected" : ""}>800×600</option>
                    <option value="1024x640" ${!initialTpl || initialTpl.desktopSize === "1024x640" ? "selected" : ""}>1024×640</option>
                    <option value="1280x720" ${initialTpl?.desktopSize === "1280x720" ? "selected" : ""}>1280×720</option>
                  </select>
                </div>
              </div>
              <label class="checkbox-row">
                <input type="checkbox" id="new-net" ${initialTpl ? (initialTpl.network ? "checked" : "") : "checked"} />
                <span>Enable internet access (SSRF-safe proxy)</span>
              </label>

              <div id="new-browser-only-opts" style="display:${chosenCompute === "browser" ? "block" : "none"};margin:8px 0;padding:10px 12px;border-radius:9px;background:var(--bg-root);border:1px solid var(--border);">
                <div style="font-size:11.5px;font-weight:600;color:var(--text-secondary);margin-bottom:4px;">💻 Browser Hardware &amp; Media (loaded on demand)</div>
                <label class="checkbox-row" style="margin:4px 0;">
                  <input type="checkbox" id="new-browser-gpu" ${initialTpl?.browserGpu ? "checked" : ""} />
                  <span>⚡ WebGL2 GPU / Vulkan (WebGPU) / VA-API video</span>
                </label>
                <label class="checkbox-row" style="margin:4px 0;">
                  <input type="checkbox" id="new-browser-audio" ${initialTpl ? (initialTpl.browserAudio ? "checked" : "") : "checked"} />
                  <span>🔊 Sound Card (Web Audio playback &amp; microphone)</span>
                </label>
                <label class="checkbox-row" style="margin:4px 0;">
                  <input type="checkbox" id="new-browser-camera" ${initialTpl?.browserCamera ? "checked" : ""} />
                  <span>📷 V4L2 Webcam (<code>/dev/video0</code>, prompted on use)</span>
                </label>
                <div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:6px;padding-top:6px;border-top:1px dashed var(--border);">
                  <label class="checkbox-row" style="margin:2px 0;">
                    <input type="checkbox" id="new-browser-serial" ${initialTpl?.browserSerial ? "checked" : ""} />
                    <span>🔌 Web Serial (<code>/dev/ttyACM0</code>)</span>
                  </label>
                  <label class="checkbox-row" style="margin:2px 0;">
                    <input type="checkbox" id="new-browser-usb" ${initialTpl?.browserUsb ? "checked" : ""} />
                    <span>🔌 WebUSB</span>
                  </label>
                  <label class="checkbox-row" style="margin:2px 0;">
                    <input type="checkbox" id="new-browser-bt" ${initialTpl?.browserBluetooth ? "checked" : ""} />
                    <span>📶 Web Bluetooth (BLE)</span>
                  </label>
                </div>
              </div>

              <div id="new-server-only-opts" style="display:${chosenCompute === "browser" ? "none" : "block"};">
                <details class="collapsible-section" id="new-adv-details" ${advOpen ? "open" : ""}>
                  <summary>⚙ Advanced · Sharing, idle behavior &amp; restart</summary>
                  <div class="collapsible-body">
                    <div class="field" style="margin-top:6px;margin-bottom:8px;">
                      <label for="new-shared-mount">📂 Per-User Shared Folder (<code>/shared</code> across your VMs)</label>
                      <select id="new-shared-mount" class="input">
                        <option value="off" ${!initialTpl?.sharedMount || initialTpl.sharedMount === "off" ? "selected" : ""}>Off (fully isolated)</option>
                        <option value="ro" ${initialTpl?.sharedMount === "ro" ? "selected" : ""}>Read-Only (/shared mounted ro)</option>
                        <option value="rw" ${initialTpl?.sharedMount === "rw" ? "selected" : ""}>Read-Write (/shared mounted rw)</option>
                      </select>
                    </div>
                    <label class="checkbox-row" style="margin-bottom:6px;">
                      <input type="checkbox" id="new-allow-guest-share" ${initialTpl?.allowGuestShare ? "checked" : ""} />
                      <span>Allow guest CLI (<code>kernbox share</code>) to publish public <code>/share/</code> links</span>
                    </label>
                    ${idlePolicy("new", Boolean(initialTpl?.keepAlive), Boolean(limits.defaultAutoHibernate))}
              <label class="checkbox-row">
                      <input type="checkbox" id="new-wake-on-request" checked />
                      <span>⚡ Wake automatically on HTTP / WebSocket / MCP traffic</span>
                    </label>
                    <div class="field" style="margin-top:6px;margin-bottom:6px;">
                      <label for="new-idle-timeout">Idle Timeout Override (minutes, optional)</label>
                      <input id="new-idle-timeout" class="input" type="number" min="1" max="1440" placeholder="Server default (${state.limits?.idleTimeoutMinutes ?? 30} min)" />
                    </div>
                    <label class="checkbox-row">
                      <input type="checkbox" id="new-autostart-boot" />
                      <span>Auto-start after app / container restart</span>
                    </label>

                  </div>
                </details>
              </div>

                    <div class="field" style="margin-top:8px;margin-bottom:0;">
                      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:5px;flex-wrap:wrap;">
                        <label for="new-startup-cmd" style="margin:0;">Startup Command (optional)</label>
                        <div style="display:flex;gap:4px;flex-wrap:wrap;">
                          <button type="button" class="btn btn-sm" id="new-preset-bootsh" title="Run /work/boot.sh">/work/boot.sh</button>
                          <button type="button" class="btn btn-sm" id="new-preset-runner" title="Start Gitea act_runner">Gitea Runner</button>
                          <button type="button" class="btn btn-sm" id="new-preset-k3s" title="Single-node k3s Kubernetes cluster (needs 2+ vCPUs &amp; >=1024 MiB RAM)">☸️ k3s</button>
                        </div>
                      </div>
                      <textarea id="new-startup-cmd" class="input" rows="2" placeholder="e.g. sh /work/boot.sh" autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false">${escapeHtml(initialTpl?.startupCommand || "")}</textarea>
                    </div>
              <label class="checkbox-row" style="margin-top:12px;">
                <input type="checkbox" id="new-autostart" checked />
                <span>Start instance immediately</span>
              </label>
            </div>
            <div class="modal-actions" style="flex-wrap:wrap">
              <small id="new-summary" aria-live="polite"></small>
              <button type="button" class="btn" id="modal-cancel">Cancel</button>
              <button type="submit" class="btn btn-primary" id="create-submit">Create Instance</button>
            </div>
          </form>
        </div>
      </div>
    `;

    let preferredStart = true;
    const startNow = document.getElementById("new-autostart") as HTMLInputElement;
    startNow.addEventListener("change", () => { preferredStart = startNow.checked; });
    const updateSummary = () => {
      const customRoot = sourceMode === "template" && state.templates.some(t => t.id === chosenTemplateId && t.customDistroFile);
      const local = layer!.querySelector<HTMLButtonElement>('[data-compute="browser"]');
      if (local) {
        local.disabled = customRoot;
        local.title = customRoot ? "OCI images require server compute" : "";
      }
      const full = chosenCompute === "server" && quotaReached(serverRunning(), limits.maxRunningPerUser);
      if (startNow.disabled !== full) {
        startNow.checked = !full && preferredStart;
        startNow.disabled = full;
      }
      const submit = document.getElementById("create-submit") as HTMLButtonElement;
      if (!submit.disabled) submit.textContent = full ? "Create stopped" : "Create Instance";
      for (const card of layer!.querySelectorAll(".base-distro-card, .template-pick-card, .runtime-card")) {
        card.setAttribute("aria-pressed", String(card.classList.contains("selected")));
      }
      const desktopOptions = document.getElementById("desktop-options")!;
      desktopOptions.hidden = !(document.getElementById("new-desktop") as HTMLInputElement).checked;
      const value = (id: string) => (document.getElementById(id) as HTMLInputElement).value;
      const checked = (id: string) => (document.getElementById(id) as HTMLInputElement).checked;
      const policy = value("new-idle-policy");
      const minutes = Number(value("new-idle-timeout") || limits.idleTimeoutMinutes);
      const idle = policy === "keep" || !minutes ? "keep running" : `${policy} after ${minutes} min idle`;
      const summary = document.getElementById("new-summary");
      if (summary) summary.textContent = [
        `${value("new-mem")} MiB RAM`, checked("new-net") ? "online" : "offline",
        full ? (customRoot ? "Server full · start later" : "Server full · start later or choose Browser") : checked("new-autostart") ? "start now" : "start later",
        chosenCompute === "server" ? idle : "browser",
        chosenCompute === "server" && checked("new-autostart-boot") ? "restart on boot" : ""
      ].filter(Boolean).join(" · ");
    };
    const form = layer.querySelector("form")!;
    form.addEventListener("input", updateSummary);
    form.addEventListener("change", updateSummary);
    form.addEventListener("click", () => queueMicrotask(() => { if (form.isConnected) updateSummary(); }));
    updateSummary();
    const syncRuntimeVisibility = () => {
      layer!.querySelectorAll<HTMLButtonElement>(".runtime-card").forEach((c) => {
        c.classList.toggle("selected", c.dataset.compute === chosenCompute);
      });
      const srvOnly = document.getElementById("new-server-only-opts");
      if (srvOnly) srvOnly.style.display = chosenCompute === "browser" ? "none" : "block";
      const brwOnly = document.getElementById("new-browser-only-opts");
      if (brwOnly) brwOnly.style.display = chosenCompute === "browser" ? "block" : "none";
      const diskSel = document.getElementById("new-disk") as HTMLSelectElement | null;
      if (diskSel) diskSel.disabled = chosenCompute === "browser";
    };
    syncRuntimeVisibility();

    const applyTemplateSelection = (tpl: TemplateView, cardEl?: HTMLElement | null) => {
      chosenTemplateId = tpl.id;
      chosenDistro = tpl.distro;
      chosenCompute = tpl.computeMode;
      layer!.querySelectorAll(".template-pick-card").forEach((c) => c.classList.remove("selected"));
      cardEl?.classList.add("selected");
      syncRuntimeVisibility();
      (document.getElementById("new-autostart-boot") as HTMLInputElement).checked = false;
      const memSel = document.getElementById("new-mem") as HTMLSelectElement | null;
      if (memSel) {
        const targetMem = memOptions.find((m) => m >= tpl.memoryMiB) ?? memOptions[memOptions.length - 1];
        if (targetMem) memSel.value = String(targetMem);
      }
      const cpuSel = document.getElementById("new-cpus") as HTMLSelectElement | null;
      if (cpuSel) {
        const targetCpu = cpuOptions.find((c) => c >= tpl.cpus) ?? cpuOptions[cpuOptions.length - 1];
        if (targetCpu) cpuSel.value = String(targetCpu);
      }
      const swapSel = document.getElementById("new-swap-mode") as HTMLSelectElement | null;
      if (swapSel) swapSel.value = tpl.swapMode || "zram";
      const diskSel = document.getElementById("new-disk") as HTMLSelectElement | null;
      if (diskSel) {
        const tplDisk = tpl.diskSizeGiB ?? minDiskGiB;
        const targetDisk = diskOptions.find((g) => g >= tplDisk) ?? diskOptions[diskOptions.length - 1];
        if (targetDisk) diskSel.value = String(targetDisk);
        Array.from(diskSel.options).forEach((opt) => {
          opt.disabled = Number(opt.value) < tplDisk;
        });
      }
      (document.getElementById("new-desktop") as HTMLInputElement).checked = tpl.desktop;
      (document.getElementById("new-desktop-size") as HTMLSelectElement).value = tpl.desktopSize;
      const backendSel = document.getElementById("new-desktop-backend") as HTMLSelectElement | null;
      if (backendSel) backendSel.value = tpl.desktopBackend === "wayland" ? "wayland" : "fbdev";
      (document.getElementById("new-net") as HTMLInputElement).checked = tpl.network;
      (document.getElementById("new-idle-policy") as HTMLSelectElement).value = tpl.keepAlive ? "keep" : limits.defaultAutoHibernate ? "hibernate" : "stop";
      (document.getElementById("new-startup-cmd") as HTMLTextAreaElement).value = tpl.startupCommand || "";
      const sharedSel = document.getElementById("new-shared-mount") as HTMLSelectElement | null;
      if (sharedSel) sharedSel.value = tpl.sharedMount || "off";
      const guestShareCb = document.getElementById("new-allow-guest-share") as HTMLInputElement | null;
      if (guestShareCb) guestShareCb.checked = Boolean(tpl.allowGuestShare);
      const workWrap = document.getElementById("new-tpl-work-wrap");
      if (workWrap) workWrap.style.display = tpl.includeWork ? "flex" : "none";
      const advDet = document.getElementById("new-adv-details") as HTMLDetailsElement | null;
      if (advDet && (tpl.keepAlive || tpl.startupCommand || tpl.allowGuestShare || (tpl.sharedMount && tpl.sharedMount !== "off"))) advDet.open = true;
    };

    const setSourceMode = (mode: "base" | "template") => {
      sourceMode = mode;
      const tabBase = document.getElementById("src-tab-base");
      const tabTpl = document.getElementById("src-tab-template");
      const panelBase = document.getElementById("src-panel-base");
      const panelTpl = document.getElementById("src-panel-template");
      tabBase?.classList.toggle("active", mode === "base");
      tabBase?.setAttribute("aria-selected", String(mode === "base"));
      tabTpl?.classList.toggle("active", mode === "template");
      tabTpl?.setAttribute("aria-selected", String(mode === "template"));
      if (panelBase) panelBase.style.display = mode === "base" ? "block" : "none";
      if (panelTpl) panelTpl.style.display = mode === "template" ? "block" : "none";
      if (mode === "base") {
        if (chosenTemplateId) {
          const startup = document.getElementById("new-startup-cmd") as HTMLTextAreaElement;
          const previous = state.templates.find(t => t.id === chosenTemplateId);
          if (startup.value === previous?.startupCommand) startup.value = "";
        }
        chosenTemplateId = null;
        const diskSel = document.getElementById("new-disk") as HTMLSelectElement | null;
        if (diskSel) {
          Array.from(diskSel.options).forEach((opt) => {
            opt.disabled = false;
          });
        }
        layer!.querySelectorAll<HTMLButtonElement>(".base-distro-card").forEach((c) => {
          c.classList.toggle("selected", c.dataset.distro === chosenDistro);
        });
      } else if (state.templates.length > 0 && !chosenTemplateId) {
        const firstCard = layer!.querySelector<HTMLButtonElement>(".template-pick-card");
        const firstTpl = state.templates[0];
        if (firstTpl) applyTemplateSelection(firstTpl, firstCard);
      }
    };

    layer.querySelector("#src-tab-base")?.addEventListener("click", () => setSourceMode("base"));
    layer.querySelector("#src-tab-template")?.addEventListener("click", () => setSourceMode("template"));

    layer.querySelectorAll<HTMLButtonElement>(".runtime-card").forEach((card) => {
      card.addEventListener("click", () => {
        chosenCompute = (card.dataset.compute as ComputeMode) || "server";
        syncRuntimeVisibility();
      });
    });

    const ensureDesktopMem = () => {
      const desktopChecked = (document.getElementById("new-desktop") as HTMLInputElement | null)?.checked;
      if (!desktopChecked) return;
      const desired = chosenDistro === "debian" ? 1024 : 512;
      const memSel = document.getElementById("new-mem") as HTMLSelectElement | null;
      if (memSel && Number(memSel.value) < desired) {
        const target = memOptions.find((m) => m >= desired) ?? memOptions[memOptions.length - 1];
        if (target) memSel.value = String(target);
      }
    };

    layer.querySelectorAll<HTMLButtonElement>(".template-pick-card").forEach((card) => {
      card.addEventListener("click", () => {
        const tid = card.dataset.templateId || null;
        const tpl = state.templates.find((t) => t.id === tid);
        if (!tpl) return;
        applyTemplateSelection(tpl, card);
      });
    });

    layer.querySelectorAll<HTMLButtonElement>(".base-distro-card").forEach((card) => {
      card.addEventListener("click", () => {
        chosenTemplateId = null;
        chosenDistro = card.dataset.distro as DistroId;
        layer!.querySelectorAll(".base-distro-card").forEach((c) => c.classList.remove("selected"));
        card.classList.add("selected");
        const gpuCb = document.getElementById("new-browser-gpu") as HTMLInputElement | null;
        if (gpuCb && chosenDistro === "debian") gpuCb.checked = true;
        ensureDesktopMem();
      });
    });

    layer.querySelector("#new-open-templates")?.addEventListener("click", async () => {
      await refreshTemplates();
      state.modal = "templates";
      renderModal();
    });

    layer.querySelector("#modal-cancel")?.addEventListener("click", () => closeActiveModal());
    layer.querySelector("#modal-close-x")?.addEventListener("click", () => closeActiveModal());

    layer.querySelector("#new-desktop")?.addEventListener("change", () => {
      ensureDesktopMem();
    });

    startupPresets("new", memOptions, cpuOptions);
    layer.querySelector("#create-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (sourceMode === "template" && !chosenTemplateId) {
        toast("Select a custom template or switch to Base OS.", "error");
        return;
      }
      const submitBtn = document.getElementById("create-submit") as HTMLButtonElement;
      const name = (document.getElementById("new-name") as HTMLInputElement).value.trim();
      const memoryMiB = Number((document.getElementById("new-mem") as HTMLSelectElement).value);
      const cpus = Number((document.getElementById("new-cpus") as HTMLSelectElement).value);
      const swapMode = ((document.getElementById("new-swap-mode") as HTMLSelectElement)?.value || "zram") as SwapMode;
      const diskSizeGiB =
        chosenCompute === "server"
          ? Number((document.getElementById("new-disk") as HTMLSelectElement)?.value || defaultDiskGiB)
          : undefined;
      const desktop = (document.getElementById("new-desktop") as HTMLInputElement).checked;
      const desktopSize = (document.getElementById("new-desktop-size") as HTMLSelectElement).value as DesktopSizePreset;
      const desktopBackend = ((document.getElementById("new-desktop-backend") as HTMLSelectElement)?.value || "fbdev") as DesktopBackend;
      const browserGpu = (document.getElementById("new-browser-gpu") as HTMLInputElement).checked;
      const browserAudio = (document.getElementById("new-browser-audio") as HTMLInputElement).checked;
      const browserCamera = (document.getElementById("new-browser-camera") as HTMLInputElement).checked;
      const browserSerial = (document.getElementById("new-browser-serial") as HTMLInputElement).checked;
      const browserUsb = (document.getElementById("new-browser-usb") as HTMLInputElement).checked;
      const browserBluetooth = (document.getElementById("new-browser-bt") as HTMLInputElement).checked;
      const network = (document.getElementById("new-net") as HTMLInputElement).checked;
      const sharedMount =
        chosenCompute === "server"
          ? (((document.getElementById("new-shared-mount") as HTMLSelectElement)?.value || "off") as SharedMountMode)
          : "off";
      const allowGuestShare =
        chosenCompute === "server" &&
        Boolean((document.getElementById("new-allow-guest-share") as HTMLInputElement | null)?.checked);
      const keepAlive = chosenCompute === "server" && (document.getElementById("new-idle-policy") as HTMLSelectElement).value === "keep";
      const autoHibernate =
        chosenCompute === "server" && (document.getElementById("new-idle-policy") as HTMLSelectElement).value === "hibernate";
      const wakeOnRequest =
        chosenCompute === "server"
          ? ((document.getElementById("new-wake-on-request") as HTMLInputElement | null)?.checked ?? true)
          : false;
      const rawIdleTimeout = (document.getElementById("new-idle-timeout") as HTMLInputElement | null)?.value.trim() || "";
      const parsedIdleTimeout = rawIdleTimeout ? Number.parseInt(rawIdleTimeout, 10) : NaN;
      const idleTimeoutMinutes =
        chosenCompute === "server" && Number.isFinite(parsedIdleTimeout) && parsedIdleTimeout >= 1
          ? Math.min(1440, parsedIdleTimeout)
          : undefined;
      const autoStartOnBoot = chosenCompute === "server" && (document.getElementById("new-autostart-boot") as HTMLInputElement).checked;
      const startupCommand = (document.getElementById("new-startup-cmd") as HTMLTextAreaElement).value.trim();
      const autoStart = (document.getElementById("new-autostart") as HTMLInputElement).checked;
      const includeTemplateWork =
        (document.getElementById("new-tpl-include-work") as HTMLInputElement | null)?.checked ?? true;

      submitBtn.disabled = true;
      submitBtn.textContent = autoStart ? "Creating & booting..." : "Creating...";
      try {
        const { instance, startError } = await api.createInstance({
          name,
          distro: chosenDistro,
          ...(sourceMode === "template" && chosenTemplateId ? { templateId: chosenTemplateId, includeTemplateWork } : {}),
          computeMode: chosenCompute,
          desktop,
          desktopSize,
          desktopBackend,
          browserGpu,
          browserAudio,
          browserCamera,
          browserSerial,
          browserUsb,
          browserBluetooth,
          memoryMiB,
          cpus,
          swapMode,
          ...(diskSizeGiB ? { diskSizeGiB } : {}),
          network,
          sharedMount,
          allowGuestShare,
          keepAlive,
          autoHibernate,
          ...(idleTimeoutMinutes !== undefined ? { idleTimeoutMinutes } : {}),
          wakeOnRequest,
          autoStartOnBoot,
          startupCommand,
          autoStart: chosenCompute === "server" ? autoStart : false
        });
        state.modal = null;
        renderModal();
        changeSelection(instance.id);
        localStorage.setItem("kernbox:selectedId", instance.id);
        state.activeTabId = autoStart ? (desktop ? DESKTOP_TAB_ID : chosenCompute === "browser" ? null : "default") : null;
        disposeTerminal();
        await refreshInstances(chosenCompute === "server" && autoStart);
        if (startError) {
          toast("Created " + instance.name + " · start failed. Retry with Start. " + startError, "error");
        } else if (chosenCompute === "browser" && autoStart) {
          await handleStart(instance.id);
        } else {
          toast(`Created "${instance.name}"${sourceMode === "template" && chosenTemplateId ? " from template" : ""}`, "success");
        }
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
      disposeTerminal();
      try {
        if (inst.computeMode === "browser") {
          await browserVms.resetLocalDisk(inst.id);
        }
        await api.resetInstance(inst.id, keepWork);
        await refreshInstances(false);
        if (state.filesOpen) void refreshFiles();
        toast(`Reset "${inst.name}" cleanly`, "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
  } else if (state.modal === "import") {
    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal">
          <h3>Import Linux Playground</h3>
          <p style="color:var(--text-secondary);font-size:13px;margin:0 0 12px;">
            Upload a previously exported <code>.kernbox.tar.gz</code> archive to restore its OS overlay, <code>/work</code> files, and startup settings as a new instance.
          </p>
          <form id="import-form">
            <div class="field">
              <label for="import-file">Kernbox Archive (.kernbox.tar.gz)</label>
              <input id="import-file" class="input" type="file" accept=".gz,.tar.gz,application/gzip,application/x-gzip" required />
            </div>
            <div class="field">
              <label for="import-name">Custom Instance Name (optional)</label>
              <input id="import-name" class="input" type="text" maxlength="48" placeholder="Leave blank to use name from archive" />
            </div>
            <div class="modal-actions">
              <button type="button" class="btn" id="modal-cancel">Cancel</button>
              <button type="submit" class="btn btn-primary" id="import-submit">Import Archive</button>
            </div>
          </form>
        </div>
      </div>
    `;
    layer.querySelector("#modal-cancel")?.addEventListener("click", () => {
      state.modal = null;
      renderModal();
    });
    layer.querySelector("#import-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fileInput = document.getElementById("import-file") as HTMLInputElement;
      const nameInput = document.getElementById("import-name") as HTMLInputElement;
      const submitBtn = document.getElementById("import-submit") as HTMLButtonElement;
      const file = fileInput.files?.[0];
      if (!file) return;
      submitBtn.disabled = true;
      submitBtn.textContent = "Uploading 0%...";
      try {
        const { instance } = await api.importInstance(file, nameInput.value, (sent, total) => {
          const pct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 100;
          submitBtn.textContent =
            pct >= 100 ? "Extracting archive..." : `Uploading ${pct}% (${formatBytes(sent)} / ${formatBytes(total)})...`;
        });
        state.modal = null;
        renderModal();
        changeSelection(instance.id);
        localStorage.setItem("kernbox:selectedId", instance.id);
        state.activeTabId = null;
        disposeTerminal();
        await refreshInstances(false);
        toast(`Imported "${instance.name}" cleanly`, "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
        submitBtn.disabled = false;
        submitBtn.textContent = "Import Archive";
      }
    });
  } else if (state.modal === "preview" && inst) {
    const zeroNet = /zeronet/i.test(inst.name + " " + inst.startupCommand);
    const suggestedPort = (ports: number[]) => zeroNet ? 43110 : ports.find(p => !classifyGuestPort(p).internal) ?? 8000;
    const defaultPort = suggestedPort(state.instancePorts);
    const wildcardDomain = state.limits?.previewWildcardDomain || "";
    const maxDomains = state.limits?.maxDomainsPerUser ?? 5;
    const allowPublicDomains = state.limits?.allowPublicDomainRoutes !== false;
    const allowedDomainPatterns = state.limits?.allowedCustomDomains ?? [];
    const cloudronAliases = state.limits?.cloudronAliasDomains ?? [];
    const exactCloudronAliases = cloudronAliases.filter((a) => !a.startsWith("*."));
    const boundOnInstance = new Set(state.instanceDomains.map((d) => d.hostname.toLowerCase()));
    const aliasChipsHtml =
      exactCloudronAliases.length > 0
        ? `<div class="alias-chip-box">
             <span class="alias-chip-label">Cloudron Aliases:</span>
             <div class="alias-chip-list">
               ${exactCloudronAliases
                 .map((host) => {
                   const isBound = boundOnInstance.has(host.toLowerCase());
                   return `<button type="button" class="alias-chip${isBound ? " bound" : ""}" data-alias-pick="${escapeHtml(host)}" ${isBound ? "disabled title=\"Already bound to this instance\"" : `title="Click to fill ${escapeHtml(host)}"`}>${isBound ? "✓ " : "+ "}${escapeHtml(host)}</button>`;
                 })
                 .join("")}
             </div>
           </div>`
        : "";
    const buildDomainUrl = (host: string) =>
      `${window.location.protocol}//${host}${window.location.port ? `:${window.location.port}` : ""}/`;
    const privateRoot = (p: number) => state.instanceDomains.find(d => d.port === p && d.access === "private")?.hostname;
    const requiresRoot = (p: number) => p === 43110 && zeroNet;
    const previewUrlForPort = (p: number) =>
      requiresRoot(p) && privateRoot(p) ? buildDomainUrl(privateRoot(p)!) :
      wildcardDomain ? buildDomainUrl(`${p}-${inst.id}.${wildcardDomain}`) : `/preview/${encodeURIComponent(inst.id)}/${p}/`;

    const domainsHtml =
      state.instanceDomains.length === 0
        ? `<div style="padding:10px;color:var(--text-muted);font-size:12.5px;text-align:center;border:1px dashed var(--border);border-radius:8px;">
             No custom domains mapped. Bind a Cloudron Alias domain below for root <code>/</code> access (no CSP sandbox — ideal for ZeroNetX, Grafana, code-server, Jupyter &amp; Next.js).
           </div>`
        : state.instanceDomains
            .map((d) => {
              const domUrl = buildDomainUrl(d.hostname);
              const accessBadge =
                d.access === "public"
                  ? `<span class="badge badge-amber" title="Public: anyone can visit without login">🌍 Public</span>`
                  : `<span class="badge badge-teal" title="Private: owner-only authenticated access">🔒 Private</span>`;
              const hostBadge = d.preserveHost
                ? `<span class="badge" title="Forwards external Host header instead of 127.0.0.1:${d.port}">Host</span>`
                : "";
              const toggleTarget = d.access === "public" ? "private" : "public";
              const toggleBtn =
                allowPublicDomains || d.access === "public"
                  ? `<button type="button" class="btn btn-sm domain-toggle-btn" data-route-id="${escapeHtml(d.id)}" data-next-access="${toggleTarget}" title="Switch to ${toggleTarget}">${d.access === "public" ? "Make Private" : "Make Public"}</button>`
                  : "";
              return `
                <div class="secret-row" style="flex-wrap:wrap;gap:8px;">
                  <div style="min-width:0;flex:1;">
                    <div class="secret-key" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                      <span class="badge badge-alpine">:${d.port}</span>
                      ${accessBadge}
                      ${hostBadge}
                      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(d.hostname)}</span>
                    </div>
                    ${d.label ? `<div class="secret-meta" style="margin-top:2px;">${escapeHtml(d.label)}</div>` : ""}
                  </div>
                  <div style="display:flex;gap:6px;flex-shrink:0;flex-wrap:wrap;">
                    <button type="button" class="btn btn-sm share-copy-btn" data-url="${escapeHtml(domUrl)}">Copy</button>
                    <a class="btn btn-sm" href="${escapeHtml(domUrl)}" target="_blank" rel="noopener" style="text-decoration:none;">Open ↗</a>
                    ${toggleBtn}
                    <button type="button" class="btn btn-danger btn-sm domain-delete-btn" data-route-id="${escapeHtml(d.id)}">Remove</button>
                  </div>
                </div>
              `;
            })
            .join("");

    const domainHint =
      allowedDomainPatterns.length > 0
        ? `Allowed patterns: <code>${escapeHtml(allowedDomainPatterns.join(", "))}</code>. Map only your app's <strong>Web UI port</strong> (HTTP + WebSockets share one port, e.g. <code>:43110</code> for ZeroNetX).`
        : wildcardDomain
          ? `Wildcard <code>*.${escapeHtml(wildcardDomain)}</code> active — use <strong>⚡ Subdomain Preview</strong> above, or bind a named alias (e.g. <code>zeronet.${escapeHtml(wildcardDomain)}</code>) to your app's <strong>Web UI port</strong> below (HTTP &amp; WebSockets share one port).`
          : `Add an alias under <strong>Cloudron → Kernbox → Location → Aliases</strong>, then bind it to your app's <strong>Web UI port</strong> (e.g. <code>:43110</code> for ZeroNetX — HTTP + WebSockets share one port; internal daemon/P2P ports stay private).`;

    const sharesHtml =
      state.instanceShares.length === 0
        ? `<div style="padding:10px;color:var(--text-muted);font-size:12.5px;text-align:center;border:1px dashed var(--border);border-radius:8px;">
             No public links active. Create one below to share a guest HTTP/WebSocket port without login.
           </div>`
        : state.instanceShares
            .map((s) => {
              const shareUrl = `${window.location.origin}/share/${encodeURIComponent(s.token)}/`;
              const expText = s.expiresAt
                ? `expires ${new Date(s.expiresAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`
                : "no expiry";
              return `
                <div class="secret-row" style="flex-wrap:wrap;gap:8px;">
                  <div style="min-width:0;flex:1;">
                    <div class="secret-key" style="display:flex;align-items:center;gap:6px;">
                      <span class="badge badge-alpine">:${s.port}</span>
                      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(s.label || `/share/${s.token.slice(0, 8)}…`)}</span>
                    </div>
                    <div class="secret-meta" style="margin-top:2px;">${escapeHtml(expText)}</div>
                  </div>
                  <div style="display:flex;gap:6px;flex-shrink:0;">
                    <button type="button" class="btn btn-sm share-copy-btn" data-url="${escapeHtml(shareUrl)}">Copy</button>
                    <a class="btn btn-sm" href="${escapeHtml(shareUrl)}" target="_blank" rel="noopener" style="text-decoration:none;">Open</a>
                    <button type="button" class="btn btn-danger btn-sm share-revoke-btn" data-token="${escapeHtml(s.token)}">Revoke</button>
                  </div>
                </div>
              `;
            })
            .join("");

    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-wide modal-flex">
          <div class="modal-head">
            <div class="modal-header-row" style="margin:0;">
              <div>
                <h3>🌐 Custom Domains, Port Preview &amp; Share</h3>
                <p class="modal-subtitle">
                  HTTP &amp; WebSocket passthrough to <code>127.0.0.1:&lt;port&gt;</code> inside <strong>${escapeHtml(inst.name)}</strong>.
                  ${inst.status !== "running" ? `<strong style="color:var(--warning);">Instance is currently stopped.</strong>` : ""}
                </p>
              </div>
              <div class="modal-head-actions">
                <a class="docs-link-btn" href="${DOCS_URL}/guide/custom-domains" target="_blank" rel="noopener" title="Open Custom Domains &amp; Preview Guide">📖 Guide ↗</a>
                <button type="button" class="modal-close-x" id="modal-close-x" aria-label="Close">✕</button>
              </div>
            </div>
          </div>
          <div class="modal-scroll">
            <div class="detected-ports-box">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">
                <span style="font-size:12px;font-weight:600;color:var(--text-secondary);">🔎 Active Web / HTTP Ports</span>
                <button type="button" class="btn btn-sm" id="btn-scan-ports" ${inst.status !== "running" || state.portsLoading ? "disabled" : ""}>↻ Scan</button>
              </div>
              <div id="port-scan-results"></div>
            </div>
            <form id="preview-form" style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;margin-bottom:14px;">
              <div class="field" style="flex:1;min-width:120px;margin:0;">
                <label for="preview-port">Selected Web UI Port</label>
                <input id="preview-port" class="input" type="number" min="1" max="65535" value="${defaultPort}" required />
              </div>
              ${
                wildcardDomain
                  ? `<button type="button" class="btn btn-primary" id="btn-wildcard-preview" ${inst.status !== "running" ? "disabled" : ""} title="Private root-path subdomain on *.${escapeHtml(wildcardDomain)} (no CSP sandbox)">⚡ Subdomain Preview ↗</button>
                     <button type="submit" class="btn" ${inst.status !== "running" ? "disabled" : ""} title="Sandboxed subpath /preview/ fallback">Subpath ↗</button>`
                  : `<button type="submit" class="btn btn-primary" ${inst.status !== "running" ? "disabled" : ""}>Private Preview ↗</button>`
              }
            </form>
            <div id="preview-port-warning" class="port-warning-banner" style="display:none;margin-top:-6px;margin-bottom:12px;"></div>

            ${
              maxDomains > 0
                ? `<div class="modal-section-card">
                    <div class="modal-section-title">
                      <span>🌐 Custom Domains (Root <code>/</code> · No Sandbox · HTTP + WebSocket)</span>
                    </div>
                    <p style="color:var(--text-muted);font-size:12px;margin:0 0 10px;">${domainHint}</p>
                    <div class="secret-list" style="margin:0 0 10px;">${domainsHtml}</div>
                    ${aliasChipsHtml}
                    <form id="domain-create-form">
                      <div class="domain-create-grid">
                        <div class="field" style="margin:0;">
                          <label for="domain-hostname">Cloudron Alias Domain</label>
                          <input id="domain-hostname" class="input" type="text" maxlength="253" placeholder="${wildcardDomain ? `e.g. zeronet.${escapeHtml(wildcardDomain)}` : "e.g. zeronet.yourdomain.com"}" required />
                        </div>
                        <div class="field" style="margin:0;">
                          <label for="domain-access">Access</label>
                          <select id="domain-access" class="input">
                            <option value="private" selected>🔒 Private (Owner only)</option>
                            ${allowPublicDomains ? `<option value="public">🌍 Public (No login)</option>` : ""}
                          </select>
                        </div>
                        <button type="submit" class="btn btn-primary" id="domain-bind-submit">Bind :${defaultPort}</button>
                      </div>
                      <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-top:8px;">
                        <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--text-secondary);cursor:pointer;">
                          <input type="checkbox" id="domain-preserve-host" />
                          <span>Preserve external <code>Host</code> header (leave off for ZeroNetX / dev servers)</span>
                        </label>
                      </div>
                    </form>
                  </div>`
                : ""
            }

            <div class="modal-section-card">
              <div class="modal-section-title">
                <span>🔗 Public Share Links (Subpath · Sandboxed · No Login)</span>
              </div>
              <p style="color:var(--text-muted);font-size:12px;margin:0 0 10px;">
                Anyone with the link can access the sandboxed web app while this VM is running. Revoke anytime.
              </p>
              <div class="secret-list" style="margin:0 0 12px;">${sharesHtml}</div>
              <form id="share-create-form" class="share-create-grid">
                <div class="field" style="margin:0;">
                  <label for="share-label">Label (optional)</label>
                  <input id="share-label" class="input" type="text" maxlength="64" placeholder="e.g. Demo App" />
                </div>
                <div class="field" style="margin:0;">
                  <label for="share-ttl">Expires</label>
                  <select id="share-ttl" class="input">
                    <option value="1">1 hour</option>
                    <option value="24" selected>24 hours</option>
                    <option value="168">7 days</option>
                    <option value="0">Never</option>
                  </select>
                </div>
                <button type="submit" class="btn btn-primary">Create Link</button>
              </form>
            </div>
          </div>

          <div class="modal-actions">
            <button type="button" class="btn" id="modal-cancel">Close</button>
          </div>
        </div>
      </div>
    `;
    layer.querySelector("#modal-close-x")?.addEventListener("click", () => closeActiveModal());
    layer.querySelector("#modal-cancel")?.addEventListener("click", () => closeActiveModal());
    const previewPortInput = document.getElementById("preview-port") as HTMLInputElement | null;
    const domainBindBtn = document.getElementById("domain-bind-submit") as HTMLButtonElement | null;
    const portWarnEl = document.getElementById("preview-port-warning") as HTMLElement | null;
    const syncSelectedPortUi = () => {
      const p = Number(previewPortInput?.value || 0);
      if (domainBindBtn && p >= 1 && p <= 65535) {
        domainBindBtn.textContent = `Bind :${p}`;
      }
      if (portWarnEl) {
        const meta = p >= 1 && p <= 65535 ? classifyGuestPort(p) : { internal: false };
        const pathButton = layer!.querySelector<HTMLButtonElement>("#preview-form button[type=submit]");
        if (pathButton) {
          pathButton.disabled = inst.status !== "running" || (requiresRoot(p) && !privateRoot(p));
          pathButton.textContent = requiresRoot(p) ? (privateRoot(p) ? "Open private alias ↗" : "Root domain required") : wildcardDomain ? "Subpath ↗" : "Private Preview ↗";
        }
        if (requiresRoot(p)) {
          portWarnEl.style.display = "block";
          portWarnEl.textContent = "ZeroNetX uses root paths for its frames and WebSocket. " + (privateRoot(p)
            ? "Open the private alias " + privateRoot(p) + " or go directly to /Config on a current template. For older templates, open / first." : wildcardDomain ? "Use Subdomain Preview." :
              "Add a dedicated alias in Cloudron → Location and bind it below to port 43110 with Private access.");
        } else if (meta.internal) {
          portWarnEl.style.display = "block";
          portWarnEl.textContent = `⚠️ Port :${p} (${meta.label || "Internal"}) is an internal daemon/P2P port — ${meta.note || "you normally don't want to bind this to a web domain."}`;
        } else {
          portWarnEl.style.display = "none";
          portWarnEl.textContent = "";
        }
      }
    };
    previewPortInput?.addEventListener("input", syncSelectedPortUi);
    syncSelectedPortUi();
    // Port discovery must not replace a form the user has already started editing.
    const results = layer.querySelector<HTMLElement>("#port-scan-results")!;
    const scan = layer.querySelector<HTMLButtonElement>("#btn-scan-ports")!;
    let portPicked = false;
    previewPortInput?.addEventListener("input", () => { portPicked = true; });
    const renderPorts = () => {
      const detectedPorts = state.instancePorts;
      const webPorts = detectedPorts.filter(p => !classifyGuestPort(p).internal);
      const internalPorts = detectedPorts.filter(p => classifyGuestPort(p).internal);
      const portsStripHtml =
        inst.status !== "running"
          ? `<span style="color:var(--text-muted);font-size:12px;">Start the instance to auto-detect listening TCP ports.</span>`
          : state.portsLoading
            ? `<span style="color:var(--text-muted);font-size:12px;">Scanning <code>/proc/net/tcp</code>…</span>`
            : detectedPorts.length === 0
              ? `<span style="color:var(--text-muted);font-size:12px;">No listening TCP ports detected yet — start a dev server, ZeroNetX, or OpenTerminal inside the VM and click <strong>↻ Scan</strong>.</span>`
              : webPorts.length === 0
                ? `<span style="color:var(--text-muted);font-size:12px;">No HTTP/Web UI ports detected yet (only internal daemon ports below). Click <strong>↻ Scan</strong> once your web server starts.</span>`
                : webPorts
                    .map((p) => {
                      const meta = classifyGuestPort(p);
                      const tag = meta.label ? `<span class="port-chip-tag">· ${escapeHtml(meta.label)}</span>` : "";
                      return `
                    <div class="port-chip-group">
                      <button type="button" class="port-chip-open" data-port-open="${p}" title="${wildcardDomain ? `Open Root-Path Subdomain Preview for port ${p}` : `Open Private Preview for port ${p} (HTTP + WebSocket)`}">🌐 :${p}${tag} ↗</button>
                      <button type="button" class="port-chip-select" data-port-pick="${p}" title="Select port ${p} below">Use</button>
                    </div>`;
                    })
                    .join("");

      const internalPortsHtml =
        inst.status === "running" && !state.portsLoading && internalPorts.length > 0
          ? `<div class="internal-ports-row">
               <span>Internal daemon/P2P ports (no domain binding needed):</span>
               ${internalPorts
                 .map((p) => {
                   const meta = classifyGuestPort(p);
                   return `<button type="button" class="internal-port-pill" data-port-pick="${p}" title="${escapeHtml(meta.note || "Internal non-HTTP daemon port")} (click only if you specifically want to select :${p})">:${p}${meta.label ? ` ${escapeHtml(meta.label)}` : ""}</button>`;
                 })
                 .join("")}
             </div>`
          : "";

      results.innerHTML = `<div class="port-chip-list">${portsStripHtml}</div>${internalPortsHtml}`;
      results.querySelectorAll<HTMLButtonElement>("[data-port-open]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const p = Number(btn.dataset.portOpen);
          if (p >= 1 && p <= 65535) {
            if (requiresRoot(p) && !wildcardDomain && !privateRoot(p)) {
              if (!previewPortInput) return;
              portPicked = true;
              previewPortInput.value = String(p);
              syncSelectedPortUi();
              portWarnEl?.scrollIntoView({block:"center"});
              return;
            }
            window.open(previewUrlForPort(p), "_blank", "noopener");
          }
        });
      });
      results.querySelectorAll<HTMLButtonElement>("[data-port-pick]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const p = Number(btn.dataset.portPick);
          if (previewPortInput && p >= 1 && p <= 65535) {
            portPicked = true;
            previewPortInput.value = String(p);
            syncSelectedPortUi();
            previewPortInput.focus();
          }
        });
      });
    };
    const scanPorts = async () => {
      scan.disabled = true;
      state.portsLoading = true;
      renderPorts();
      const ports = await api.listPorts(inst.id, true).then(r => r.ports, () => [] as number[]);
      if (!results.isConnected || selectedInstance()?.id !== inst.id) return;
      state.portsLoading = false;
      state.instancePorts = ports;
      scan.disabled = false;
      renderPorts();
      if (previewPortInput && !portPicked && document.activeElement !== previewPortInput) {
        previewPortInput.value = String(suggestedPort(ports));
        syncSelectedPortUi();
      }
    };
    scan.addEventListener("click", () => void scanPorts());
    if (state.portsLoading && inst.status === "running") void scanPorts();
    else renderPorts();
    layer.querySelector("#btn-wildcard-preview")?.addEventListener("click", () => {
      const port = Number((document.getElementById("preview-port") as HTMLInputElement).value);
      if (wildcardDomain && port >= 1 && port <= 65535) {
        window.open(buildDomainUrl(`${port}-${inst.id}.${wildcardDomain}`), "_blank", "noopener");
        state.modal = null;
        renderModal();
      }
    });
    layer.querySelector("#preview-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const port = Number((document.getElementById("preview-port") as HTMLInputElement).value);
      if (port >= 1 && port <= 65535) {
        if (requiresRoot(port) && !privateRoot(port)) return;
        window.open(requiresRoot(port) ? previewUrlForPort(port) : `/preview/${encodeURIComponent(inst.id)}/${port}/`, "_blank", "noopener");
        state.modal = null;
        renderModal();
      }
    });
    layer.querySelectorAll<HTMLButtonElement>("[data-alias-pick]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const host = btn.dataset.aliasPick || "";
        const inp = document.getElementById("domain-hostname") as HTMLInputElement | null;
        if (inp && host) {
          inp.value = host;
          inp.focus();
        }
      });
    });
    layer.querySelector("#domain-create-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const port = Number((document.getElementById("preview-port") as HTMLInputElement).value);
      const hostname = (document.getElementById("domain-hostname") as HTMLInputElement).value.trim();
      const access = (document.getElementById("domain-access") as HTMLSelectElement).value as DomainRouteAccess;
      const preserveHost = (document.getElementById("domain-preserve-host") as HTMLInputElement).checked;
      if (!hostname || !port || port < 1 || port > 65535) return;
      try {
        const { domain } = await api.createDomain(inst.id, { hostname, port, access, preserveHost });
        state.instanceDomains = (await api.listInstanceDomains(inst.id)).domains;
        await refreshInstances(false);
        renderModal();
        const fullUrl = buildDomainUrl(domain.hostname);
        navigator.clipboard?.writeText(fullUrl).catch(() => {});
        toast(`Bound ${domain.hostname} → :${port} (URL copied!)`, "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
    layer.querySelectorAll<HTMLButtonElement>(".domain-toggle-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const routeId = btn.dataset.routeId || "";
        const nextAccess = btn.dataset.nextAccess as DomainRouteAccess;
        try {
          await api.updateDomain(inst.id, routeId, { access: nextAccess });
          state.instanceDomains = (await api.listInstanceDomains(inst.id)).domains;
          renderModal();
          toast(`Domain access set to ${nextAccess}`, "success");
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
        }
      });
    });
    layer.querySelectorAll<HTMLButtonElement>(".domain-delete-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const routeId = btn.dataset.routeId || "";
        try {
          await api.deleteDomain(inst.id, routeId);
          state.instanceDomains = (await api.listInstanceDomains(inst.id)).domains;
          await refreshInstances(false);
          renderModal();
          toast("Custom domain removed", "success");
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
        }
      });
    });
    layer.querySelector("#share-create-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const port = Number((document.getElementById("preview-port") as HTMLInputElement).value);
      const label = (document.getElementById("share-label") as HTMLInputElement).value.trim();
      const ttlVal = Number((document.getElementById("share-ttl") as HTMLSelectElement).value);
      if (!port || port < 1 || port > 65535) return;
      try {
        const { share } = await api.createShare(inst.id, {
          port,
          label,
          ttlHours: ttlVal > 0 ? ttlVal : null
        });
        state.instanceShares = (await api.listShares(inst.id)).shares;
        await refreshInstances(false);
        renderModal();
        const fullUrl = `${window.location.origin}/share/${encodeURIComponent(share.token)}/`;
        navigator.clipboard?.writeText(fullUrl).catch(() => {});
        toast(`Public link created for port ${port} (copied!)`, "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
    layer.querySelectorAll<HTMLButtonElement>(".share-copy-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const url = btn.dataset.url || "";
        try {
          await navigator.clipboard.writeText(url);
          toast("URL copied", "success");
        } catch {
          window.prompt("Copy URL:", url);
        }
      });
    });
    layer.querySelectorAll<HTMLButtonElement>(".share-revoke-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const token = btn.dataset.token || "";
        try {
          await api.revokeShare(inst.id, token);
          state.instanceShares = (await api.listShares(inst.id)).shares;
          await refreshInstances(false);
          renderModal();
          toast("Public link revoked", "success");
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
        }
      });
    });
  } else if (state.modal === "rename" && inst) {
    const limits = state.limits!;
    const memOptions = [128, 256, 512, 1024, 2048].filter((m) => m >= limits.minMemoryMiB && m <= limits.maxMemoryMiB);
    if (!memOptions.includes(inst.memoryMiB)) memOptions.push(inst.memoryMiB);
    memOptions.sort((a, b) => a - b);
    const cpuOptions = [1, 2, 4].filter((c) => c <= limits.maxCpusPerInstance);
    if (!cpuOptions.includes(inst.cpus)) cpuOptions.push(inst.cpus);
    cpuOptions.sort((a, b) => a - b);
    const maxDiskGiB = limits.maxDiskGiB ?? 32;
    const currentDiskGiB = inst.diskSizeGiB ?? 4;
    const growDiskOptions = [4, 8, 16, 32, 64, 128, 256].filter((g) => g > currentDiskGiB && g <= maxDiskGiB);
    if (maxDiskGiB > currentDiskGiB && !growDiskOptions.includes(maxDiskGiB)) {
      growDiskOptions.push(maxDiskGiB);
      growDiskOptions.sort((a, b) => a - b);
    }

    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-flex">
          <div class="modal-head">
            <div class="modal-head-title">
              <h3>Instance Settings</h3>
              <span class="badge badge-${inst.distro}">${escapeHtml(inst.distro)}</span>
            </div>
            <button type="button" class="btn-icon" id="modal-close-x" aria-label="Close">✕</button>
          </div>
          <form id="rename-form">
            <div class="modal-scroll">
              ${
                inst.needsMigration
                  ? `<div class="migrate-banner">
                       <div>
                         <strong>⚡ Legacy instance detected</strong>
                         <div style="font-size:11.5px;color:var(--text-secondary);margin-top:2px;">
                           ${
                             inst.incompatibleSnapshotCount
                               ? `${inst.incompatibleSnapshotCount} incompatible snapshot(s) from an older kernel and/or `
                               : ""
                           }pre-zram settings. One click updates metadata, enables zram swap &amp; cleans old snapshots.
                         </div>
                       </div>
                       <button type="button" class="btn btn-primary btn-sm" id="btn-migrate-single">⚡ Migrate Now</button>
                     </div>`
                  : ""
              }
              <div class="form-grid-2" style="margin-bottom:12px;">
                <div class="field" style="margin:0;">
                  <label>Instance ID (API &amp; MCP)</label>
                  <div style="display:flex;gap:4px;align-items:center;">
                    <input id="settings-instance-id" class="input" type="text" readonly value="${escapeHtml(inst.id)}" style="font-family:var(--font-mono);font-size:11.5px;color:var(--text-secondary);" />
                    <button type="button" class="btn btn-sm" id="copy-settings-id">Copy</button>
                  </div>
                </div>
                <div class="field" style="margin:0;">
                  <label>Private Mesh DNS (VM-to-VM)</label>
                  <div style="display:flex;gap:4px;align-items:center;">
                    <input id="settings-mesh-host" class="input" type="text" readonly value="${escapeHtml(inst.meshHostname)}" style="font-family:var(--font-mono);font-size:11.5px;color:var(--accent);" />
                    <button type="button" class="btn btn-sm" id="copy-mesh-host">Copy</button>
                  </div>
                </div>
              </div>
              <div class="field">
                <label for="edit-name">Instance Name</label>
                <input id="edit-name" class="input" type="text" required maxlength="48" value="${escapeHtml(inst.name)}" />
              </div>
              <div class="field">
                <label>Compute Runtime (applies on next start)</label>
                <div class="runtime-grid">
                  <button type="button" class="runtime-card ${inst.computeMode !== "browser" ? "selected" : ""}" data-edit-compute="server">
                    <div class="runtime-card-head">
                      <span>☁️ Server</span>
                      <span class="badge badge-alpine">Hosted</span>
                    </div>
                    <div class="runtime-card-desc">MCP, /exec, shares &amp; NetBird</div>
                  </button>
                  <button type="button" class="runtime-card ${inst.computeMode === "browser" ? "selected" : ""}" data-edit-compute="browser">
                    <div class="runtime-card-head">
                      <span>💻 Browser</span>
                      <span class="badge ${isBrowserComputeSupported().ok ? "badge-teal" : "badge-muted"}">${isBrowserComputeSupported().ok ? "Local CPU" : "Chrome / Firefox"}</span>
                    </div>
                    <div class="runtime-card-desc">${isBrowserComputeSupported().ok ? "0% server load, local 60 FPS desktop" : "Needs JSPI (Chrome / Firefox; not Safari yet)"}</div>
                  </button>
                </div>
              </div>
              <div class="form-grid-2">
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
              <div class="field" style="margin-bottom:8px;">
                <label for="edit-swap-mode">Guest Swap (applies on next start)</label>
                <select id="edit-swap-mode" class="input">
                  <option value="zram" ${inst.swapMode === "zram" ? "selected" : ""}>zram · 50% RAM</option>
                  <option value="zswap" ${inst.swapMode === "zswap" ? "selected" : ""}>zswap · 100% RAM + disk</option>
                  <option value="off" ${!inst.swapMode || inst.swapMode === "off" ? "selected" : ""}>Off — No swap</option>
                </select>
              </div>
              ${
                inst.computeMode !== "browser"
                  ? `<div class="disk-expand-box" id="edit-disk-box">
                      <div class="disk-expand-head">
                        <span>💾 OS Overlay Disk (<code>kwdata.img</code>)</span>
                        <span class="disk-expand-meta">${currentDiskGiB} GiB logical · ${formatBytes(inst.diskUsageBytes)} used</span>
                      </div>
                      ${
                        growDiskOptions.length > 0
                          ? `<div class="disk-expand-controls">
                              <select id="edit-expand-disk" class="input" ${inst.status !== "stopped" ? "disabled" : ""}>
                                ${growDiskOptions.map((g) => `<option value="${g}">Expand to ${g} GiB</option>`).join("")}
                              </select>
                              <button type="button" class="btn btn-sm" id="btn-expand-disk" ${inst.status !== "stopped" ? "disabled" : ""} title="${inst.status !== "stopped" ? "Stop the instance first to expand its OS disk" : "Grow sparse ext4 OS overlay (grow-only, preserves data)"}">
                                ⤢ Expand OS Disk
                              </button>
                            </div>
                            ${
                              inst.status !== "stopped"
                                ? `<div class="disk-expand-hint">Stop this instance first to expand its OS overlay disk safely.</div>`
                                : `<div class="disk-expand-hint">Grow-only sparse ext4 expansion (<code>truncate</code> + <code>e2fsck</code> + <code>resize2fs</code>). Only written blocks consume host storage.</div>`
                            }
                            ${
                              inst.snapshotCount > 0
                                ? `<label class="checkbox-row disk-expand-warn" style="margin:6px 0 0;">
                                    <input type="checkbox" id="edit-expand-clear-snaps" ${inst.status !== "stopped" ? "disabled" : ""} />
                                    <span>⚠️ ${inst.snapshotCount} live snapshot${inst.snapshotCount === 1 ? "" : "s"} captured at ${currentDiskGiB} GiB — remove them on expand (restoring an older snapshot reverts disk size).</span>
                                  </label>`
                                : ""
                            }`
                          : `<div class="disk-expand-hint">Already at maximum server disk limit (${maxDiskGiB} GiB). Store large files in <code>/work</code> or <code>/shared</code> (unlimited).</div>`
                      }
                    </div>`
                  : ""
              }
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin:4px 0 8px;flex-wrap:wrap;">
                <label class="checkbox-row" style="margin:0;">
                  <input type="checkbox" id="edit-desktop" ${inst.desktop ? "checked" : ""} />
                  <span>🖥️ Graphical Desktop</span>
                </label>
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <label for="edit-desktop-backend">Desktop backend</label>
                  <select id="edit-desktop-backend" class="input" style="width:auto;padding:4px 8px;font-size:12px;" title="Display backend: Framebuffer (/dev/fb0 Xorg + Computer-Use) or Wayland (wland multi-window compositor)">
                    <option value="fbdev" ${inst.desktopBackend !== "wayland" ? "selected" : ""}>Framebuffer (/dev/fb0 · Xorg)</option>
                    <option value="wayland" ${inst.desktopBackend === "wayland" ? "selected" : ""}>🪟 Wayland (wland Multi-Window)</option>
                  </select>
                  <label for="edit-desktop-size">Resolution</label>
                  <select id="edit-desktop-size" class="input" style="width:auto;padding:4px 8px;font-size:12px;">
                    <option value="800x600" ${inst.desktopSize === "800x600" ? "selected" : ""}>800×600</option>
                    <option value="1024x640" ${inst.desktopSize === "1024x640" || !inst.desktopSize ? "selected" : ""}>1024×640</option>
                    <option value="1280x720" ${inst.desktopSize === "1280x720" ? "selected" : ""}>1280×720</option>
                  </select>
                </div>
              </div>
              <label class="checkbox-row">
                <input type="checkbox" id="edit-net" ${inst.network ? "checked" : ""} />
                <span>Enable internet access (RAM/CPU/net/desktop changes apply on next start)</span>
              </label>
              <div id="edit-browser-only-opts" style="display:${inst.computeMode === "browser" ? "block" : "none"};margin:6px 0 8px;padding:10px 12px;border-radius:9px;background:var(--bg-root);border:1px solid var(--border);">
                <div style="font-size:11.5px;font-weight:600;color:var(--text-secondary);margin-bottom:4px;">💻 Browser Hardware &amp; Media (applies on next start)</div>
                <label class="checkbox-row" style="margin:3px 0;">
                  <input type="checkbox" id="edit-browser-gpu" ${inst.browserGpu ? "checked" : ""} />
                  <span>⚡ WebGL2 GPU / Vulkan (WebGPU) / VA-API video</span>
                </label>
                <label class="checkbox-row" style="margin:3px 0;">
                  <input type="checkbox" id="edit-browser-audio" ${inst.browserAudio ? "checked" : ""} />
                  <span>🔊 Sound Card (Web Audio playback &amp; microphone)</span>
                </label>
                <label class="checkbox-row" style="margin:3px 0;">
                  <input type="checkbox" id="edit-browser-camera" ${inst.browserCamera ? "checked" : ""} />
                  <span>📷 V4L2 Webcam (<code>/dev/video0</code>, prompted on use)</span>
                </label>
                <div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:6px;padding-top:6px;border-top:1px dashed var(--border);">
                  <label class="checkbox-row" style="margin:2px 0;">
                    <input type="checkbox" id="edit-browser-serial" ${inst.browserSerial ? "checked" : ""} />
                    <span>🔌 Web Serial (<code>/dev/ttyACM0</code>)</span>
                  </label>
                  <label class="checkbox-row" style="margin:2px 0;">
                    <input type="checkbox" id="edit-browser-usb" ${inst.browserUsb ? "checked" : ""} />
                    <span>🔌 WebUSB</span>
                  </label>
                  <label class="checkbox-row" style="margin:2px 0;">
                    <input type="checkbox" id="edit-browser-bt" ${inst.browserBluetooth ? "checked" : ""} />
                    <span>📶 Web Bluetooth (BLE)</span>
                  </label>
                </div>
              </div>
              <div class="field" style="margin:8px 0;">
                <label for="edit-shared-mount">📂 Per-User Shared Folder (<code>/shared</code> across your Server VMs · applies on next start)</label>
                <select id="edit-shared-mount" class="input">
                  <option value="off" ${!inst.sharedMount || inst.sharedMount === "off" ? "selected" : ""}>Off (fully isolated)</option>
                  <option value="ro" ${inst.sharedMount === "ro" ? "selected" : ""}>Read-Only (/shared mounted ro)</option>
                  <option value="rw" ${inst.sharedMount === "rw" ? "selected" : ""}>Read-Write (/shared mounted rw)</option>
                </select>
              </div>
              <label class="checkbox-row">
                <input type="checkbox" id="edit-allow-guest-share" ${inst.allowGuestShare ? "checked" : ""} />
                <span>Allow guest CLI (<code>kernbox share</code>) to publish public <code>/share/</code> links (takes effect immediately)</span>
              </label>
              ${idlePolicy("edit", inst.keepAlive, Boolean(inst.autoHibernate))}
              <label class="checkbox-row">
                <input type="checkbox" id="edit-wake-on-request" ${inst.wakeOnRequest !== false ? "checked" : ""} />
                <span>⚡ Wake automatically on incoming HTTP, WebSocket, or MCP traffic</span>
              </label>
              <div class="field" style="margin-top:6px;">
                <label for="edit-idle-timeout">Idle Timeout Override (minutes, blank = server default ${limits.idleTimeoutMinutes}m)</label>
                <input id="edit-idle-timeout" class="input" type="number" min="1" max="1440" value="${inst.idleTimeoutMinutes ?? ""}" placeholder="Server default (${limits.idleTimeoutMinutes} min)" />
              </div>
              <label class="checkbox-row">
                <input type="checkbox" id="edit-autostart-boot" ${inst.autoStartOnBoot ? "checked" : ""} />
                <span>Auto-start automatically after app / container restart</span>
              </label>
              <div class="field" style="margin-top:10px;">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:5px;flex-wrap:wrap;">
                  <label for="edit-startup-cmd" style="margin:0;">Startup Command (runs on VM boot)</label>
                  <div style="display:flex;gap:4px;flex-wrap:wrap;">
                    <button type="button" class="btn btn-sm" id="edit-preset-bootsh" title="Run /work/boot.sh">/work/boot.sh</button>
                    <button type="button" class="btn btn-sm" id="edit-preset-runner" title="Start Gitea act_runner">Gitea Runner</button>
                    <button type="button" class="btn btn-sm" id="edit-preset-k3s" title="Single-node k3s Kubernetes cluster (needs 2+ vCPUs &amp; >=1024 MiB RAM)">☸️ k3s</button>
                  </div>
                </div>
                <textarea id="edit-startup-cmd" class="input" rows="2" placeholder="e.g. sh /work/boot.sh or cd /work/runner && ./act_runner daemon" autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false">${escapeHtml(inst.startupCommand || "")}</textarea>
                <div style="font-size:11.5px;color:var(--text-muted);margin-top:4px;">
                  Runs in <code>/work</code> inside a dedicated <strong>⚡ Startup</strong> tab on every start &amp; auto-boot.
                </div>
              </div>
              <details class="collapsible-section" ${inst.egressPolicy && inst.egressPolicy.mode !== "allow-all" ? "open" : ""}>
                <summary>🛡️ Outbound Domain Egress Policy${inst.egressPolicy && inst.egressPolicy.mode !== "allow-all" ? ` (${escapeHtml(inst.egressPolicy.mode)} · ${inst.egressPolicy.domains.length})` : ""}</summary>
                <div class="collapsible-body">
                  <div class="field" style="margin-top:6px;margin-bottom:8px;">
                    <label for="edit-egress-mode">Filter Mode (takes effect live — no reboot needed)</label>
                    <select id="edit-egress-mode" class="input">
                      <option value="allow-all" ${!inst.egressPolicy || inst.egressPolicy.mode === "allow-all" ? "selected" : ""}>Allow all public internet (SSRF-safe default)</option>
                      <option value="allowlist" ${inst.egressPolicy?.mode === "allowlist" ? "selected" : ""}>Allowlist only (block everything except listed domains)</option>
                      <option value="denylist" ${inst.egressPolicy?.mode === "denylist" ? "selected" : ""}>Denylist (block listed domains, allow rest)</option>
                    </select>
                  </div>
                  <div class="field" style="margin-bottom:4px;">
                    <label for="edit-egress-domains">Domains (one per line or comma-separated; supports <code>*.example.com</code>)</label>
                    <textarea id="edit-egress-domains" class="input" rows="3" placeholder="github.com&#10;*.npmjs.org&#10;dl-cdn.alpinelinux.org" autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false">${escapeHtml((inst.egressPolicy?.domains || []).join("\n"))}</textarea>
                  </div>
                  <div style="font-size:11.5px;color:var(--text-muted);">
                    Private inter-VM mesh (<code>*.kernbox.local</code>) remains reachable; private/metadata IPs are always blocked.
                  </div>
                </div>
              </details>
              <details class="collapsible-section" ${inst.tailscale?.enabled ? "open" : ""}>
                <summary>🌐 Tailscale / Headscale Mesh VPN${inst.tailscale?.enabled ? " (Enabled)" : ""}</summary>
                <div class="collapsible-body">
                  ${
                    inst.tailscaleStatus
                      ? `<div style="padding:8px 10px;border-radius:8px;background:var(--bg-root);border:1px solid var(--border);font-size:12px;margin:8px 0 10px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                           <span>Status: <strong>${escapeHtml(inst.tailscaleStatus.state)}</strong>${inst.tailscaleStatus.addresses.length ? ` · <code>${escapeHtml(inst.tailscaleStatus.addresses[0])}</code> (${inst.tailscaleStatus.peerCount} peers)` : ""}${inst.tailscaleStatus.error ? ` · <span style="color:var(--red);">${escapeHtml(inst.tailscaleStatus.error)}</span>` : ""}</span>
                           ${inst.tailscaleStatus.authURL ? `<a class="btn btn-primary btn-sm" href="${escapeHtml(inst.tailscaleStatus.authURL)}" target="_blank" rel="noopener" style="text-decoration:none;">Sign in to Tailscale ↗</a>` : ""}
                         </div>`
                      : ""
                  }
                  <label class="checkbox-row">
                    <input type="checkbox" id="edit-ts-enabled" ${inst.tailscale?.enabled ? "checked" : ""} />
                    <span>Connect this VM to Tailscale / Headscale (applies on next start)</span>
                  </label>
                  <div class="field" style="margin-bottom:8px;">
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                      <label for="edit-ts-authkey" style="margin:0;">Pre-Auth Key (optional — leave blank for browser login)</label>
                      ${inst.hasTailscaleAuthKey ? `<button type="button" class="btn btn-sm" id="btn-ts-clear-key">Clear Key</button>` : ""}
                    </div>
                    <input id="edit-ts-authkey" class="input" type="password" autocomplete="off" placeholder="${inst.hasTailscaleAuthKey ? "•••• saved encrypted (enter new key to replace)" : "tskey-auth-..."}" />
                  </div>
                  <div class="form-grid-2">
                    <div class="field" style="margin-bottom:8px;">
                      <label for="edit-ts-hostname">Tailnet Hostname</label>
                      <input id="edit-ts-hostname" class="input" type="text" maxlength="63" value="${escapeHtml(inst.tailscale?.hostname || "")}" placeholder="${escapeHtml(inst.name)}" />
                    </div>
                    <div class="field" style="margin-bottom:8px;">
                      <label for="edit-ts-exit">Exit Node (optional)</label>
                      <input id="edit-ts-exit" class="input" type="text" list="ts-exit-nodes" maxlength="128" value="${escapeHtml(inst.tailscale?.exitNode || "")}" placeholder="Peer name or 100.x IP" />
                      <datalist id="ts-exit-nodes">
                        ${(inst.tailscaleStatus?.exitNodes || []).map((n) => `<option value="${escapeHtml(n.hostname || n.name)}">${escapeHtml(n.address)}</option>`).join("")}
                      </datalist>
                    </div>
                  </div>
                  <div class="field" style="margin-bottom:8px;">
                    <label for="edit-ts-control">Custom Control URL (Headscale, optional)</label>
                    <input id="edit-ts-control" class="input" type="url" maxlength="256" value="${escapeHtml(inst.tailscale?.controlURL || "")}" placeholder="https://controlplane.tailscale.com" />
                  </div>
                  <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center;justify-content:space-between;">
                    <div style="display:flex;gap:14px;flex-wrap:wrap;">
                      <label class="checkbox-row" style="margin:4px 0;">
                        <input type="checkbox" id="edit-ts-routes" ${inst.tailscale?.acceptRoutes ? "checked" : ""} />
                        <span>Accept routes</span>
                      </label>
                      <label class="checkbox-row" style="margin:4px 0;">
                        <input type="checkbox" id="edit-ts-ephemeral" ${inst.tailscale?.ephemeral ? "checked" : ""} />
                        <span>Ephemeral</span>
                      </label>
                    </div>
                    ${inst.hasTailscaleState ? `<button type="button" class="btn btn-sm" id="btn-ts-reset-state">Reset Node Identity</button>` : ""}
                  </div>
                </div>
              </details>
              <details class="collapsible-section" ${inst.netbird?.enabled ? "open" : ""}>
                <summary>🐦 NetBird Mesh VPN${inst.netbird?.enabled ? " (Enabled)" : ""}</summary>
                <div class="collapsible-body">
                  ${
                    inst.netbirdStatus
                      ? `<div style="padding:8px 10px;border-radius:8px;background:var(--bg-root);border:1px solid var(--border);font-size:12px;margin:8px 0 10px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                           <span>Status: <strong>${escapeHtml(inst.netbirdStatus.state)}</strong>${inst.netbirdStatus.ip ? ` · <code>${escapeHtml(inst.netbirdStatus.ip)}</code> (${inst.netbirdStatus.peerCount}/${inst.netbirdStatus.totalPeers} peers)` : ""}${inst.netbirdStatus.error ? ` · <span style="color:var(--red);">${escapeHtml(inst.netbirdStatus.error)}</span>` : ""}</span>
                           ${inst.netbirdStatus.authURL ? `<a class="btn btn-primary btn-sm" href="${escapeHtml(inst.netbirdStatus.authURL)}" target="_blank" rel="noopener" style="text-decoration:none;">Sign in to NetBird ↗</a>` : ""}
                         </div>`
                      : ""
                  }
                  <label class="checkbox-row">
                    <input type="checkbox" id="edit-nb-enabled" ${inst.netbird?.enabled ? "checked" : ""} />
                    <span>Connect this VM to NetBird (applies on next start; caches official ARM64 client once)</span>
                  </label>
                  <div class="field" style="margin-bottom:8px;">
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                      <label for="edit-nb-setupkey" style="margin:0;">Setup Key (optional — leave blank for SSO browser login)</label>
                      ${inst.hasNetBirdSetupKey ? `<button type="button" class="btn btn-sm" id="btn-nb-clear-key">Clear Key</button>` : ""}
                    </div>
                    <input id="edit-nb-setupkey" class="input" type="password" autocomplete="off" placeholder="${inst.hasNetBirdSetupKey ? "•••• saved encrypted (enter new key to replace)" : "XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX"}" />
                  </div>
                  <div class="form-grid-2">
                    <div class="field" style="margin-bottom:8px;">
                      <label for="edit-nb-hostname">Peer Hostname</label>
                      <input id="edit-nb-hostname" class="input" type="text" maxlength="63" value="${escapeHtml(inst.netbird?.hostname || "")}" placeholder="${escapeHtml(inst.name)}" />
                    </div>
                    <div class="field" style="margin-bottom:8px;">
                      <label for="edit-nb-mgmt">Management URL (self-hosted, optional)</label>
                      <input id="edit-nb-mgmt" class="input" type="url" maxlength="256" value="${escapeHtml(inst.netbird?.managementURL || "")}" placeholder="https://api.netbird.io:443" />
                    </div>
                  </div>
                  <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center;justify-content:space-between;">
                    <div style="display:flex;gap:14px;flex-wrap:wrap;">
                      <label class="checkbox-row" style="margin:4px 0;">
                        <input type="checkbox" id="edit-nb-relay" ${inst.netbird?.forceRelay !== false ? "checked" : ""} />
                        <span>Force Relay</span>
                      </label>
                      <label class="checkbox-row" style="margin:4px 0;">
                        <input type="checkbox" id="edit-nb-nodns" ${inst.netbird?.disableDns ? "checked" : ""} />
                        <span>Disable DNS</span>
                      </label>
                      <label class="checkbox-row" style="margin:4px 0;">
                        <input type="checkbox" id="edit-nb-block-in" ${inst.netbird?.blockInbound ? "checked" : ""} />
                        <span>Block inbound</span>
                      </label>
                    </div>
                    ${inst.hasNetBirdState ? `<button type="button" class="btn btn-sm" id="btn-nb-reset-state">Reset Node Identity</button>` : ""}
                  </div>
                </div>
              </details>
            </div>
            <div class="modal-actions">
              <button type="button" class="btn" id="modal-cancel">Cancel</button>
              <button type="submit" class="btn btn-primary">Save Settings</button>
            </div>
          </form>
        </div>
      </div>
    `;
    let clearTailscaleAuthKey = false;
    let clearNetBirdSetupKey = false;
    let editComputeMode: ComputeMode = inst.computeMode || "server";
    layer.querySelectorAll<HTMLButtonElement>("[data-edit-compute]").forEach((card) => {
      card.addEventListener("click", () => {
        editComputeMode = (card.dataset.editCompute as ComputeMode) || "server";
        layer!.querySelectorAll("[data-edit-compute]").forEach((c) => c.classList.remove("selected"));
        card.classList.add("selected");
        const brwOnly = document.getElementById("edit-browser-only-opts");
        if (brwOnly) brwOnly.style.display = editComputeMode === "browser" ? "block" : "none";
      });
    });
    layer.querySelector("#modal-close-x")?.addEventListener("click", () => closeActiveModal());
    layer.querySelector("#modal-cancel")?.addEventListener("click", () => closeActiveModal());
    layer.querySelector("#btn-migrate-single")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = "Migrating…";
      try {
        const res = await api.migrateInstance(inst.id, {
          enableZram: true,
          cleanIncompatibleSnapshots: true,
          restartRunning: true
        });
        state.instances = res.instances;
        renderApp(true);
        renderModal();
        const parts: string[] = [];
        if (res.swapEnabledCount > 0) parts.push("zram enabled");
        if (res.snapshotsRemoved > 0) parts.push(`${res.snapshotsRemoved} old snapshot(s) removed`);
        if (res.restartedCount > 0) parts.push("restarted");
        toast(`Migrated "${inst.name}"${parts.length ? ` (${parts.join(", ")})` : ""}`, "success");
      } catch (err) {
        btn.disabled = false;
        btn.textContent = "⚡ Migrate Now";
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
    layer.querySelector("#copy-settings-id")?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(inst.id);
        toast(`Copied ID: ${inst.id}`, "success");
      } catch {
        (document.getElementById("settings-instance-id") as HTMLInputElement)?.select();
      }
    });
    layer.querySelector("#copy-mesh-host")?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(inst.meshHostname);
        toast(`Copied Mesh DNS: ${inst.meshHostname}`, "success");
      } catch {
        (document.getElementById("settings-mesh-host") as HTMLInputElement)?.select();
      }
    });
    layer.querySelector("#btn-expand-disk")?.addEventListener("click", async () => {
      const sel = document.getElementById("edit-expand-disk") as HTMLSelectElement | null;
      const btn = document.getElementById("btn-expand-disk") as HTMLButtonElement | null;
      const clearSnapsCb = document.getElementById("edit-expand-clear-snaps") as HTMLInputElement | null;
      if (!sel || !btn) return;
      const targetGiB = Number(sel.value);
      const clearSnapshots = Boolean(clearSnapsCb?.checked);
      if (
        !window.confirm(
          `Expand "${inst.name}" OS overlay disk from ${currentDiskGiB} GiB to ${targetGiB} GiB?` +
            (clearSnapshots ? `\n\nThis will also remove ${inst.snapshotCount} existing live snapshot(s).` : "")
        )
      ) {
        return;
      }
      btn.disabled = true;
      btn.textContent = "Expanding...";
      try {
        const res = await api.resizeInstanceDisk(inst.id, targetGiB, clearSnapshots);
        await refreshInstances(false);
        renderModal();
        toast(
          `Expanded "${inst.name}" OS disk to ${res.diskSizeGiB} GiB` +
            (res.snapshotsCleared > 0 ? ` (${res.snapshotsCleared} snapshot(s) cleared)` : ""),
          "success"
        );
        if (res.snapshotWarning) {
          toast(res.snapshotWarning, "info");
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
        btn.disabled = false;
        btn.textContent = "⤢ Expand OS Disk";
      }
    });
    layer.querySelector("#btn-ts-clear-key")?.addEventListener("click", () => {
      clearTailscaleAuthKey = true;
      const inp = document.getElementById("edit-ts-authkey") as HTMLInputElement;
      inp.value = "";
      inp.placeholder = "Key will be cleared on Save";
      toast("Auth key marked for removal (click Save)", "info");
    });
    layer.querySelector("#btn-ts-reset-state")?.addEventListener("click", async () => {
      if (!window.confirm("Reset saved Tailscale node identity? The VM will register as a fresh node on next boot.")) return;
      try {
        await api.resetTailscaleIdentity(inst.id);
        await refreshInstances(false);
        renderModal();
        toast("Tailscale node identity cleared", "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
    layer.querySelector("#btn-nb-clear-key")?.addEventListener("click", () => {
      clearNetBirdSetupKey = true;
      const inp = document.getElementById("edit-nb-setupkey") as HTMLInputElement;
      inp.value = "";
      inp.placeholder = "Setup key will be cleared on Save";
      toast("NetBird setup key marked for removal (click Save)", "info");
    });
    layer.querySelector("#btn-nb-reset-state")?.addEventListener("click", async () => {
      if (!window.confirm("Reset saved NetBird node identity? The VM will register as a fresh peer on next boot.")) return;
      try {
        await api.resetNetBirdIdentity(inst.id);
        await refreshInstances(false);
        renderModal();
        toast("NetBird node identity cleared", "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
    startupPresets("edit", memOptions, cpuOptions);
    layer.querySelector("#rename-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = (document.getElementById("edit-name") as HTMLInputElement).value.trim();
      const memoryMiB = Number((document.getElementById("edit-mem") as HTMLSelectElement).value);
      const cpus = Number((document.getElementById("edit-cpus") as HTMLSelectElement).value);
      const swapMode = ((document.getElementById("edit-swap-mode") as HTMLSelectElement)?.value || "off") as SwapMode;
      const desktop = (document.getElementById("edit-desktop") as HTMLInputElement).checked;
      const desktopSize = (document.getElementById("edit-desktop-size") as HTMLSelectElement).value as DesktopSizePreset;
      const desktopBackend = ((document.getElementById("edit-desktop-backend") as HTMLSelectElement)?.value || "fbdev") as DesktopBackend;
      const browserGpu = (document.getElementById("edit-browser-gpu") as HTMLInputElement).checked;
      const browserAudio = (document.getElementById("edit-browser-audio") as HTMLInputElement).checked;
      const browserCamera = (document.getElementById("edit-browser-camera") as HTMLInputElement).checked;
      const browserSerial = (document.getElementById("edit-browser-serial") as HTMLInputElement).checked;
      const browserUsb = (document.getElementById("edit-browser-usb") as HTMLInputElement).checked;
      const browserBluetooth = (document.getElementById("edit-browser-bt") as HTMLInputElement).checked;
      const network = (document.getElementById("edit-net") as HTMLInputElement).checked;
      const sharedMount = ((document.getElementById("edit-shared-mount") as HTMLSelectElement)?.value || "off") as SharedMountMode;
      const allowGuestShare = Boolean((document.getElementById("edit-allow-guest-share") as HTMLInputElement | null)?.checked);
      const egressMode = (document.getElementById("edit-egress-mode") as HTMLSelectElement).value as EgressPolicyMode;
      const rawEgressDomains = (document.getElementById("edit-egress-domains") as HTMLTextAreaElement).value;
      const egressDomains = rawEgressDomains
        .split(/[\n,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const keepAlive = (document.getElementById("edit-idle-policy") as HTMLSelectElement).value === "keep";
      const autoHibernate = (document.getElementById("edit-idle-policy") as HTMLSelectElement).value === "hibernate";
      const wakeOnRequest = (document.getElementById("edit-wake-on-request") as HTMLInputElement | null)?.checked ?? true;
      const rawEditIdle = (document.getElementById("edit-idle-timeout") as HTMLInputElement | null)?.value.trim() || "";
      const parsedEditIdle = rawEditIdle ? Number.parseInt(rawEditIdle, 10) : NaN;
      const idleTimeoutMinutes: number | null =
        rawEditIdle && Number.isFinite(parsedEditIdle) && parsedEditIdle >= 1 ? Math.min(1440, parsedEditIdle) : null;
      const autoStartOnBoot = (document.getElementById("edit-autostart-boot") as HTMLInputElement).checked;
      const startupCommand = (document.getElementById("edit-startup-cmd") as HTMLTextAreaElement).value.trim();
      const tailscale = {
        enabled: (document.getElementById("edit-ts-enabled") as HTMLInputElement).checked,
        hostname: (document.getElementById("edit-ts-hostname") as HTMLInputElement).value.trim(),
        controlURL: (document.getElementById("edit-ts-control") as HTMLInputElement).value.trim(),
        exitNode: (document.getElementById("edit-ts-exit") as HTMLInputElement).value.trim(),
        acceptRoutes: (document.getElementById("edit-ts-routes") as HTMLInputElement).checked,
        ephemeral: (document.getElementById("edit-ts-ephemeral") as HTMLInputElement).checked
      };
      const tailscaleAuthKey = (document.getElementById("edit-ts-authkey") as HTMLInputElement).value.trim() || undefined;
      const netbird = {
        enabled: (document.getElementById("edit-nb-enabled") as HTMLInputElement).checked,
        hostname: (document.getElementById("edit-nb-hostname") as HTMLInputElement).value.trim(),
        managementURL: (document.getElementById("edit-nb-mgmt") as HTMLInputElement).value.trim(),
        forceRelay: (document.getElementById("edit-nb-relay") as HTMLInputElement).checked,
        disableDns: (document.getElementById("edit-nb-nodns") as HTMLInputElement).checked,
        blockInbound: (document.getElementById("edit-nb-block-in") as HTMLInputElement).checked
      };
      const netbirdSetupKey = (document.getElementById("edit-nb-setupkey") as HTMLInputElement).value.trim() || undefined;
      state.modal = null;
      renderModal();
      try {
        await api.updateInstance(inst.id, {
          name,
          computeMode: editComputeMode,
          desktop,
          desktopSize,
          desktopBackend,
          browserGpu,
          browserAudio,
          browserCamera,
          browserSerial,
          browserUsb,
          browserBluetooth,
          memoryMiB,
          cpus,
          swapMode,
          network,
          sharedMount,
          allowGuestShare,
          egressPolicy: { mode: egressMode, domains: egressDomains },
          keepAlive,
          autoHibernate,
          idleTimeoutMinutes,
          wakeOnRequest,
          autoStartOnBoot,
          startupCommand,
          tailscale,
          ...(tailscaleAuthKey ? { tailscaleAuthKey } : {}),
          ...(clearTailscaleAuthKey ? { clearTailscaleAuthKey: true } : {}),
          netbird,
          ...(netbirdSetupKey ? { netbirdSetupKey } : {}),
          ...(clearNetBirdSetupKey ? { clearNetBirdSetupKey: true } : {})
        });
        await refreshInstances(false);
        toast("Settings saved", "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
  } else if (state.modal === "snapshots" && inst) {
    const isServer = inst.computeMode !== "browser";
    const isRunning = inst.status === "running";
    if (!isServer) {
      const localSnap = browserVms.getLocalSnapshotMeta(inst.id);
      layer.innerHTML = `
        <div class="modal-backdrop" id="modal-backdrop">
          <div class="modal modal-wide">
            <div class="modal-header-row">
              <div>
                <h3>📸 Local Browser Checkpoint — ${escapeHtml(inst.name)}</h3>
                <p class="modal-subtitle">
                  Freeze &amp; resume this 💻 Browser-Compute VM's exact RAM &amp; open shell state directly in your browser's OPFS / IndexedDB storage (0 server storage).
                </p>
              </div>
              <button type="button" class="modal-close-x" id="modal-close-x" aria-label="Close">✕</button>
            </div>
            <form id="browser-snap-create-form" style="margin-bottom:14px;padding:10px 12px;border-radius:10px;background:var(--bg-root);border:1px solid var(--border);">
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                <input id="bsnap-name" class="input" type="text" maxlength="48" placeholder="Checkpoint name (e.g. before-experiment)" style="flex:1;min-width:180px;" ${!isRunning ? "disabled" : ""} />
                <button type="submit" class="btn btn-primary btn-sm" id="bsnap-create-btn" ${!isRunning ? "disabled" : ""}>📸 Save Local Checkpoint</button>
              </div>
              <label class="checkbox-row" style="margin:8px 0 0;font-size:12px;">
                <input type="checkbox" id="bsnap-stop-after" ${!isRunning ? "disabled" : ""} />
                <span>Suspend / stop Browser VM immediately after saving checkpoint</span>
              </label>
              ${!isRunning ? `<div style="font-size:11.5px;color:var(--text-muted);margin-top:6px;">Start this Browser VM first to capture a live checkpoint (or restore an existing checkpoint below).</div>` : ""}
            </form>
            <div style="border:1px solid var(--border);border-radius:10px;padding:10px 12px;">
              ${
                !localSnap
                  ? `<div style="padding:12px;color:var(--text-muted);text-align:center;font-size:12.5px;">No local checkpoint saved in this browser yet.</div>`
                  : `<div class="secret-row" style="border:none;padding:0;">
                       <div style="min-width:0;flex:1;">
                         <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                           <strong style="font-size:13px;">${escapeHtml(localSnap.name)}</strong>
                           <span class="badge badge-alpine">${escapeHtml(localSnap.storageBackend.toUpperCase())}</span>
                           <span style="font-size:11px;color:var(--text-muted);font-family:var(--font-mono);">${formatBytes(localSnap.sizeBytes)}</span>
                         </div>
                         <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">
                           ${escapeHtml(new Date(localSnap.createdAt).toLocaleString())} · ${localSnap.cpus} vCPU · ${localSnap.memoryMiB} MiB
                         </div>
                       </div>
                       <div style="display:flex;gap:6px;flex-shrink:0;">
                         <button type="button" class="btn btn-primary btn-sm" id="bsnap-restore-btn">⚡ Resume Checkpoint</button>
                         <button type="button" class="btn btn-sm" id="bsnap-delete-btn" title="Delete local checkpoint">✕</button>
                       </div>
                     </div>`
              }
            </div>
            <div class="modal-actions">
              <button type="button" class="btn" id="modal-cancel">Close</button>
            </div>
          </div>
        </div>
      `;
      layer.querySelector("#modal-close-x")?.addEventListener("click", () => closeActiveModal());
      layer.querySelector("#modal-cancel")?.addEventListener("click", () => closeActiveModal());
      layer.querySelector("#browser-snap-create-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const btn = document.getElementById("bsnap-create-btn") as HTMLButtonElement | null;
        const nameInput = document.getElementById("bsnap-name") as HTMLInputElement | null;
        const stopAfter = (document.getElementById("bsnap-stop-after") as HTMLInputElement | null)?.checked === true;
        if (btn) {
          btn.disabled = true;
          btn.textContent = "Capturing...";
        }
        try {
          const saved = await browserVms.captureLocalSnapshot(inst, {
            name: nameInput?.value.trim() || undefined,
            stopAfter
          });
          renderModal();
          toast(`Saved local checkpoint "${saved.name}" (${formatBytes(saved.sizeBytes)})`, "success");
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
          if (btn) {
            btn.disabled = false;
            btn.textContent = "📸 Save Local Checkpoint";
          }
        }
      });
      layer.querySelector("#bsnap-restore-btn")?.addEventListener("click", async () => {
        const btn = document.getElementById("bsnap-restore-btn") as HTMLButtonElement | null;
        if (btn) {
          btn.disabled = true;
          btn.textContent = "Resuming...";
        }
        try {
          disposeDesktop();
          disconnectWs();
          await browserVms.restoreLocalSnapshot(inst);
          state.modal = null;
          state.activeTabId = inst.desktop ? DESKTOP_TAB_ID : browserVms.getTerminalSummaries(inst.id)[0]?.id || "default";
          renderModal();
          renderApp(true);
          toast("Local Browser VM checkpoint resumed!", "success");
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
          if (btn) {
            btn.disabled = false;
            btn.textContent = "⚡ Resume Checkpoint";
          }
        }
      });
      layer.querySelector("#bsnap-delete-btn")?.addEventListener("click", async () => {
        await browserVms.deleteLocalSnapshot(inst.id);
        renderModal();
        toast("Local checkpoint deleted", "info");
      });
    } else {
      const maxSnaps = state.limits?.maxSnapshotsPerInstance ?? 8;
      const rowsHtml =
        state.instanceSnapshots.length === 0
          ? `<div style="padding:16px;color:var(--text-muted);text-align:center;font-size:12.5px;">No checkpoints saved yet. Capture a live RAM + disk snapshot while the VM is running to roll back or resume instantaneously later.</div>`
          : state.instanceSnapshots
              .map((s) => {
                const dt = new Date(s.createdAt).toLocaleString();
                return `
                  <div class="secret-row">
                    <div style="min-width:0;flex:1;">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                        <strong style="font-size:13px;">${escapeHtml(s.name)}</strong>
                        <span class="badge ${s.compatible ? "badge-alpine" : "badge-muted"}">${s.compatible ? "Ready" : "Kernel mismatch"}</span>
                        <span style="font-size:11px;color:var(--text-muted);font-family:var(--font-mono);">${formatBytes(s.sizeBytes)}</span>
                      </div>
                      <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">
                        ${escapeHtml(dt)} · ${s.cpus} vCPU · ${s.memoryMiB} MiB · RAM ${formatBytes(s.ramSnapBytes)} + Disk ${formatBytes(s.diskSnapBytes)}
                      </div>
                    </div>
                    <div style="display:flex;gap:6px;flex-shrink:0;">
                      <button type="button" class="btn btn-primary btn-sm" data-snap-restore="${escapeHtml(s.id)}" ${!s.compatible ? "disabled" : ""} title="Restore VM RAM &amp; OS overlay to this checkpoint">⚡ Restore</button>
                      <button type="button" class="btn btn-sm" data-snap-delete="${escapeHtml(s.id)}" title="Delete snapshot">✕</button>
                    </div>
                  </div>
                `;
              })
              .join("");

      layer.innerHTML = `
        <div class="modal-backdrop" id="modal-backdrop">
          <div class="modal modal-wide">
            <div class="modal-header-row">
              <div>
                <h3>📸 VM Snapshots — ${escapeHtml(inst.name)}</h3>
                <p class="modal-subtitle">
                  Freeze &amp; checkpoint a running Server-VM's exact RAM and <code>ext4</code> OS overlay (${state.instanceSnapshots.length}/${formatQuota(maxSnaps)}). Ideal for instant rollbacks before risky installs or AI agent runs.
                </p>
              </div>
              <button type="button" class="modal-close-x" id="modal-close-x" aria-label="Close">✕</button>
            </div>
            <form id="snapshot-create-form" style="margin-bottom:14px;padding:10px 12px;border-radius:10px;background:var(--bg-root);border:1px solid var(--border);">
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                <input id="snap-name" class="input" type="text" maxlength="48" placeholder="Checkpoint name (e.g. clean-install, before-upgrade)" style="flex:1;min-width:180px;" ${!isRunning ? "disabled" : ""} />
                <button type="submit" class="btn btn-primary btn-sm" id="snap-create-btn" ${!isRunning ? "disabled" : ""}>📸 Capture Snapshot</button>
              </div>
              <label class="checkbox-row" style="margin:8px 0 0;font-size:12px;">
                <input type="checkbox" id="snap-stop-after" ${!isRunning ? "disabled" : ""} />
                <span>Suspend / stop VM immediately after saving snapshot</span>
              </label>
              ${!isRunning ? `<div style="font-size:11.5px;color:var(--text-muted);margin-top:6px;">Start the instance first to capture a live checkpoint (you can still restore any existing snapshot below).</div>` : ""}
            </form>
            <div style="max-height:300px;overflow-y:auto;border:1px solid var(--border);border-radius:10px;padding:4px 10px;">
              ${rowsHtml}
            </div>
            <div class="modal-actions">
              <button type="button" class="btn" id="modal-cancel">Close</button>
            </div>
          </div>
        </div>
      `;

      layer.querySelector("#modal-close-x")?.addEventListener("click", () => closeActiveModal());
      layer.querySelector("#modal-cancel")?.addEventListener("click", () => closeActiveModal());

      layer.querySelector("#snapshot-create-form")?.addEventListener("submit", async (e) => {
        e.preventDefault();
        const btn = document.getElementById("snap-create-btn") as HTMLButtonElement | null;
        const nameInput = document.getElementById("snap-name") as HTMLInputElement | null;
        const stopAfter = (document.getElementById("snap-stop-after") as HTMLInputElement | null)?.checked === true;
        if (btn) {
          btn.disabled = true;
          btn.textContent = "Capturing...";
        }
        try {
          const { snapshot } = await api.createSnapshot(inst.id, {
            name: nameInput?.value.trim() || undefined,
            stopAfter
          });
          state.instanceSnapshots = (await api.listSnapshots(inst.id)).snapshots;
          await refreshInstances(false);
          renderModal();
          toast(`Saved snapshot "${snapshot.name}" (${formatBytes(snapshot.sizeBytes)})`, "success");
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
          if (btn) {
            btn.disabled = false;
            btn.textContent = "📸 Capture Snapshot";
          }
        }
      });

      layer.querySelectorAll<HTMLButtonElement>("[data-snap-restore]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const snapId = btn.dataset.snapRestore!;
          if (!window.confirm("Restore this snapshot? Unsaved RAM & OS overlay changes since the snapshot will be rolled back (/work files are kept).")) {
            return;
          }
          btn.disabled = true;
          btn.textContent = "Restoring...";
          try {
            disconnectWs();
            disposeDesktop();
            await api.restoreSnapshot(inst.id, snapId);
            state.modal = null;
            state.activeTabId = inst.desktop ? DESKTOP_TAB_ID : "default";
            renderModal();
            await refreshInstances(true);
            toast("Snapshot restored & resumed!", "success");
          } catch (err) {
            toast(err instanceof Error ? err.message : String(err), "error");
            btn.disabled = false;
            btn.textContent = "⚡ Restore";
          }
        });
      });

      layer.querySelectorAll<HTMLButtonElement>("[data-snap-delete]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const snapId = btn.dataset.snapDelete!;
          btn.disabled = true;
          try {
            await api.deleteSnapshot(inst.id, snapId);
            state.instanceSnapshots = (await api.listSnapshots(inst.id)).snapshots;
            await refreshInstances(false);
            renderModal();
            toast("Snapshot deleted", "info");
          } catch (err) {
            toast(err instanceof Error ? err.message : String(err), "error");
            btn.disabled = false;
          }
        });
      });
    }
  } else if (state.modal === "edit-file" && inst && state.editingFile) {
    const ef = state.editingFile;
    const lineCount = ef.content ? ef.content.split("\n").length : 1;
    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-editor">
          <div class="modal-header-row">
            <div style="min-width:0;flex:1;">
              <h3 style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <span>📝 /work/${escapeHtml(ef.path)}</span>
                <span id="editor-dirty-dot" class="badge ${ef.dirty ? "badge-alpine" : "badge-muted"}">${ef.dirty ? "Unsaved" : "Saved"}</span>
              </h3>
              <p class="modal-subtitle" id="editor-meta-line">
                ${lineCount} line${lineCount === 1 ? "" : "s"} · ${formatBytes(new TextEncoder().encode(ef.content).byteLength)} · Press <code>Ctrl/Cmd+S</code> to save · <code>Tab</code> inserts 2 spaces
              </p>
            </div>
            <button type="button" class="modal-close-x" id="modal-close-x" aria-label="Close">✕</button>
          </div>
          <div role="alert" id="editor-error"></div>
          <textarea id="inline-file-editor" aria-label="File contents" class="code-editor-area" spellcheck="false" autocapitalize="off" autocorrect="off" autocomplete="off">${escapeHtml(ef.content)}</textarea>
          <div class="modal-actions" style="justify-content:space-between;flex-wrap:wrap;">
            <div style="display:flex;gap:6px;">
              ${!ef.isNew ? `<a class="btn btn-sm" href="${escapeHtml(api.downloadUrl(ef.instanceId, ef.path))}" target="_blank" rel="noopener" style="text-decoration:none;">⬇ Download</a>` : ""}
            </div>
            <div style="display:flex;gap:8px;">
              <button type="button" class="btn" id="modal-cancel">Close</button>
              <button type="button" class="btn btn-primary" id="btn-editor-save">💾 Save File</button>
            </div>
          </div>
        </div>
      </div>
    `;

    const textarea = document.getElementById("inline-file-editor") as HTMLTextAreaElement;
    const dirtyDot = document.getElementById("editor-dirty-dot");
    const metaLine = document.getElementById("editor-meta-line");
    const saveBtn = document.getElementById("btn-editor-save") as HTMLButtonElement;

    const updateEditorMeta = () => {
      if (!state.editingFile) return;
      state.editingFile.content = textarea.value;
      const lines = textarea.value ? textarea.value.split("\n").length : 1;
      const bytes = new TextEncoder().encode(textarea.value).byteLength;
      if (metaLine) {
        metaLine.innerHTML = `${lines} line${lines === 1 ? "" : "s"} · ${formatBytes(bytes)} · Press <code>Ctrl/Cmd+S</code> to save · <code>Tab</code> inserts 2 spaces`;
      }
      if (dirtyDot) {
        dirtyDot.textContent = state.editingFile.dirty ? "Unsaved" : "Saved";
        dirtyDot.className = `badge ${state.editingFile.dirty ? "badge-alpine" : "badge-muted"}`;
      }
    };

    const doSaveFile = async () => {
      if (state.editingFile !== ef || ef.saving) return;
      const error = document.getElementById("editor-error")!;
      error.textContent = "";
      const draft = textarea.value;
      ef.saving = true;
      saveBtn.disabled = true;
      saveBtn.textContent = "Saving...";
      try {
        const res = await api.writeFileContent(ef.instanceId, ef.path, draft, ef.revision);
        ef.revision = res.revision;
        ef.size = res.size;
        ef.modifiedAt = res.modifiedAt;
        ef.isNew = false;
        await browserVms.syncWorkToServer(ef.instanceId, true);
        ef.dirty = textarea.value !== draft;
        updateEditorMeta();
        if (state.filesOpen) void refreshFiles();
        toast("Saved /work/" + ef.path + (ef.dirty ? " · newer changes pending" : ""), "success");
      } catch (err) {
        error.textContent = err instanceof Error ? err.message : String(err);
      } finally {
        ef.saving = false;
        saveBtn.disabled = false;
        saveBtn.textContent = "💾 Save File";
      }
    };

    textarea.addEventListener("input", () => {
      if (state.editingFile) state.editingFile.dirty = true;
      updateEditorMeta();
    });
    textarea.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void doSaveFile();
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        textarea.value = textarea.value.slice(0, start) + "  " + textarea.value.slice(end);
        textarea.selectionStart = textarea.selectionEnd = start + 2;
        if (state.editingFile) state.editingFile.dirty = true;
        updateEditorMeta();
      }
    });
    saveBtn.addEventListener("click", () => void doSaveFile());
    const closeEditor = () => closeActiveModal();
    layer.querySelector("#modal-close-x")?.addEventListener("click", closeEditor);
    layer.querySelector("#modal-cancel")?.addEventListener("click", closeEditor);
    window.setTimeout(() => textarea.focus(), 30);
  } else if (state.modal === "hardware" && inst) {
    const hw = browserVms.getHardwareStatus(inst.id, inst);
    const isRunning = inst.status === "running";
    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-wide">
          <div class="modal-header-row">
            <div>
              <h3>🔌 Browser Hardware Passthrough — ${escapeHtml(inst.name)}</h3>
              <p class="modal-subtitle">
                Attach physical Serial, USB, or Bluetooth LE devices directly from your browser into this 💻 Local Linux VM (Chromium / Chrome / Edge over HTTPS).
              </p>
            </div>
            <button type="button" class="modal-close-x" id="modal-close-x" aria-label="Close">✕</button>
          </div>
          <div class="hw-grid">
            <div class="hw-card">
              <div class="hw-card-head">
                <strong>🔌 Web Serial (<code>/dev/ttyACM0</code>)</strong>
                <span class="badge ${hw.serialEnabled ? "badge-alpine" : "badge-muted"}">${hw.serialEnabled ? "Enabled" : "Off in Settings"}</span>
              </div>
              <p class="hw-card-desc">Flash Arduino / ESP32 / RP2040 boards or talk to UART consoles directly from Linux.</p>
              ${
                hw.serialSlots.length > 0
                  ? hw.serialSlots
                      .map(
                        (s) => `
                        <div class="hw-slot-row">
                          <span><code>/dev/ttyACM${s.slot}</code> · ${escapeHtml(s.label)}</span>
                          <button type="button" class="btn btn-sm" data-detach-serial="${s.slot}">Disconnect</button>
                        </div>`
                      )
                      .join("")
                  : `<div class="hw-empty">No serial port attached.</div>`
              }
              <button type="button" class="btn btn-primary btn-sm" id="btn-hw-serial" ${!isRunning || !hw.serialEnabled || !hw.serialSupported ? "disabled" : ""}>
                ${!hw.serialSupported ? "Unsupported in this browser" : "+ Connect Serial Port"}
              </button>
            </div>

            <div class="hw-card">
              <div class="hw-card-head">
                <strong>🔌 WebUSB</strong>
                <span class="badge ${hw.usbEnabled ? "badge-alpine" : "badge-muted"}">${hw.usbEnabled ? "Enabled" : "Off in Settings"}</span>
              </div>
              <p class="hw-card-desc">Expose USB devices (debug probes, SDRs, microcontrollers) to <code>lsusb</code> and <code>libusb</code>.</p>
              ${
                hw.usbSlots.length > 0
                  ? hw.usbSlots
                      .map(
                        (s) => `
                        <div class="hw-slot-row">
                          <span>Slot ${s.slot + 1} · ${escapeHtml(s.label)}</span>
                          <button type="button" class="btn btn-sm" data-detach-usb="${s.slot}">Disconnect</button>
                        </div>`
                      )
                      .join("")
                  : `<div class="hw-empty">No USB device attached.</div>`
              }
              <button type="button" class="btn btn-primary btn-sm" id="btn-hw-usb" ${!isRunning || !hw.usbEnabled || !hw.usbSupported ? "disabled" : ""}>
                ${!hw.usbSupported ? "Unsupported in this browser" : "+ Connect USB Device"}
              </button>
            </div>

            <div class="hw-card">
              <div class="hw-card-head">
                <strong>📶 Web Bluetooth LE (<code>hci0</code>)</strong>
                <span class="badge ${hw.bluetoothEnabled ? "badge-alpine" : "badge-muted"}">${hw.bluetoothEnabled ? "Enabled" : "Off in Settings"}</span>
              </div>
              <p class="hw-card-desc">Bridge Web Bluetooth GATT peripherals into Linux BlueZ (<code>bluetoothctl</code> / <code>hci0</code>).</p>
              ${
                hw.bluetoothAttached
                  ? `<div class="hw-slot-row">
                       <span><code>hci0</code> · ${escapeHtml(hw.bluetoothLabel || "Virtual LE Controller")}</span>
                       <button type="button" class="btn btn-sm" id="btn-detach-bt">Disconnect</button>
                     </div>`
                  : `<div class="hw-empty">No Bluetooth controller attached.</div>`
              }
              <button type="button" class="btn btn-primary btn-sm" id="btn-hw-bt" ${!isRunning || !hw.bluetoothEnabled || !hw.bluetoothSupported ? "disabled" : ""}>
                ${!hw.bluetoothSupported ? "Unsupported in this browser" : "+ Pair BLE Device"}
              </button>
            </div>
          </div>
          ${
            !hw.serialEnabled || !hw.usbEnabled || !hw.bluetoothEnabled
              ? `<div style="font-size:12px;color:var(--text-muted);margin-top:10px;">Tip: Enable Serial, WebUSB, or Web Bluetooth checkboxes in <strong>⚙ Settings</strong> and restart this Browser VM to activate disabled buses.</div>`
              : ""
          }
          <div class="modal-actions">
            <button type="button" class="btn" id="btn-hw-open-settings">⚙ Open Settings</button>
            <button type="button" class="btn btn-primary" id="modal-cancel">Done</button>
          </div>
        </div>
      </div>
    `;
    layer.querySelector("#modal-close-x")?.addEventListener("click", () => closeActiveModal());
    layer.querySelector("#modal-cancel")?.addEventListener("click", () => closeActiveModal());
    layer.querySelector("#btn-hw-open-settings")?.addEventListener("click", () => {
      state.modal = "rename";
      renderModal();
    });
    layer.querySelector("#btn-hw-serial")?.addEventListener("click", async () => {
      try {
        const res = await browserVms.connectSerialPort(inst.id);
        renderModal();
        toast(`Attached ${res.label} as /dev/ttyACM${res.slot}`, "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
    layer.querySelectorAll<HTMLButtonElement>("[data-detach-serial]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await browserVms.disconnectSerialPort(inst.id, Number(btn.dataset.detachSerial));
        renderModal();
        toast("Serial port disconnected", "info");
      });
    });
    layer.querySelector("#btn-hw-usb")?.addEventListener("click", async () => {
      try {
        const res = await browserVms.connectUsbDevice(inst.id);
        renderModal();
        toast(`Attached USB device: ${res.label}`, "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
    layer.querySelectorAll<HTMLButtonElement>("[data-detach-usb]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await browserVms.disconnectUsbDevice(inst.id, Number(btn.dataset.detachUsb));
        renderModal();
        toast("USB device disconnected", "info");
      });
    });
    layer.querySelector("#btn-hw-bt")?.addEventListener("click", async () => {
      try {
        const res = await browserVms.connectBluetoothDevice(inst.id);
        renderModal();
        toast(`Paired BLE device: ${res.name} (hci0)`, "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
    layer.querySelector("#btn-detach-bt")?.addEventListener("click", async () => {
      await browserVms.disconnectBluetooth(inst.id);
      renderModal();
      toast("Bluetooth controller disconnected", "info");
    });
  } else if (state.modal === "save-template" && inst) {
    const defaultTplName = `${inst.name}-template`.slice(0, 48);
    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-flex">
          <div class="modal-head">
            <div class="modal-head-title">
              <h3>📦 Save as Custom Template</h3>
              <span class="badge badge-${inst.distro}">${escapeHtml(inst.distro)}</span>
            </div>
            <button type="button" class="btn-icon" id="modal-close-x" aria-label="Close">✕</button>
          </div>
          <form id="save-template-form">
            <div class="modal-scroll">
              <p class="modal-subtitle">
                Captures <strong>${escapeHtml(inst.name)}</strong>'s installed packages and OS overlay (<code>kwdata.img</code>) plus safe defaults (RAM, vCPUs, startup command, egress policy).
                <strong>Secrets and VPN keys are never copied.</strong>
              </p>
              <div class="field">
                <label for="stpl-name">Template Name</label>
                <input id="stpl-name" class="input" type="text" required maxlength="48" value="${escapeHtml(defaultTplName)}" placeholder="e.g. agent-base" />
              </div>
              <div class="field">
                <label for="stpl-desc">Description (optional)</label>
                <input id="stpl-desc" class="input" type="text" maxlength="240" placeholder="e.g. Alpine + git, uv, Go CLI tools, OpenTerminal" />
              </div>
              <label class="checkbox-row">
                <input type="checkbox" id="stpl-shared" />
                <span>🌐 Share with all users on this Cloudron instance</span>
              </label>
              <label class="checkbox-row">
                <input type="checkbox" id="stpl-work" />
                <span>Include current <code>/work</code> files as starter skeleton (leave unchecked for clean per-agent workspaces)</span>
              </label>
            </div>
            <div class="modal-actions">
              <button type="button" class="btn" id="modal-cancel">Cancel</button>
              <button type="submit" class="btn btn-primary" id="stpl-submit">📦 Save Template</button>
            </div>
          </form>
        </div>
      </div>
    `;

    layer.querySelector("#modal-close-x")?.addEventListener("click", () => closeActiveModal());
    layer.querySelector("#modal-cancel")?.addEventListener("click", () => closeActiveModal());

    layer.querySelector("#save-template-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("stpl-submit") as HTMLButtonElement;
      const name = (document.getElementById("stpl-name") as HTMLInputElement).value.trim();
      const description = (document.getElementById("stpl-desc") as HTMLInputElement).value.trim();
      const shared = (document.getElementById("stpl-shared") as HTMLInputElement).checked;
      const includeWork = (document.getElementById("stpl-work") as HTMLInputElement).checked;
      btn.disabled = true;
      btn.textContent = "Saving sparse overlay...";
      try {
        const { template } = await api.saveTemplateFromInstance({
          instanceId: inst.id,
          name,
          description,
          shared,
          includeWork
        });
        await refreshTemplates();
        renderApp(false);
        state.modal = "templates";
        renderModal();
        toast(`Saved template "${template.name}" (${formatBytes(template.diskBytes)})`, "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
        btn.disabled = false;
        btn.textContent = "📦 Save Template";
      }
    });
  } else if (state.modal === "templates") {
    const limits = state.limits;
    const restoreDraft = captureBuilder(layer);
    const maxTpls = limits?.maxTemplatesPerUser ?? 16;
    const ownedCount = state.templates.filter((t) => t.isOwner).length;
    const activeJob = state.activeBuildJob;

    const listHtml =
      state.templates.length === 0
        ? `<div class="template-empty">No custom templates yet. Save any configured instance via <strong>⋯ → 📦 Save as Template</strong> or build one below from a setup recipe.</div>`
        : state.templates
            .map((t) => {
              const matchedPreset = t.isOwner
                ? BLUEPRINT_PRESETS.find((p) => p.name === t.name && p.distro === t.distro)
                : undefined;
              const presetOutdated = Boolean(
                matchedPreset &&
                  ((t.recipe || "").trim() !== matchedPreset.recipe.trim() ||
                    (t.startupCommand || "").trim() !== (matchedPreset.startupCommand || "").trim())
              );
              const badges = [
                t.ociImage
                  ? `<span class="badge badge-alpine" title="Imported OCI linux/arm64 image: ${escapeHtml(t.ociImage)}">🐳 OCI</span>`
                  : `<span class="badge badge-${t.distro}">${escapeHtml(t.distro)}</span>`,
                `<span class="badge badge-muted">${formatBytes(t.diskBytes)}</span>`,
                t.desktop && t.desktopBackend === "wayland"
                  ? `<span class="badge badge-base" title="Wayland compositor (wland)">🪟 Wayland</span>`
                  : t.desktop
                    ? `<span class="badge badge-muted" title="Framebuffer desktop (/dev/fb0)">🖥️ fbdev</span>`
                    : "",
                t.shared ? `<span class="badge badge-base">🌐 Shared</span>` : "",
                !t.isOwner ? `<span class="badge badge-muted">by ${escapeHtml(t.ownerName)}</span>` : "",
                t.recipe ? `<span class="badge badge-alpine" title="Built from declarative recipe">📜 Recipe</span>` : "",
                presetOutdated
                  ? `<span class="badge badge-amber" title="A newer built-in preset recipe is available in this Kernbox version">✨ Preset update</span>`
                  : "",
                t.includeWork ? `<span class="badge badge-muted">/work</span>` : ""
              ]
                .filter(Boolean)
                .join(" ");
              return `
                <div class="template-row">
                  <div class="template-row-main">
                    <div class="template-row-head">
                      <strong>${t.ociImage ? "🐳" : "📦"} ${escapeHtml(t.name)}</strong>
                      <div class="template-row-badges">${badges}</div>
                    </div>
                    ${t.description ? `<div class="template-row-desc">${escapeHtml(t.description)}</div>` : ""}
                    <div class="template-row-meta">
                      <code>${escapeHtml(t.id)}</code> · ${t.memoryMiB} MiB · ${t.cpus} vCPU · ${t.diskSizeGiB ?? 4} GiB disk${t.ociImage ? ` · <code>${escapeHtml(t.ociImage)}</code>` : ""}${t.startupCommand ? ` · ⚡ <code>${escapeHtml(t.startupCommand.slice(0, 48))}</code>` : ""}
                    </div>
                  </div>
                  <div class="template-row-actions">
                    <button type="button" class="btn btn-sm btn-primary" data-tpl-use="${escapeHtml(t.id)}" title="Create a new instance from this template">🚀 Use</button>
                    ${presetOutdated && matchedPreset ? `<button type="button" class="btn btn-sm" data-tpl-update-preset="${escapeHtml(t.id)}" data-preset-id="${escapeHtml(matchedPreset.id)}" title="Replace saved recipe with the latest built-in preset and rebuild in place" ${activeJob?.status === "running" ? "disabled" : ""}>↻ Update Preset</button>` : ""}
                    ${t.isOwner && t.recipe ? `<button type="button" class="btn btn-sm" data-tpl-edit="${escapeHtml(t.id)}" title="Load recipe into editor to tweak and rebuild" ${activeJob?.status === "running" ? "disabled" : ""}>✎ Edit</button>` : ""}
                    ${t.isOwner && t.recipe ? `<button type="button" class="btn btn-sm" data-tpl-rebuild="${escapeHtml(t.id)}" title="Rebuild template from its currently saved recipe" ${activeJob?.status === "running" ? "disabled" : ""}>🔨 Rebuild</button>` : ""}
                    ${t.isOwner ? `<button type="button" class="btn btn-sm" data-tpl-share="${escapeHtml(t.id)}" data-tpl-shared="${t.shared ? "1" : "0"}" title="Toggle sharing with all Cloudron users">${t.shared ? "🔒 Private" : "🌐 Share"}</button>` : ""}
                    ${t.isOwner ? `<button type="button" class="btn btn-sm btn-danger" data-tpl-delete="${escapeHtml(t.id)}" title="Delete template">✕</button>` : ""}
                  </div>
                </div>`;
            })
            .join("");

    const buildBannerHtml = activeJob
      ? `<div class="build-job-box" id="tpl-build-box">
           <div class="build-job-head">
             <span class="build-job-status" id="tpl-build-status">
               ${
                 activeJob.status === "running"
                   ? `<span class="spinner spinner-sm" aria-hidden="true"></span><span>${activeJob.id.startsWith("oci-") ? "Importing OCI image" : "Building"} <strong>${escapeHtml(activeJob.name)}</strong> (${escapeHtml(activeJob.distro)})…</span>`
                   : activeJob.status === "succeeded"
                     ? `<span>✅ Ready: <strong>${escapeHtml(activeJob.name)}</strong></span>`
                     : `<span>❌ Failed: <strong>${escapeHtml(activeJob.name)}</strong>${activeJob.error ? ` — ${escapeHtml(activeJob.error)}` : ""}</span>`
               }
             </span>
             <span class="build-job-actions">
               <button type="button" class="btn btn-sm btn-ghost" id="tpl-build-copy" title="Copy full build log">📋 Copy</button>
               ${activeJob.status !== "running" ? `<button type="button" class="btn btn-sm btn-ghost" id="tpl-build-dismiss">Dismiss</button>` : ""}
             </span>
           </div>
           <pre class="build-log" id="tpl-build-log">${escapeHtml(activeJob.log)}</pre>
           <div class="build-log-hint" id="tpl-build-scroll-hint" style="display:none;">
             <span>Auto-scroll paused while reading / selecting text</span>
             <button type="button" class="btn btn-sm btn-ghost" id="tpl-build-jump">↓ Jump to bottom</button>
           </div>
         </div>`
      : "";

    const bpMinDisk = state.limits?.minDiskGiB ?? 4;
    const bpMaxDisk = state.limits?.maxDiskGiB ?? 32;
    const bpDefaultDisk = state.limits?.defaultDiskGiB ?? 4;
    const bpDiskOptions = [4, 8, 16, 32, 64, 128, 256].filter((g) => g >= bpMinDisk && g <= bpMaxDisk);
    if (!bpDiskOptions.includes(bpDefaultDisk)) bpDiskOptions.push(bpDefaultDisk);
    if (!bpDiskOptions.includes(bpMaxDisk)) bpDiskOptions.push(bpMaxDisk);
    bpDiskOptions.sort((a, b) => a - b);

    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-wide modal-flex">
          <div class="modal-head">
            <div class="modal-head-title">
              <h3>📦 Custom Templates, OCI Import &amp; Blueprint Builder</h3>
              <span class="badge badge-muted">${ownedCount} / ${formatQuota(maxTpls)} owned</span>
            </div>
            <button type="button" class="btn-icon" id="modal-close-x" aria-label="Close">✕</button>
          </div>
          <div class="modal-scroll">
            <p class="modal-subtitle">
              Reusable golden images for multi-agent identities, repeatable dev stacks, or imported <code>linux/arm64</code> OCI/Docker container images (zero Docker daemon required). Secrets &amp; VPN credentials are never stored in templates.
            </p>

            <div class="template-list">${listHtml}</div>

            ${buildBannerHtml}

            <details class="blueprint-builder" id="oci-import-details">
              <summary>🐳 Import OCI / Docker Image (<code>linux/arm64</code> · Docker Hub, GHCR, Quay)</summary>
              <div class="blueprint-body">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
                  <span style="font-size:11.5px;color:var(--text-secondary);">Quick images:</span>
                  <button type="button" class="btn btn-sm preset-pill" data-oci-preset="python:3.12-alpine">🐍 python:3.12-alpine</button>
                  <button type="button" class="btn btn-sm preset-pill" data-oci-preset="node:22-slim">🟢 node:22-slim</button>
                  <button type="button" class="btn btn-sm preset-pill" data-oci-preset="ubuntu:24.04">🟠 ubuntu:24.04</button>
                  <button type="button" class="btn btn-sm preset-pill" data-oci-preset="golang:1.24-alpine">🐹 golang:1.24-alpine</button>
                </div>
                <form id="oci-import-form">
                  <div class="form-grid-2">
                    <div class="field" style="margin-bottom:8px;">
                      <label for="oci-image">OCI Image Reference (<code>linux/arm64</code>)</label>
                      <input id="oci-image" class="input" type="text" required maxlength="512" placeholder="e.g. python:3.12-alpine, ghcr.io/owner/app:latest" autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false" style="font-family:var(--font-mono);font-size:12px;" />
                    </div>
                    <div class="field" style="margin-bottom:8px;">
                      <label for="oci-name">Template Name (optional)</label>
                      <input id="oci-name" class="input" type="text" maxlength="48" placeholder="Auto-derived from image name" />
                    </div>
                  </div>
                  <div class="form-grid-2">
                    <div class="field" style="margin-bottom:8px;">
                      <label for="oci-startup">Startup Command Override (optional — defaults to OCI CMD/ENTRYPOINT)</label>
                      <input id="oci-startup" class="input" type="text" maxlength="1024" placeholder="Leave blank to use image CMD" autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false" style="font-family:var(--font-mono);font-size:12px;" />
                    </div>
                    <div class="field" style="margin-bottom:8px;">
                      <label for="oci-disk">OS Overlay Disk (Sparse)</label>
                      <select id="oci-disk" class="input">
                        ${bpDiskOptions
                          .map((g) => `<option value="${g}" ${g === bpDefaultDisk ? "selected" : ""}>${g} GiB</option>`)
                          .join("")}
                      </select>
                    </div>
                  </div>
                  <details style="margin:4px 0 8px;">
                    <summary style="font-size:12px;color:var(--text-secondary);cursor:pointer;">🔒 Private Registry Credentials (optional, never persisted)</summary>
                    <div class="form-grid-2" style="margin-top:6px;">
                      <div class="field" style="margin-bottom:4px;">
                        <label for="oci-user">Registry Username</label>
                        <input id="oci-user" class="input" type="text" autocomplete="off" placeholder="e.g. github-user" />
                      </div>
                      <div class="field" style="margin-bottom:4px;">
                        <label for="oci-pass">Registry Password / Token</label>
                        <input id="oci-pass" class="input" type="password" autocomplete="new-password" placeholder="ghp_... / dckr_pat_..." />
                      </div>
                    </div>
                  </details>
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:4px;">
                    <label class="checkbox-row" style="margin:0;">
                      <input type="checkbox" id="oci-shared" />
                      <span>🌐 Share with all users</span>
                    </label>
                    <button type="submit" class="btn btn-primary btn-sm" id="oci-submit" ${activeJob?.status === "running" ? "disabled" : ""}>🐳 Import OCI Image</button>
                  </div>
                </form>
              </div>
            </details>

            <details class="blueprint-builder" id="bp-details" ${state.templates.length === 0 || activeJob ? "open" : ""}>
              <summary id="bp-summary">🔨 Build New Template from Setup Recipe (Mini-Dockerfile)</summary>
              <div class="blueprint-body">
                <div id="bp-edit-banner" style="display:none;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;margin-bottom:10px;border-radius:8px;background:var(--accent-bg);border:1px solid rgba(56,189,248,0.3);font-size:12px;color:var(--accent);">
                  <span id="bp-edit-label">Editing recipe</span>
                  <button type="button" class="btn btn-sm btn-ghost" id="bp-edit-cancel">Cancel edit</button>
                </div>
                <div id="bp-presets-row" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
                  <span style="font-size:11.5px;color:var(--text-secondary);">Starter presets:</span>
                  ${BLUEPRINT_PRESETS.map(
                    (p) =>
                      `<button type="button" class="btn btn-sm preset-pill" data-bp-preset="${escapeHtml(p.id)}">${escapeHtml(p.label)}</button>`
                  ).join("")}
                </div>
                <form id="blueprint-build-form">
                  <div class="form-grid-3">
                    <div class="field" style="margin-bottom:8px;">
                      <label for="bp-name">Template Name</label>
                      <input id="bp-name" class="input" type="text" required maxlength="48" placeholder="e.g. agent-base" />
                    </div>
                    <div class="field" style="margin-bottom:8px;">
                      <label for="bp-distro">Base Distro</label>
                      <select id="bp-distro" class="input">
                        <option value="alpine" selected>Alpine Linux</option>
                        <option value="debian">Debian 13</option>
                        <option value="base">BusyBox Base</option>
                      </select>
                    </div>
                    <div class="field" style="margin-bottom:8px;" title="Sparse ext4 OS overlay size for this golden template">
                      <label for="bp-disk">OS Disk (Sparse)</label>
                      <select id="bp-disk" class="input">
                        ${bpDiskOptions
                          .map((g) => `<option value="${g}" ${g === bpDefaultDisk ? "selected" : ""}>${g} GiB</option>`)
                          .join("")}
                      </select>
                    </div>
                  </div>
                  <div class="field" style="margin-bottom:8px;">
                    <label for="bp-desc">Description (optional)</label>
                    <input id="bp-desc" class="input" type="text" maxlength="240" placeholder="e.g. git, uv, Go CLI tools + OpenTerminal" />
                  </div>
                  <div class="field" style="margin-bottom:8px;">
                    <label for="bp-recipe">Setup Recipe (<code>/bin/sh -e</code> as root inside temporary build VM)</label>
                    <textarea id="bp-recipe" class="input" rows="4" required placeholder="apk add --no-cache git curl go python3&#10;curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh" autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false" style="font-family:var(--font-mono);font-size:12px;"></textarea>
                  </div>
                  <div class="field" style="margin-bottom:8px;">
                    <label for="bp-startup">Default Startup Command for instances created from this template (optional)</label>
                    <input id="bp-startup" class="input" type="text" maxlength="1024" placeholder="e.g. openterminal --port 8080" autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false" style="font-family:var(--font-mono);font-size:12px;" />
                  </div>
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:4px;">
                    <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;">
                      <label class="checkbox-row" style="margin:0;">
                        <input type="checkbox" id="bp-desktop" />
                        <span>🖥️ Graphical Desktop</span>
                      </label>
                      <label for="bp-desktop-backend">Desktop backend</label>
                  <select id="bp-desktop-backend" class="input" style="width:auto;padding:3px 7px;font-size:12px;">
                        <option value="fbdev">fbdev (Xorg)</option>
                        <option value="wayland">🪟 Wayland (wland)</option>
                      </select>
                      <label class="checkbox-row" style="margin:0;">
                        <input type="checkbox" id="bp-keepalive" />
                        <span>Default Keep Alive</span>
                      </label>
                      <label class="checkbox-row" style="margin:0;">
                        <input type="checkbox" id="bp-shared" />
                        <span>🌐 Share with all users</span>
                      </label>
                    </div>
                    <button type="submit" class="btn btn-primary btn-sm" id="bp-submit" ${activeJob?.status === "running" ? "disabled" : ""}>🔨 Build Template</button>
                  </div>
                </form>
              </div>
            </details>
          </div>
          <div class="modal-actions">
            ${inst ? `<button type="button" class="btn" id="tpl-save-current">📦 Save "${escapeHtml(inst.name)}" as Template</button>` : ""}
            <button type="button" class="btn" id="modal-cancel">Close</button>
          </div>
        </div>
      </div>
    `;

    // Smart auto-scroll & text-selection preservation for live build log
    const logEl = document.getElementById("tpl-build-log");
    const scrollHintEl = document.getElementById("tpl-build-scroll-hint") as HTMLElement | null;
    const isNearBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 36;
    let followBuildLog = true;
    let lastRenderedLog = activeJob?.log ?? "";

    const updateScrollHint = () => {
      if (!scrollHintEl || !logEl) return;
      const show = !followBuildLog && logEl.scrollHeight > logEl.clientHeight + 24;
      scrollHintEl.style.display = show ? "flex" : "none";
    };

    if (logEl) {
      logEl.scrollTop = logEl.scrollHeight;
      logEl.addEventListener("scroll", () => {
        followBuildLog = isNearBottom(logEl);
        updateScrollHint();
      });
    }

    layer.querySelector("#tpl-build-jump")?.addEventListener("click", () => {
      if (!logEl) return;
      followBuildLog = true;
      logEl.scrollTop = logEl.scrollHeight;
      updateScrollHint();
    });

    layer.querySelector("#tpl-build-copy")?.addEventListener("click", async () => {
      const text = state.activeBuildJob?.log ?? logEl?.textContent ?? "";
      try {
        await navigator.clipboard.writeText(text);
        toast("Build log copied to clipboard", "success");
      } catch {
        toast("Could not copy build log", "error");
      }
    });

    restoreDraft();
    let editingTemplateId: string | null = null;
    const bpNameEl = document.getElementById("bp-name") as HTMLInputElement;
    const bpDistroEl = document.getElementById("bp-distro") as HTMLSelectElement;
    const bpDiskEl = document.getElementById("bp-disk") as HTMLSelectElement;
    const bpDescEl = document.getElementById("bp-desc") as HTMLInputElement;
    const bpRecipeEl = document.getElementById("bp-recipe") as HTMLTextAreaElement;
    const bpStartupEl = document.getElementById("bp-startup") as HTMLInputElement;
    const bpKeepAliveEl = document.getElementById("bp-keepalive") as HTMLInputElement;
    const bpSharedEl = document.getElementById("bp-shared") as HTMLInputElement;
    const bpSubmitEl = document.getElementById("bp-submit") as HTMLButtonElement;
    const bpEditBanner = document.getElementById("bp-edit-banner") as HTMLElement;
    const bpEditLabel = document.getElementById("bp-edit-label") as HTMLElement;
    const bpDetailsEl = document.getElementById("bp-details") as HTMLDetailsElement;

    for (const details of layer.querySelectorAll<HTMLElement>(".blueprint-builder")) {
      details.addEventListener("input", () => {
        details.dataset.dirty = "true";
        details.dataset.version = String(Number(details.dataset.version ?? 0) + 1);
      });
    }
    if (bpDetailsEl.dataset.editing) {
      editingTemplateId = bpDetailsEl.dataset.editing;
      bpEditBanner.style.display = "flex";
      bpEditLabel.textContent = "Rebuild " + bpNameEl.value + " in place";
      bpSubmitEl.textContent = "Rebuild " + bpNameEl.value;
    }
    const confirmUpdate = (id: string, nextRecipe: string, startup: string) => {
      const current = state.templates.find(t => t.id === id);
      if (!current || !current.isOwner) return false;
      return window.confirm("Replace template “" + current.name + "” in place? Future instances will use this version.\n\nCurrent recipe\n" +
        (current.recipe || "—") + "\nStartup: " + (current.startupCommand || "—") + "\n\nNew recipe\n" + nextRecipe + "\nStartup: " + (startup || "—"));
    };
    const exitEditMode = () => {
      delete bpDetailsEl.dataset.editing;
      editingTemplateId = null;
      bpEditBanner.style.display = "none";
      bpNameEl.disabled = false;
      bpDistroEl.disabled = false;
      bpSubmitEl.textContent = "🔨 Build Template";
    };

    layer.querySelector("#bp-edit-cancel")?.addEventListener("click", () => {
      exitEditMode();
    });

    // Poll active build job live every 1s without clobbering scroll position or text selection
    stopTemplateBuildPoll();
    if (activeJob && activeJob.status === "running") {
      const pollJobId = activeJob.id;
      templateBuildPollTimer = window.setInterval(async () => {
        if (state.modal !== "templates") {
          stopTemplateBuildPoll();
          return;
        }
        try {
          const { job } = await api.getTemplateBuild(pollJobId);
          if (!bpDetailsEl.isConnected || state.modal !== "templates" || state.activeBuildJob?.id !== pollJobId) return;
          state.activeBuildJob = job;
          const curLog = document.getElementById("tpl-build-log");
          if (curLog && job.log !== lastRenderedLog) {
            const shouldFollow = followBuildLog && isNearBottom(curLog);
            if (lastRenderedLog.length > 0 && job.log.startsWith(lastRenderedLog)) {
              const delta = job.log.slice(lastRenderedLog.length);
              curLog.appendChild(document.createTextNode(delta));
            } else {
              const prevScrollTop = curLog.scrollTop;
              curLog.textContent = job.log;
              if (!shouldFollow) curLog.scrollTop = prevScrollTop;
            }
            lastRenderedLog = job.log;
            if (shouldFollow) {
              curLog.scrollTop = curLog.scrollHeight;
            }
            updateScrollHint();
          }
          if (job.status !== "running") {
            stopTemplateBuildPoll();
            await refreshTemplates();
            if (!bpDetailsEl.isConnected || state.modal !== "templates") return;
            renderApp(false);
            renderModal();
            if (job.status === "succeeded") {
              toast(`Template "${job.name}" built & ready!`, "success");
            } else {
              toast(`Template build failed: ${job.error || "see log"}`, "error");
            }
          }
        } catch {
          // retry next tick
        }
      }, 1000);
    }

    layer.querySelector("#modal-close-x")?.addEventListener("click", () => closeActiveModal());
    layer.querySelector("#modal-cancel")?.addEventListener("click", () => closeActiveModal());

    layer.querySelector("#tpl-build-dismiss")?.addEventListener("click", () => {
      state.activeBuildJob = null;
      renderApp(false);
      renderModal();
    });

    layer.querySelector("#tpl-save-current")?.addEventListener("click", () => {
      if (!canLeaveBuilder()) return;
      stopTemplateBuildPoll();
      state.modal = "save-template";
      renderModal();
    });

    layer.querySelectorAll<HTMLButtonElement>("[data-bp-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const preset = BLUEPRINT_PRESETS.find((p) => p.id === btn.dataset.bpPreset);
        if (!preset || !canLeaveBuilder("#bp-details")) return;
        delete bpDetailsEl.dataset.dirty;
        layer!.querySelectorAll(".preset-pill").forEach((b) => b.classList.remove("is-active"));
        btn.classList.add("is-active");
        exitEditMode();
        let name = preset.name;
        let suffix = 1;
        while (state.templates.some(t => t.name === name)) name = preset.name.slice(0, 38) + "-copy-" + suffix++;
        bpNameEl.value = name;
        bpDistroEl.value = preset.distro;
        bpDiskEl.value = String(bpDiskOptions.find(g => g >= (preset.diskSizeGiB ?? bpDefaultDisk)) ?? bpDiskOptions.at(-1));
        bpDescEl.value = preset.description;
        bpRecipeEl.value = preset.recipe;
        bpStartupEl.value = preset.startupCommand || "";
        (document.getElementById("bp-desktop") as HTMLInputElement).checked = Boolean(preset.desktop);
        (document.getElementById("bp-desktop-backend") as HTMLSelectElement).value = preset.desktopBackend ?? "fbdev";
        bpKeepAliveEl.checked = false;
        bpSharedEl.checked = false;
        if (name !== preset.name) toast("Creating a private copy. Use Update Preset on the existing template to replace it.", "info");
      });
    });

    layer.querySelectorAll<HTMLButtonElement>("[data-oci-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ref = btn.dataset.ociPreset || "";
        const imgEl = document.getElementById("oci-image") as HTMLInputElement | null;
        if (imgEl && ref) {
          imgEl.value = ref;
          imgEl.focus();
        }
      });
    });

    layer.querySelector("#oci-import-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const image = (document.getElementById("oci-image") as HTMLInputElement).value.trim();
      const name = (document.getElementById("oci-name") as HTMLInputElement).value.trim() || undefined;
      const startupCommand = (document.getElementById("oci-startup") as HTMLInputElement).value.trim() || undefined;
      const diskSizeGiB = Number((document.getElementById("oci-disk") as HTMLSelectElement).value) || bpDefaultDisk;
      const username = (document.getElementById("oci-user") as HTMLInputElement).value.trim() || undefined;
      const password = (document.getElementById("oci-pass") as HTMLInputElement).value || undefined;
      const shared = (document.getElementById("oci-shared") as HTMLInputElement).checked;
      const submitBtn = document.getElementById("oci-submit") as HTMLButtonElement;
      if (!image) return;
      submitBtn.disabled = true;
      submitBtn.textContent = "Importing OCI image...";
      try {
        const { job } = await api.importOciTemplate({
          image,
          name,
          startupCommand,
          diskSizeGiB,
          shared,
          ...(username ? { username } : {}),
          ...(password ? { password } : {})
        });
        state.activeBuildJob = job;
        if (!submitBtn.isConnected) return;
        const details = submitBtn.closest("details")!;
        delete details.dataset.dirty;
        (details.querySelector("#oci-pass") as HTMLInputElement).value = "";
        renderApp(false);
        renderModal();
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
        submitBtn.disabled = false;
        submitBtn.textContent = "🐳 Import OCI Image";
      }
    });

    layer.querySelectorAll<HTMLButtonElement>("[data-tpl-update-preset]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.tplUpdatePreset!;
        const presetId = btn.dataset.presetId!;
        const preset = BLUEPRINT_PRESETS.find((p) => p.id === presetId);
        if (!preset || !confirmUpdate(id, preset.recipe, preset.startupCommand ?? "")) return;
        btn.disabled = true;
        try {
          const { job } = await api.rebuildTemplate(id, {
            description: preset.description,
            startupCommand: preset.startupCommand || "",
            recipe: preset.recipe,
            desktop: preset.desktop,
            desktopBackend: preset.desktopBackend
          });
          state.activeBuildJob = job;
          renderApp(false);
          renderModal();
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
          btn.disabled = false;
        }
      });
    });

    layer.querySelectorAll<HTMLButtonElement>("[data-tpl-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tpl = state.templates.find((t) => t.id === btn.dataset.tplEdit);
        if (!tpl) return;
        if (!canLeaveBuilder("#bp-details")) return;
        delete bpDetailsEl.dataset.dirty;
        bpDetailsEl.dataset.editing = tpl.id;
        editingTemplateId = tpl.id;
        layer!.querySelectorAll(".preset-pill").forEach((b) => b.classList.remove("is-active"));
        bpNameEl.value = tpl.name;
        bpNameEl.disabled = true;
        bpDistroEl.value = tpl.distro;
        bpDistroEl.disabled = true;
        const tplDisk = tpl.diskSizeGiB ?? bpDefaultDisk;
        const targetDisk = bpDiskOptions.find((g) => g >= tplDisk) ?? bpDiskOptions[bpDiskOptions.length - 1];
        if (targetDisk) bpDiskEl.value = String(targetDisk);
        bpDescEl.value = tpl.description || "";
        bpRecipeEl.value = tpl.recipe || "";
        bpStartupEl.value = tpl.startupCommand || "";
        const bpDesktopEl = document.getElementById("bp-desktop") as HTMLInputElement | null;
        if (bpDesktopEl) bpDesktopEl.checked = Boolean(tpl.desktop);
        const bpDesktopBackendEl = document.getElementById("bp-desktop-backend") as HTMLSelectElement | null;
        if (bpDesktopBackendEl) bpDesktopBackendEl.value = tpl.desktopBackend === "wayland" ? "wayland" : "fbdev";
        bpKeepAliveEl.checked = tpl.keepAlive;
        bpSharedEl.checked = tpl.shared;
        bpEditLabel.textContent = `✎ Editing recipe for "${tpl.name}" — submitting will rebuild in place`;
        bpEditBanner.style.display = "flex";
        bpSubmitEl.textContent = `🔨 Rebuild "${tpl.name}"`;
        bpDetailsEl.open = true;
        bpRecipeEl.focus();
      });
    });

    layer.querySelector("#blueprint-build-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = bpNameEl.value.trim();
      const distro = bpDistroEl.value as DistroId;
      const diskSizeGiB = Number(bpDiskEl.value) || bpDefaultDisk;
      const description = bpDescEl.value.trim();
      const recipe = bpRecipeEl.value.trim();
      const startupCommand = bpStartupEl.value.trim();
      const desktop = Boolean((document.getElementById("bp-desktop") as HTMLInputElement | null)?.checked);
      const desktopBackend = ((document.getElementById("bp-desktop-backend") as HTMLSelectElement | null)?.value ||
        "fbdev") as DesktopBackend;
      const keepAlive = bpKeepAliveEl.checked;
      const shared = bpSharedEl.checked;
      if (editingTemplateId && !confirmUpdate(editingTemplateId, recipe, startupCommand)) return;
      const submittedVersion = bpDetailsEl.dataset.version;
      bpSubmitEl.disabled = true;
      bpSubmitEl.textContent = editingTemplateId ? "Rebuilding VM..." : "Starting build VM...";
      try {
        if (editingTemplateId) {
          const { job } = await api.rebuildTemplate(editingTemplateId, {
            description, startupCommand, keepAlive, shared,
            recipe,
            diskSizeGiB,
            desktop,
            desktopBackend
          });
          state.activeBuildJob = job;
        } else {
          const { job } = await api.buildTemplate({
            name,
            description,
            distro,
            diskSizeGiB,
            desktop,
            desktopBackend,
            recipe,
            startupCommand,
            keepAlive,
            shared
          });
          state.activeBuildJob = job;
        }
        if (!bpDetailsEl.isConnected) return;
        if (bpDetailsEl.dataset.version === submittedVersion) {
          delete bpDetailsEl.dataset.dirty;
          exitEditMode();
          (bpDetailsEl.querySelector("form") as HTMLFormElement).reset();
        }
        renderApp(false);
        renderModal();
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
        bpSubmitEl.disabled = false;
        bpSubmitEl.textContent = editingTemplateId ? `🔨 Rebuild "${name}"` : "🔨 Build Template";
      }
    });

    layer.querySelectorAll<HTMLButtonElement>("[data-tpl-use]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!canLeaveBuilder()) return;
        stopTemplateBuildPoll();
        state.createFromTemplateId = btn.dataset.tplUse || null;
        state.modal = "create";
        renderModal();
      });
    });

    layer.querySelectorAll<HTMLButtonElement>("[data-tpl-rebuild]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.tplRebuild!;
        const tpl = state.templates.find(t => t.id === id);
        if (!tpl || !confirmUpdate(id, tpl.recipe ?? "", tpl.startupCommand ?? "")) return;
        btn.disabled = true;
        try {
          const { job } = await api.rebuildTemplate(id);
          state.activeBuildJob = job;
          renderApp(false);
          renderModal();
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
          btn.disabled = false;
        }
      });
    });

    layer.querySelectorAll<HTMLButtonElement>("[data-tpl-share]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.tplShare!;
        const nextShared = btn.dataset.tplShared !== "1";
        btn.disabled = true;
        try {
          await api.updateTemplate(id, { shared: nextShared });
          await refreshTemplates();
          renderModal();
          toast(nextShared ? "Template is now shared with all Cloudron users" : "Template is now private", "success");
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
          btn.disabled = false;
        }
      });
    });

    layer.querySelectorAll<HTMLButtonElement>("[data-tpl-delete]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.tplDelete!;
        if (!window.confirm("Delete this custom template permanently? Existing instances created from it are unaffected.")) {
          return;
        }
        btn.disabled = true;
        try {
          await api.deleteTemplate(id);
          await refreshTemplates();
          renderApp(false);
          renderModal();
          toast("Template deleted", "info");
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
          btn.disabled = false;
        }
      });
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
  } else if (state.modal === "api-tokens") {
    const origin = window.location.origin;
    const sampleInstId = inst?.id || "<INSTANCE_ID>";
    const rawToken = state.newlyCreatedToken;
    const mcpSnippet = JSON.stringify(
      {
        mcpServers: {
          kernbox: {
            url: `${origin}/mcp`,
            headers: {
              Authorization: `Bearer ${rawToken || "kbx_YOUR_TOKEN"}`
            }
          }
        }
      },
      null,
      2
    );
    const curlSnippet = `curl -s -X POST "${origin}/api/instances/${sampleInstId}/exec" \\\n  -H "Authorization: Bearer ${rawToken || "kbx_YOUR_TOKEN"}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"command":"uname -a && nproc","shell":true,"autoStart":true}'`;

    const tokensHtml =
      state.apiTokens.length === 0
        ? `<div style="padding:12px;color:var(--text-muted);font-size:12.5px;text-align:center;border:1px dashed var(--border);border-radius:8px;">
             No API tokens yet. Create one below for AI agents (MCP), n8n, iOS Shortcuts, or curl scripts.
           </div>`
        : state.apiTokens
            .map((t) => {
              const scopeCls = t.scope === "full" ? "badge-debian" : t.scope === "exec" ? "badge-alpine" : "badge-muted";
              const metaParts = [
                `${t.prefix}…`,
                t.lastUsedAt ? `used ${new Date(t.lastUsedAt).toLocaleDateString()}` : "never used",
                t.expiresAt ? `exp ${new Date(t.expiresAt).toLocaleDateString()}` : "no expiry"
              ];
              return `
                <div class="secret-row">
                  <div style="min-width:0;flex:1;">
                    <div class="secret-key" style="display:flex;align-items:center;gap:6px;">
                      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(t.name)}</span>
                      <span class="badge ${scopeCls}">${escapeHtml(t.scope)}</span>
                    </div>
                    <div class="secret-meta">${escapeHtml(metaParts.join(" · "))}</div>
                  </div>
                  <button type="button" class="btn btn-danger btn-sm token-revoke-btn" data-token-id="${escapeHtml(t.id)}">Revoke</button>
                </div>
              `;
            })
            .join("");

    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-wide">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;flex-wrap:wrap;">
            <h3 style="margin:0;">REST API &amp; MCP Access</h3>
            <div style="display:flex;align-items:center;gap:6px;">
              <a class="docs-link-btn" href="${DOCS_URL}/guide/api-and-mcp" target="_blank" rel="noopener">📖 MCP Guide ↗</a>
              <a class="btn btn-sm" href="/api/openapi.json" target="_blank" rel="noopener" style="text-decoration:none;">OpenAPI JSON ↗</a>
            </div>
          </div>
          <p style="color:var(--text-secondary);font-size:12.5px;margin:0 0 12px;">
            Personal Access Tokens (<code>kbx_…</code>) authenticate REST API calls, <code>/exec</code>, and the built-in MCP server at <code>${escapeHtml(origin)}/mcp</code>. Tokens are stored SHA-256 hashed and cannot read or modify Secrets or mint new tokens.
          </p>

          ${
            rawToken
              ? `<div style="background:#0c221b;border:1px solid rgba(52,211,153,0.45);border-radius:10px;padding:12px;margin-bottom:14px;">
                   <div style="font-size:12.5px;font-weight:600;color:#bbf7d0;margin-bottom:6px;">Copy your new token now — it won't be shown again:</div>
                   <div style="display:flex;gap:6px;align-items:center;margin-bottom:8px;">
                     <input id="new-token-plaintext" class="input" type="text" readonly value="${escapeHtml(rawToken)}" style="font-family:var(--font-mono);font-size:12.5px;" />
                     <button type="button" class="btn btn-primary btn-sm" id="copy-new-token">Copy</button>
                   </div>
                 </div>`
              : ""
          }

          <div class="secret-list" style="margin:0 0 14px;">${tokensHtml}</div>

          ${state.auth?.canManageMcpClients ? `
            <details id="mcp-admin" style="margin-bottom:16px;">
              <summary style="cursor:pointer;">Pending MCP registrations · Admin</summary>
              <p>Unconfirmed clients expire after 15 minutes. Removing a pending registration requires the client to register again.</p>
              <button type="button" class="btn btn-sm" id="refresh-mcp">Refresh</button>
              <div id="mcp-pending" aria-live="polite"></div>
            </details>` : ""}
          <form id="token-create-form" style="border-top:1px solid var(--border);padding-top:12px;">
            <div class="token-create-grid">
              <div class="field" style="margin:0;">
                <label for="tok-name">Token Name</label>
                <input id="tok-name" class="input" type="text" required maxlength="64" placeholder="e.g. Antigravity MCP" />
              </div>
              <div class="field" style="margin:0;">
                <label for="tok-scope">Scope</label>
                <select id="tok-scope" class="input">
                  <option value="full">Full (create/exec/delete)</option>
                  <option value="exec" selected>Exec (run/files/shares)</option>
                  <option value="read">Read-only (+ export)</option>
                </select>
              </div>
              <div class="field" style="margin:0;">
                <label for="tok-ttl">Expires</label>
                <select id="tok-ttl" class="input">
                  <option value="30" selected>30 days</option>
                  <option value="90">90 days</option>
                  <option value="365">1 year</option>
                  <option value="0">Never</option>
                </select>
              </div>
            </div>
            <button type="submit" class="btn btn-primary btn-sm" style="width:100%;">+ Generate API Token</button>
          </form>

          <details style="margin-top:14px;border-top:1px solid var(--border);padding-top:10px;" ${rawToken ? "open" : ""}>
            <summary style="cursor:pointer;font-size:12.5px;font-weight:600;color:var(--text-secondary);">Quick Examples (MCP Config &amp; curl /exec)</summary>
            <div style="margin-top:8px;">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                <span style="font-size:11.5px;color:var(--text-muted);">MCP Server Config (Claude / Antigravity / Cursor)</span>
                <button type="button" class="btn btn-sm" id="copy-mcp-snippet">Copy MCP JSON</button>
              </div>
              <pre style="margin:0 0 10px;padding:8px 10px;background:var(--bg-root);border:1px solid var(--border);border-radius:8px;font-size:11.5px;overflow-x:auto;color:var(--accent);">${escapeHtml(mcpSnippet)}</pre>
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
                <span style="font-size:11.5px;color:var(--text-muted);">REST API Exec Example</span>
                <button type="button" class="btn btn-sm" id="copy-curl-snippet">Copy curl</button>
              </div>
              <pre style="margin:0;padding:8px 10px;background:var(--bg-root);border:1px solid var(--border);border-radius:8px;font-size:11.5px;overflow-x:auto;color:var(--text-secondary);">${escapeHtml(curlSnippet)}</pre>
            </div>
          </details>

          <div class="modal-actions">
            <button type="button" class="btn" id="modal-cancel">Close</button>
          </div>
        </div>
      </div>
    `;

    layer.querySelector("#modal-cancel")?.addEventListener("click", () => {
      state.newlyCreatedToken = null;
      state.modal = null;
      renderModal();
    });
    const adminPanel = layer.querySelector<HTMLDetailsElement>("#mcp-admin");
    const pending = layer.querySelector<HTMLElement>("#mcp-pending");
    if (adminPanel && pending) {
      let revision = 0;
      const refresh = async () => {
        const current = ++revision;
        pending.textContent = "Loading registrations…";
        try {
          const info = await api.mcpRegistrations();
          if (current !== revision) return;
          const status = !info.configured ? "Disabled by server configuration" : info.pausedUntil
            ? "Paused until " + new Date(info.pausedUntil).toLocaleTimeString() : "Open";
          const stats = info.window;
          const full = info.total >= info.capacity || info.pending.length >= info.pendingCapacity;
          pending.innerHTML = `<p><strong>${status}</strong> · ${info.total}/${info.capacity} clients · ${info.pending.length}/${info.pendingCapacity} pending</p>
            <p>Last 15 min · ${stats.accepted}/${stats.limit} registered · ${stats.perSource} attempts per IP</p>
            <p class="secret-meta">Rejected since startup · ${info.rejected.limited} rate limited · ${info.rejected.capacity} at capacity · ${info.rejected.paused} while paused</p>
            ${full ? "<p>Capacity reached. Review idle registrations below.</p>" : ""}
            ${stats.accepted >= stats.limit && stats.nextExpiry ? `<p>Global limit reached. Next slot at ${new Date(stats.nextExpiry).toLocaleTimeString()}. Removing a client does not reset this limit.</p>` : ""}
            ${info.configured ? `<button type="button" class="btn btn-sm" id="mcp-pause">${info.pausedUntil ? "Resume registrations" : "Pause registrations for 15 min"}</button>` : ""}` +
            info.pending.map(c => `<div class="secret-row">
              <div style="min-width:0;overflow-wrap:anywhere;">
                <strong>${escapeHtml(c.name)}</strong>
                <div class="secret-meta">${escapeHtml(c.id.slice(-8))} · ${c.busy ? "Authorization in progress" : "Expires " + new Date(c.expiresAt).toLocaleTimeString()}</div>
              </div>
              <button type="button" class="btn btn-danger btn-sm" data-registration="${escapeHtml(c.id)}" ${c.busy ? "disabled" : ""}>Remove</button>
            </div>`).join("");
          const pause = pending.querySelector<HTMLButtonElement>("#mcp-pause");
          if (pause) pause.onclick = async () => {
            const paused = !info.pausedUntil;
            if (!confirm(paused ? "Pause new MCP registrations for 15 minutes or until restart? Existing clients stay connected." : "Resume new MCP registrations now?")) return;
            pause.disabled = true;
            try {
              await api.pauseMcpRegistrations(paused);
            } catch (err) {
              toast(err instanceof Error ? err.message : String(err), "error");
            }
            await refresh();
          };
          pending.querySelectorAll<HTMLButtonElement>("[data-registration]").forEach(button => {
            button.onclick = async () => {
              const id = button.dataset.registration!;
              if (!confirm(`Remove pending MCP registration ending in ${id.slice(-8)}?`)) return;
              button.disabled = true;
              try {
                await api.removeMcpRegistration(id);
              } catch (err) {
                toast(err instanceof Error ? err.message : String(err), "error");
              }
              await refresh();
            };
          });
        } catch (err) {
          if (current === revision) pending.textContent = err instanceof Error ? err.message : String(err);
        }
      };
      adminPanel.ontoggle = () => { if (adminPanel.open) void refresh(); };
      layer.querySelector("#refresh-mcp")?.addEventListener("click", refresh);
    }
    layer.querySelector("#copy-new-token")?.addEventListener("click", async () => {
      if (!rawToken) return;
      try {
        await navigator.clipboard.writeText(rawToken);
        toast("API token copied", "success");
      } catch {
        (document.getElementById("new-token-plaintext") as HTMLInputElement)?.select();
      }
    });
    layer.querySelector("#copy-mcp-snippet")?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(mcpSnippet);
        toast("MCP config copied", "success");
      } catch {
        toast("Select and copy the snippet above", "info");
      }
    });
    layer.querySelector("#copy-curl-snippet")?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(curlSnippet);
        toast("curl command copied", "success");
      } catch {
        toast("Select and copy the snippet above", "info");
      }
    });
    layer.querySelector("#token-create-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = (document.getElementById("tok-name") as HTMLInputElement).value.trim();
      const scope = (document.getElementById("tok-scope") as HTMLSelectElement).value as TokenScope;
      const ttlVal = Number((document.getElementById("tok-ttl") as HTMLSelectElement).value);
      try {
        const res = await api.createToken({ name, scope, ttlDays: ttlVal > 0 ? ttlVal : null });
        state.newlyCreatedToken = res.token;
        state.apiTokens = (await api.listTokens()).tokens;
        renderModal();
        toast(`Created API token "${name}"`, "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
    layer.querySelectorAll<HTMLButtonElement>(".token-revoke-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.tokenId || "";
        try {
          await api.revokeToken(id);
          state.apiTokens = (await api.listTokens()).tokens;
          renderModal();
          toast("API token revoked", "success");
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
        }
      });
    });
  } else if (state.modal === "snippets") {
    const snippetsHtml = state.snippets
      .map(
        (sn) => `
        <div class="snippet-card">
          <button type="button" class="snippet-main" data-run-snippet="${escapeHtml(sn.id)}">
            <div class="snippet-title">${escapeHtml(sn.title)}</div>
            <div class="snippet-cmd">${escapeHtml(sn.command)}</div>
          </button>
          <button type="button" class="btn btn-sm" data-paste-snippet="${escapeHtml(sn.id)}" title="Paste without Enter">Paste</button>
          <button type="button" class="btn-ghost btn-sm" data-del-snippet="${escapeHtml(sn.id)}" title="Delete">✕</button>
        </div>`
      )
      .join("");

    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-wide">
          <h3>⚡ Quick Snippets</h3>
          <p style="color:var(--text-secondary);font-size:12.5px;margin:0 0 8px;">
            Tap a snippet to run it directly in the active shell, or tap <strong>Paste</strong> to edit before running.
          </p>
          <div class="snippet-list">${snippetsHtml}</div>
          <form id="snippet-add-form" style="border-top:1px solid var(--border);padding-top:12px;">
            <div style="display:grid;grid-template-columns:1fr 1.5fr;gap:8px;">
              <div class="field" style="margin-bottom:8px;">
                <label for="snip-title">Label</label>
                <input id="snip-title" class="input" type="text" required maxlength="32" placeholder="Git status" />
              </div>
              <div class="field" style="margin-bottom:8px;">
                <label for="snip-cmd">Command</label>
                <input id="snip-cmd" class="input" type="text" required maxlength="256" placeholder="git status -sb" style="font-family:var(--font-mono);" />
              </div>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <button type="button" class="btn btn-sm" id="modal-cancel">Close</button>
              <button type="submit" class="btn btn-primary btn-sm">+ Add Snippet</button>
            </div>
          </form>
        </div>
      </div>
    `;

    layer.querySelector("#modal-cancel")?.addEventListener("click", () => {
      state.modal = null;
      renderModal();
      term?.focus();
    });

    layer.querySelectorAll<HTMLButtonElement>("[data-run-snippet]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sn = state.snippets.find((s) => s.id === btn.dataset.runSnippet);
        if (!sn) return;
        state.modal = null;
        renderModal();
        sendTerminalBytes(`${sn.command}\n`);
        term?.focus();
      });
    });

    layer.querySelectorAll<HTMLButtonElement>("[data-paste-snippet]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sn = state.snippets.find((s) => s.id === btn.dataset.pasteSnippet);
        if (!sn) return;
        state.modal = null;
        renderModal();
        sendTerminalBytes(sn.command);
        term?.focus();
      });
    });

    layer.querySelectorAll<HTMLButtonElement>("[data-del-snippet]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.snippets = state.snippets.filter((s) => s.id !== btn.dataset.delSnippet);
        saveSnippets(state.snippets);
        renderModal();
      });
    });

    layer.querySelector("#snippet-add-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const title = (document.getElementById("snip-title") as HTMLInputElement).value.trim();
      const command = (document.getElementById("snip-cmd") as HTMLInputElement).value.trim();
      if (!title || !command) return;
      state.snippets.push({ id: `s-${Date.now()}`, title, command });
      saveSnippets(state.snippets);
      renderModal();
      toast(`Saved snippet "${title}"`, "success");
    });
  } else if (state.modal === "ssh" && inst) {
    const info = state.sshInfo;
    const sshdBadge = info
      ? info.sshdListening
        ? `<span class="badge badge-alpine">● sshd listening on :${info.port}</span>`
        : `<span class="badge badge-muted">○ sshd not running on :${info.port}</span>`
      : `<span class="badge badge-muted">Loading…</span>`;

    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-wide modal-flex">
          <div class="modal-head">
            <div class="modal-head-title">
              <h3>💻 SSH &amp; VS Code / Cursor Remote</h3>
              ${sshdBadge}
            </div>
            <button type="button" class="btn-icon" id="modal-close-x" aria-label="Close">✕</button>
          </div>
          <div class="modal-scroll">
            <p class="modal-subtitle">
              Connect natively with <strong>VS Code Remote-SSH</strong>, <strong>Cursor</strong>, or any terminal over Kernbox's authenticated WebSocket tunnel — no public SSH port exposed, 100% Cloudron-compatible, and auto-wakes hibernated VMs.
            </p>

            <form id="ssh-setup-form" style="padding:12px 14px;border-radius:10px;background:var(--bg-root);border:1px solid var(--border);margin-bottom:14px;">
              <div style="font-size:12.5px;font-weight:600;margin-bottom:8px;">1. One-Click OpenSSH Setup inside "${escapeHtml(inst.name)}"</div>
              <div class="field" style="margin-bottom:8px;">
                <label for="ssh-pubkeys">SSH Public Key(s) (paste <code>~/.ssh/id_ed25519.pub</code> — one per line)</label>
                <textarea id="ssh-pubkeys" class="input" rows="3" required placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA... you@laptop" autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false" style="font-family:var(--font-mono);font-size:12px;"></textarea>
              </div>
              <div class="form-grid-2" style="margin-bottom:6px;">
                <div class="field" style="margin-bottom:4px;">
                  <label for="ssh-username">Login User</label>
                  <select id="ssh-username" class="input">
                    <option value="user" selected>user (recommended)</option>
                    <option value="root">root</option>
                  </select>
                </div>
                <div class="field" style="margin-bottom:4px;">
                  <label for="ssh-port">Guest Loopback Port</label>
                  <input id="ssh-port" class="input" type="number" min="1" max="65535" value="${info?.port ?? 22}" />
                </div>
              </div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:6px;">
                <div style="display:flex;gap:12px;flex-wrap:wrap;">
                  <label class="checkbox-row" style="margin:0;">
                    <input type="checkbox" id="ssh-vscode-deps" checked />
                    <span>Install VS Code / Cursor server deps</span>
                  </label>
                  <label class="checkbox-row" style="margin:0;">
                    <input type="checkbox" id="ssh-persist" checked />
                    <span>Auto-start sshd on boot</span>
                  </label>
                </div>
                <button type="submit" class="btn btn-primary btn-sm" id="ssh-setup-submit">🔧 Install &amp; Start sshd</button>
              </div>
            </form>

            ${
              info
                ? `
              <details ${info.sshdListening ? "open" : ""}>
              <summary>Connection instructions · CLI, SSH config and editor</summary>
              <div style="display:flex;flex-direction:column;gap:12px;">
                <div>
                  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;">
                    <span style="font-size:12px;font-weight:600;">2. Install <code>kernbox-ssh</code> CLI on your laptop (Node.js ≥ 18, zero deps)</span>
                    <button type="button" class="btn btn-sm btn-ghost" data-copy-ssh="cli">📋 Copy</button>
                  </div>
                  <pre class="build-log" id="ssh-code-cli" style="max-height:90px;margin:0;">${escapeHtml(info.cliInstallCommand)}</pre>
                </div>

                <div>
                  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;">
                    <span style="font-size:12px;font-weight:600;">3. Add to <code>~/.ssh/config</code> (create an <code>exec</code>-scope API Token in 🔑 API Tokens)</span>
                    <button type="button" class="btn btn-sm btn-ghost" data-copy-ssh="config">📋 Copy</button>
                  </div>
                  <pre class="build-log" id="ssh-code-config" style="max-height:150px;margin:0;">${escapeHtml(info.sshConfig)}</pre>
                </div>

                <div>
                  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;">
                    <span style="font-size:12px;font-weight:600;">4. Connect with Terminal, VS Code, or Cursor</span>
                    <div style="display:flex;gap:6px;">
                      <button type="button" class="btn btn-sm btn-ghost" data-copy-ssh="ssh">📋 SSH</button>
                      <button type="button" class="btn btn-sm btn-ghost" data-copy-ssh="vscode">📋 VS Code</button>
                      <button type="button" class="btn btn-sm btn-ghost" data-copy-ssh="cursor">📋 Cursor</button>
                    </div>
                  </div>
                  <pre class="build-log" style="max-height:110px;margin:0;">${escapeHtml(`${info.sshCommand}\n${info.vscodeCommand}\n${info.cursorCommand}`)}</pre>
                </div>
              </div>
              </details>
            `
                : `<div class="template-empty">Loading SSH connection guide…</div>`
            }
          </div>
          <div class="modal-actions">
            <button type="button" class="btn btn-sm" id="ssh-open-tokens">🔑 Create API Token</button>
            <button type="button" class="btn" id="modal-cancel">Close</button>
          </div>
        </div>
      </div>
    `;

    layer.querySelector("#modal-close-x")?.addEventListener("click", () => {
      state.modal = null;
      renderModal();
    });
    layer.querySelector("#modal-cancel")?.addEventListener("click", () => {
      state.modal = null;
      renderModal();
    });
    layer.querySelector("#ssh-open-tokens")?.addEventListener("click", async () => {
      try {
        state.apiTokens = (await api.listTokens()).tokens;
      } catch {
        state.apiTokens = [];
      }
      state.newlyCreatedToken = null;
      state.modal = "api-tokens";
      renderModal();
    });

    layer.querySelectorAll<HTMLButtonElement>("[data-copy-ssh]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!state.sshInfo) return;
        const kind = btn.dataset.copySsh;
        const text =
          kind === "cli"
            ? state.sshInfo.cliInstallCommand
            : kind === "config"
              ? state.sshInfo.sshConfig
              : kind === "vscode"
                ? state.sshInfo.vscodeCommand
                : kind === "cursor"
                  ? state.sshInfo.cursorCommand
                  : state.sshInfo.sshCommand;
        try {
          await navigator.clipboard.writeText(text);
          toast("Copied to clipboard", "success");
        } catch {
          toast("Copy failed — select and copy manually", "error");
        }
      });
    });

    layer.querySelector("#ssh-setup-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const rawKeys = (document.getElementById("ssh-pubkeys") as HTMLTextAreaElement).value;
      const publicKeys = rawKeys
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith("#"));
      if (publicKeys.length === 0) {
        toast("Paste at least one OpenSSH public key (e.g. ssh-ed25519 ...)", "error");
        return;
      }
      const username = ((document.getElementById("ssh-username") as HTMLSelectElement).value === "root"
        ? "root"
        : "user") as "user" | "root";
      const port = Number.parseInt((document.getElementById("ssh-port") as HTMLInputElement).value, 10) || 22;
      const installVsCodeDeps = (document.getElementById("ssh-vscode-deps") as HTMLInputElement).checked;
      const persistOnBoot = (document.getElementById("ssh-persist") as HTMLInputElement).checked;
      const btn = document.getElementById("ssh-setup-submit") as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = "Installing & starting sshd…";
      try {
        const res = await api.setupInstanceSsh(inst.id, {
          publicKeys,
          port,
          username,
          allowRoot: username === "root",
          installVsCodeDeps,
          persistOnBoot,
          autoStart: true
        });
        state.sshInfo = {
          instanceId: res.instanceId,
          instanceName: res.instanceName,
          port: res.port,
          username: res.username,
          sshdListening: res.sshdRunning,
          hostAlias: state.sshInfo?.hostAlias || `kernbox-${inst.id}`,
          cliInstallCommand: res.cliInstallCommand,
          sshConfig: res.sshConfig,
          sshCommand: res.sshCommand,
          vscodeCommand: res.vscodeCommand,
          cursorCommand: res.cursorCommand
        };
        await refreshInstances(false);
        renderModal();
        toast(`OpenSSH ready on :${res.port} (${res.keysAdded} key${res.keysAdded === 1 ? "" : "s"} authorized)`, "success");
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
        btn.disabled = false;
        btn.textContent = "🔧 Install & Start sshd";
      }
    });
  } else if (state.modal === "git-import") {
    const job = state.activeWorkspaceImport;
    const isRunning = job?.status === "running";
    const showProgress = isRunning || Boolean(job?.instanceId);
    const statusBadge = job
      ? job.status === "succeeded"
        ? `<span class="badge badge-teal">Ready</span>`
        : job.status === "failed"
          ? `<span class="badge badge-amber">Failed</span>`
          : `<span class="badge badge-alpine">Importing…</span>`
      : "";
    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-wide modal-flex git-import">
          <div class="modal-head">
            <h3>Open Git repository</h3>
            ${statusBadge}
          </div>
          <form id="git-import-form">
            <div class="modal-scroll">
              ${showProgress && job ? `
                <p class="modal-subtitle">
                  <strong>${escapeHtml(job.name)}</strong> · ${escapeHtml(job.repoUrl)}
                  ${job.branch ? ` · ${escapeHtml(job.branch)}` : ""}
                  ${job.distro ? ` · ${escapeHtml(job.distro)}` : ""}
                </p>
              ` : `
                <div class="field">
                  <label for="gi-repo">Repository URL</label>
                  <input class="input" id="gi-repo" type="text" required spellcheck="false" autocapitalize="none"
                    aria-describedby="gi-repo-hint" placeholder="https://github.com/owner/repo" value="${escapeHtml(job?.repoUrl || "")}" />
                  <span id="gi-repo-hint">Use an HTTPS URL or <code>github:owner/repo</code> to clone into a new server VM.</span>
                </div>
                <div class="form-grid-2">
                  <div class="field">
                    <label for="gi-name">Workspace name (optional)</label>
                    <input class="input" id="gi-name" type="text" placeholder="Use repository name" value="${escapeHtml(job?.name || "")}" />
                  </div>
                  <div class="field">
                    <label for="gi-branch">Branch or tag (optional)</label>
                    <input class="input" id="gi-branch" type="text" spellcheck="false" autocapitalize="none" placeholder="Default branch" value="${escapeHtml(job?.branch || "")}" />
                  </div>
                  <div class="field">
                    <label for="gi-distro">Fallback distribution</label>
                    <select class="input" id="gi-distro">
                      <option value="debian" selected>Debian 13 (recommended)</option>
                      <option value="alpine">Alpine Linux (lightweight)</option>
                    </select>
                  </div>
                  <div class="field">
                    <label for="gi-token">Private repository token (optional)</label>
                    <input class="input" id="gi-token" type="password" autocomplete="off" placeholder="Used once, never saved" />
                  </div>
                </div>
                <label class="checkbox-row"><input type="checkbox" id="gi-hibernate" ${state.limits?.defaultAutoHibernate ? "checked" : ""} /> Hibernate this VM when idle</label>
                <fieldset class="git-devcontainer" aria-describedby="gi-trust">
                  <legend>Devcontainer</legend>
                  <p id="gi-trust">Only enable these options for trusted repositories. Code running in the VM can read its secrets.</p>
                  <label class="checkbox-row"><input type="checkbox" id="gi-use-oci" /><span>Import the <code>linux/arm64</code> image from <code>devcontainer.json</code></span></label>
                  <label class="checkbox-row"><input type="checkbox" id="gi-post-create" /><span>Apply the repository environment and run <code>postCreateCommand</code> and <code>postStartCommand</code></span></label>
                </fieldset>
              `}
              ${job ? `
                <div class="build-job-box">
                  <div class="build-job-head">
                    <span>${escapeHtml(job.devcontainerPath ? `Devcontainer: ${job.devcontainerPath}` : "Workspace import log")}${job.ociImage ? ` · ${escapeHtml(job.ociImage)}` : ""}${job.forwardPorts.length > 0 ? ` · Ports: ${job.forwardPorts.join(", ")}` : ""}</span>
                    ${job.status !== "running" ? `<button type="button" class="btn btn-sm" id="gi-clear-job">New import</button>` : ""}
                  </div>
                  <pre class="build-log" id="gi-log-pre">${escapeHtml(job.log)}</pre>
                </div>
              ` : ""}
              <div id="gi-error" role="alert"></div>
            </div>
            <div class="modal-actions">
              <button type="button" class="btn" id="modal-cancel">Close</button>
              ${
                job?.status !== "running" && job?.instanceId
                  ? `
                    <button type="button" class="btn" id="gi-open-ssh">Setup SSH / VS Code</button>
                    <button type="button" class="btn btn-primary" id="gi-open-workspace">Open workspace →</button>
                  `
                  : `<button type="submit" class="btn btn-primary" id="gi-submit" ${isRunning ? "disabled" : ""}>${isRunning ? "Provisioning…" : "Clone &amp; start VM"}</button>`
              }
            </div>
          </form>
        </div>
      </div>
    `;
    document.getElementById("modal-cancel")!.addEventListener("click", () => closeActiveModal());
    const logPre = document.getElementById("gi-log-pre");
    if (logPre) logPre.scrollTop = logPre.scrollHeight;

    document.getElementById("gi-clear-job")?.addEventListener("click", () => {
      state.activeWorkspaceImport = null;
      renderModal();
    });
    document.getElementById("gi-open-workspace")?.addEventListener("click", async () => {
      const targetId = state.activeWorkspaceImport?.instanceId;
      state.modal = null;
      renderModal();
      await refreshInstances(false);
      if (targetId) {
        await selectInstance(targetId);
      }
    });
    document.getElementById("gi-open-ssh")?.addEventListener("click", async () => {
      const targetId = state.activeWorkspaceImport?.instanceId;
      await refreshInstances(false);
      if (targetId) {
        await selectInstance(targetId);
        await openSshModal(targetId);
      }
    });

    if (job?.status === "running") {
      const pollId = job.id;
      const form = document.getElementById("git-import-form");
      const poll = async () => {
        if (!form?.isConnected || state.modal !== "git-import" || state.activeWorkspaceImport?.id !== pollId) return;
        try {
          const { job: latest } = await api.getWorkspaceImport(pollId);
          if (!form.isConnected || state.activeWorkspaceImport?.id !== pollId) return;
          state.activeWorkspaceImport = latest;
          if (latest.status !== "running") {
            await refreshInstances(false);
          }
          if (state.modal === "git-import") {
            renderModal();
          }
        } catch (err) {
          if (!form.isConnected) return;
          if (err instanceof Error && err.message === "Workspace import job not found") {
            state.activeWorkspaceImport = null;
            toast("Import status expired. Check your instances before retrying.", "error");
            renderModal();
            return;
          }
          window.setTimeout(poll, 2500);
        }
      };
      window.setTimeout(poll, 900);
    }

    const importForm = document.getElementById("git-import-form")!;
    const importError = document.getElementById("gi-error")!;
    importForm.addEventListener("input", () => { importError.textContent = ""; });
    const showImportError = (message: string) => {
      if (!importError.isConnected) return toast(message, "error");
      importError.textContent = message;
      importError.scrollIntoView({ block: "nearest" });
    };
    importForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (showProgress) return;
      importError.textContent = "";
      const repoUrl = (document.getElementById("gi-repo") as HTMLInputElement).value.trim();
      if (!repoUrl) {
        showImportError("Enter an HTTPS Git repository URL or github:owner/repo");
        return;
      }
      const name = (document.getElementById("gi-name") as HTMLInputElement).value.trim() || undefined;
      const branch = (document.getElementById("gi-branch") as HTMLInputElement).value.trim() || undefined;
      const distro = (document.getElementById("gi-distro") as HTMLSelectElement).value as DistroId;
      const token = (document.getElementById("gi-token") as HTMLInputElement).value.trim() || undefined;
      const useDevcontainerImage = (document.getElementById("gi-use-oci") as HTMLInputElement).checked;
      const runPostCreate = (document.getElementById("gi-post-create") as HTMLInputElement).checked;
      const autoHibernate = (document.getElementById("gi-hibernate") as HTMLInputElement).checked;
      const submitBtn = document.getElementById("gi-submit") as HTMLButtonElement | null;
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Starting…";
      }
      try {
        const { job: started } = await api.importGitWorkspace({
          repoUrl,
          name,
          branch,
          distro,
          token,
          useDevcontainerImage,
          runPostCreate,
          autoHibernate,
          autoStart: true
        });
        state.activeWorkspaceImport = started;
        if (state.modal === "git-import") renderModal();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        showImportError(message.startsWith("Running instance limit reached")
          ? "All server slots are in use. Stop or hibernate an instance, then try the import again."
          : message);
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Clone & start VM";
        }
      }
    });
  } else if (state.modal === "mobile-actions" && inst) {
    const isRunning = inst.status === "running";
    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal">
          <h3 style="margin-bottom:4px;">${escapeHtml(inst.name)}</h3>
          <div style="font-size:12px;color:var(--text-secondary);font-family:var(--font-mono);margin-bottom:10px;">
            ${inst.distro} · ${inst.cpus} vCPU · ${inst.memoryMiB} MiB · OS ${formatBytes(inst.diskUsageBytes)} · /work <span style="white-space:nowrap">${formatBytes(inst.workUsageBytes)}</span>
          </div>
          <div class="action-sheet-list">
            ${inst.computeMode === "server" && isRunning ? `<button class="action-sheet-btn" id="ma-hibernate"><span>Hibernate · save RAM</span><span>💤</span></button>` : ""}
            ${inst.computeMode === "server" ? `<button class="action-sheet-btn" id="ma-ssh"><span>Connect via SSH</span><span>💻</span></button>` : ""}
            ${isRunning ? `<button class="action-sheet-btn" id="ma-restart"><span>Restart Instance</span><span>↻</span></button>` : ""}
            <button class="action-sheet-btn" id="ma-snapshots"><span>${inst.computeMode === "browser" ? "Local Browser Checkpoint" : `VM Snapshots${inst.snapshotCount > 0 ? ` (${inst.snapshotCount})` : ""}`}</span><span>📸</span></button>
            ${inst.computeMode === "browser" ? `<button class="action-sheet-btn" id="ma-hardware"><span>Hardware (Serial / USB / BLE)</span><span>🔌</span></button>` : ""}
            ${inst.computeMode !== "browser" ? `<button class="action-sheet-btn" id="ma-preview"><span>Preview, Domains &amp; Share${inst.publicShareCount + (inst.domainRouteCount ?? 0) > 0 ? ` (${inst.publicShareCount + (inst.domainRouteCount ?? 0)})` : ""}</span><span>🌐</span></button>` : ""}
            <button class="action-sheet-btn" id="ma-secrets"><span>Secrets Vault${inst.secretCount > 0 ? ` (${inst.secretCount})` : ""}</span><span>🔑</span></button>
            <button class="action-sheet-btn" id="ma-snippets"><span>Quick Snippets</span><span>⚡</span></button>
            <button class="action-sheet-btn" id="ma-save-template"><span>Save as Custom Template</span><span>📦</span></button>
            <button class="action-sheet-btn" id="ma-templates"><span>Custom Templates &amp; Blueprints</span><span>🔨</span></button>
            <button class="action-sheet-btn" id="ma-clone"><span>Clone Instance</span><span>⧉</span></button>
            <button class="action-sheet-btn" id="ma-export"><span>Export Archive (.tar.gz)</span><span>⬇</span></button>
            <button class="action-sheet-btn" id="ma-api-tokens"><span>API Tokens &amp; MCP</span><span>🔌</span></button>
            <button class="action-sheet-btn" id="ma-settings"><span>Settings (RAM / Boot / Startup)</span><span>⚙</span></button>
            <button class="action-sheet-btn" id="ma-reset"><span>Reset OS Overlay</span><span>⟲</span></button>
            ${state.installPrompt ? `<button class="action-sheet-btn" id="ma-install"><span>Install Kernbox App (PWA)</span><span>＋</span></button>` : ""}
            <button class="action-sheet-btn danger" id="ma-delete"><span>Delete Instance</span><span>✕</span></button>
          </div>
          <div class="modal-actions">
            <button type="button" class="btn" id="modal-cancel" style="width:100%;">Close</button>
          </div>
        </div>
      </div>
    `;
    const closeSheet = () => {
      state.modal = null;
      renderModal();
    };
    layer.querySelector("#modal-cancel")?.addEventListener("click", closeSheet);
    layer.querySelector("#ma-hibernate")?.addEventListener("click", () => {
      closeSheet();
      void handleHibernate(inst.id);
    });
    layer.querySelector("#ma-ssh")?.addEventListener("click", () => void openSshModal(inst.id));
    layer.querySelector("#ma-restart")?.addEventListener("click", () => {
      closeSheet();
      void handleRestart(inst.id);
    });
    layer.querySelector("#ma-snapshots")?.addEventListener("click", async () => {
      if (inst.computeMode !== "browser") {
        try {
          state.instanceSnapshots = (await api.listSnapshots(inst.id)).snapshots;
        } catch {
          state.instanceSnapshots = [];
        }
      }
      state.modal = "snapshots";
      renderModal();
    });
    layer.querySelector("#ma-hardware")?.addEventListener("click", () => {
      state.modal = "hardware";
      renderModal();
    });
    layer.querySelector("#ma-preview")?.addEventListener("click", async () => {
      state.portsLoading = inst.status === "running";
      state.instancePorts = inst.listeningPorts ?? [];
      try {
        const [sharesRes, domainsRes] = await Promise.all([
          api.listShares(inst.id),
          api.listInstanceDomains(inst.id)
        ]);
        state.instanceShares = sharesRes.shares;
        state.instanceDomains = domainsRes.domains;
      } catch {
        state.instanceShares = [];
        state.instanceDomains = [];
      }
      state.modal = "preview";
      renderModal();
    });
    layer.querySelector("#ma-export")?.addEventListener("click", () => {
      closeSheet();
      window.location.href = api.exportInstanceUrl(inst.id);
      toast("Exporting .kernbox.tar.gz...", "info");
    });
    layer.querySelector("#ma-api-tokens")?.addEventListener("click", async () => {
      try {
        state.newlyCreatedToken = null;
        state.apiTokens = (await api.listTokens()).tokens;
        state.modal = "api-tokens";
        renderModal();
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
    layer.querySelector("#ma-secrets")?.addEventListener("click", async () => {
      state.instanceSecrets = (await api.listInstanceSecrets(inst.id)).secrets;
      state.modal = "instance-secrets";
      renderModal();
    });
    layer.querySelector("#ma-snippets")?.addEventListener("click", () => {
      state.modal = "snippets";
      renderModal();
    });
    layer.querySelector("#ma-save-template")?.addEventListener("click", () => {
      state.modal = "save-template";
      renderModal();
    });
    layer.querySelector("#ma-templates")?.addEventListener("click", async () => {
      await refreshTemplates();
      state.modal = "templates";
      renderModal();
    });
    layer.querySelector("#ma-clone")?.addEventListener("click", () => {
      closeSheet();
      void handleClone(inst.id);
    });
    layer.querySelector("#ma-settings")?.addEventListener("click", () => {
      state.modal = "rename";
      renderModal();
    });
    layer.querySelector("#ma-reset")?.addEventListener("click", () => {
      state.modal = "reset";
      renderModal();
    });
    layer.querySelector("#ma-install")?.addEventListener("click", async () => {
      closeSheet();
      if (state.installPrompt) {
        await state.installPrompt.prompt();
        state.installPrompt = null;
      }
    });
    layer.querySelector("#ma-delete")?.addEventListener("click", () => {
      closeSheet();
      void handleDelete(inst);
    });
  } else if (state.modal === "paste") {
    layer.innerHTML = `
      <div class="modal-backdrop modal-top" id="modal-backdrop">
        <div class="modal">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;">
            <h3 style="margin:0;">Paste into Terminal</h3>
            <div style="display:flex;gap:6px;">
              <button type="button" class="btn btn-sm" id="modal-cancel">Cancel</button>
              <button type="button" class="btn btn-primary btn-sm" id="paste-send">Send</button>
            </div>
          </div>
          <div class="field" style="margin-bottom:8px;">
            <textarea id="paste-box" class="input" rows="3" placeholder="Tap here → iOS Paste..." autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false"></textarea>
          </div>
          <label class="checkbox-row" style="margin:4px 0 0;">
            <input type="checkbox" id="paste-enter" />
            <span>Press Enter after sending</span>
          </label>
        </div>
      </div>
    `;
    const box = document.getElementById("paste-box") as HTMLTextAreaElement;
    const enterCb = document.getElementById("paste-enter") as HTMLInputElement;
    const sendAndClose = (text: string) => {
      if (!text) return;
      const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      sendTerminalBytes(enterCb.checked ? `${normalized}\n` : normalized);
      state.modal = null;
      renderModal();
      term?.focus();
    };
    window.setTimeout(() => box.focus(), 40);
    layer.querySelector("#modal-cancel")?.addEventListener("click", () => {
      state.modal = null;
      renderModal();
      term?.focus();
    });
    layer.querySelector("#paste-send")?.addEventListener("click", () => sendAndClose(box.value));
    box.addEventListener("paste", () => {
      window.setTimeout(() => {
        if (box.value) sendAndClose(box.value);
      }, 30);
    });
  } else if (state.modal === "copy") {
    const lines: string[] = [];
    if (term) {
      const buf = term.buffer.active;
      const start = Math.max(0, buf.length - 120);
      for (let i = start; i < buf.length; i++) {
        const line = buf.getLine(i)?.translateToString(true) ?? "";
        lines.push(line);
      }
      while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    }
    const text = lines.join("\n");
    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-wide">
          <h3>Copy Terminal Output</h3>
          <p style="color:var(--text-secondary);font-size:12.5px;margin:0 0 10px;">
            Select any lines below or tap <strong>Copy All</strong>.
          </p>
          <div class="field">
            <textarea id="copy-box" class="input" rows="10" readonly style="font-size:11.5px;line-height:1.35;">${escapeHtml(text)}</textarea>
          </div>
          <div class="modal-actions">
            <button type="button" class="btn" id="modal-cancel">Close</button>
            <button type="button" class="btn btn-primary" id="copy-all-btn">Copy All</button>
          </div>
        </div>
      </div>
    `;
    const copyBox = document.getElementById("copy-box") as HTMLTextAreaElement;
    copyBox.scrollTop = copyBox.scrollHeight;
    layer.querySelector("#modal-cancel")?.addEventListener("click", () => {
      state.modal = null;
      renderModal();
      term?.focus();
    });
    layer.querySelector("#copy-all-btn")?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(copyBox.value);
        toast("Copied terminal output", "success");
      } catch {
        copyBox.focus();
        copyBox.select();
        document.execCommand("copy");
        toast("Copied selection", "success");
      }
      state.modal = null;
      renderModal();
      term?.focus();
    });
  } else if (state.modal === "migrate") {
    const legacy = state.instances.filter((i) => i.needsMigration);
    const totalIncompatSnaps = legacy.reduce((acc, i) => acc + (i.incompatibleSnapshotCount || 0), 0);
    const runningLegacy = legacy.filter((i) => i.computeMode !== "browser" && i.status === "running").length;
    layer.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-flex">
          <div class="modal-head">
            <div class="modal-head-title">
              <h3>⚡ Migrate Legacy Instances</h3>
              <span class="badge badge-alpine">${legacy.length} ${legacy.length === 1 ? "box" : "boxes"}</span>
            </div>
            <button type="button" class="btn-icon" id="modal-close-x" aria-label="Close">✕</button>
          </div>
          <form id="migrate-form">
            <div class="modal-scroll">
              <p style="margin:0 0 12px;font-size:12.5px;color:var(--text-secondary);line-height:1.45;">
                Your existing files in <code>/work</code> and OS overlay (<code>kwdata.img</code>) are 100% preserved.
                This updates legacy instance metadata for <strong>unkernel ${escapeHtml(state.unkernelVersion || "latest")}</strong>.
              </p>
              <div style="margin-bottom:14px;display:flex;flex-direction:column;gap:6px;max-height:160px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:8px 10px;background:var(--bg-root);">
                ${
                  legacy.length === 0
                    ? `<div style="font-size:12px;color:var(--text-muted);">All instances are already up to date.</div>`
                    : legacy
                        .map(
                          (item) => `
                          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;">
                            <div style="display:flex;align-items:center;gap:6px;min-width:0;">
                              <span class="status-dot ${item.status}"></span>
                              <strong style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(item.name)}</strong>
                              <span class="badge badge-${item.distro}">${escapeHtml(item.distro)}</span>
                            </div>
                            <span style="color:var(--text-muted);font-size:11px;white-space:nowrap;">
                              ${
                                item.incompatibleSnapshotCount
                                  ? `${item.incompatibleSnapshotCount} old snap${item.incompatibleSnapshotCount === 1 ? "" : "s"}`
                                  : "pre-zram"
                              }
                            </span>
                          </div>`
                        )
                        .join("")
                }
              </div>
              <label class="checkbox-row" style="margin-bottom:8px;">
                <input type="checkbox" id="mig-zram" checked />
                <span>Enable <strong>zram</strong> compressed swap (2× RAM) on legacy instances</span>
              </label>
              <label class="checkbox-row" style="margin-bottom:8px;">
                <input type="checkbox" id="mig-snaps" checked />
                <span>Remove incompatible snapshots from older kernel versions (${totalIncompatSnaps} found)</span>
              </label>
              <label class="checkbox-row" style="margin-bottom:4px;">
                <input type="checkbox" id="mig-restart" checked />
                <span>Restart currently running Server instances so zram activates now (${runningLegacy} running)</span>
              </label>
            </div>
            <div class="modal-actions modal-actions-sticky">
              <button type="button" class="btn" id="modal-cancel">Cancel</button>
              <button type="submit" class="btn btn-primary" id="mig-submit" ${legacy.length === 0 ? "disabled" : ""}>⚡ Migrate ${legacy.length} ${legacy.length === 1 ? "Instance" : "Instances"}</button>
            </div>
          </form>
        </div>
      </div>
    `;
    layer.querySelector("#modal-close-x")?.addEventListener("click", () => closeActiveModal());
    layer.querySelector("#modal-cancel")?.addEventListener("click", () => closeActiveModal());
    layer.querySelector("#migrate-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("mig-submit") as HTMLButtonElement | null;
      const enableZram = (document.getElementById("mig-zram") as HTMLInputElement).checked;
      const cleanIncompatibleSnapshots = (document.getElementById("mig-snaps") as HTMLInputElement).checked;
      const restartRunning = (document.getElementById("mig-restart") as HTMLInputElement).checked;
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Migrating…";
      }
      try {
        const res = await api.migrateInstances({
          enableZram,
          cleanIncompatibleSnapshots,
          restartRunning
        });
        state.instances = res.instances;
        state.modal = null;
        renderModal();
        renderApp(true);
        const parts: string[] = [];
        if (res.swapEnabledCount > 0) parts.push(`${res.swapEnabledCount} zram enabled`);
        if (res.snapshotsRemoved > 0) parts.push(`${res.snapshotsRemoved} old snapshot(s) removed`);
        if (res.restartedCount > 0) parts.push(`${res.restartedCount} restarted`);
        toast(
          `Migrated ${res.migratedCount} instance${res.migratedCount === 1 ? "" : "s"}${parts.length ? ` (${parts.join(", ")})` : ""}`,
          "success"
        );
      } catch (err) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = `⚡ Migrate ${legacy.length} ${legacy.length === 1 ? "Instance" : "Instances"}`;
        }
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
  }

  const heading = layer.querySelector("h2, h3");
  if (heading) {
    heading.id ||= "modal-title";
    layer.setAttribute("aria-labelledby", heading.id);
    layer.removeAttribute("aria-label");
  } else {
    layer.removeAttribute("aria-labelledby");
    layer.setAttribute("aria-label", state.modal.replaceAll("-", " "));
  }
  if (!layer.open) layer.showModal();
  if (!layer.contains(document.activeElement) || document.activeElement === layer) {
    layer.querySelector<HTMLElement>("#new-name, button:enabled, input:enabled, textarea:enabled")?.focus({ preventScroll: true });
  }
  layer.querySelector("#modal-backdrop")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) {
      closeActiveModal();
    }
  });
}

function ensureWorkspaceShell(): void {
  if (document.getElementById("workspace-root")) return;
  rootEl.innerHTML = `
    <div class="workspace ${state.sidebarCollapsed ? "sidebar-collapsed" : ""}" id="workspace-root">
      <div class="mobile-drawer-backdrop" id="mobile-drawer-backdrop"></div>
      <aside class="sidebar" id="sidebar">
        <div class="sidebar-header">
          <div class="brand-lockup" style="gap:9px;">
            ${BRAND_SVG}
            <div class="brand-title" style="font-size:16px;">Kernbox</div>
          </div>
          <div style="display:flex;gap:5px;align-items:center;">
            <button class="btn btn-primary btn-sm" id="btn-new-instance" title="Create instance" aria-label="New instance">+ New</button>
            <button class="btn-ghost btn-sm desktop-only" id="btn-collapse-sidebar" title="Collapse sidebar (Ctrl+Shift+B)" aria-label="Collapse sidebar">◧</button>
            <button class="btn-ghost btn-sm mobile-only" id="btn-close-sidebar" title="Close menu" aria-label="Close menu">✕</button>
          </div>
        </div>
        <div class="sidebar-section-title">
          <span>Instances</span>
          <div class="sidebar-section-actions">
            <span id="instance-quota"></span>
            <button class="sidebar-mini-btn" id="btn-import-instance" title="Import .kernbox.tar.gz">⬆ Import archive</button>
          </div>
        </div>
        <div class="sidebar-controls-wrap" id="sidebar-controls-wrap" style="display:none;">
          <input id="sidebar-filter-input" class="sidebar-filter-input" type="search" placeholder="Filter instances..." autocomplete="off" style="display:none;" />
          <select id="sidebar-sort-select" class="sidebar-sort-select" title="Sort or reorder instances" aria-label="Sort instances">
            <option value="custom" ${state.sidebarSort === "custom" ? "selected" : ""}>↕ Custom</option>
            <option value="name" ${state.sidebarSort === "name" ? "selected" : ""}>A–Z Name</option>
            <option value="uptime" ${state.sidebarSort === "uptime" ? "selected" : ""}>⏱ Uptime</option>
            <option value="status" ${state.sidebarSort === "status" ? "selected" : ""}>● Running</option>
            <option value="created" ${state.sidebarSort === "created" ? "selected" : ""}>✦ Newest</option>
          </select>
        </div>
        <div class="sidebar-migrate-wrap" id="sidebar-migrate-wrap" style="display:none;"></div>
        <div class="instance-list" id="instance-list"></div>
        <div class="sidebar-footer" id="sidebar-footer"></div>
      </aside>
      <main class="main-area">
        <div class="topbar" id="topbar"></div>
        <div class="tabbar" id="tabbar" style="display:none;"></div>
        <div class="main-body">
          <div class="terminal-stage" id="terminal-stage">
            <div id="search-bar" class="search-bar" style="display:none;">
              <input id="search-input" aria-label="Search terminal" class="input" type="text" placeholder="Search terminal..." />
              <button class="btn btn-sm" id="search-prev" title="Previous match (Shift+Enter)" aria-label="Previous match">↑</button>
              <button class="btn btn-sm" id="search-next" title="Next match (Enter)" aria-label="Next match">↓</button>
              <button class="btn-ghost btn-sm" id="search-close" title="Close search (Esc)" aria-label="Close search">✕</button>
            </div>
            <div class="xterm-host" id="xterm-host"></div>
            <div class="desktop-host" id="desktop-host"></div>
            <div class="term-keybar" id="term-keybar" aria-label="Terminal extra keys">
              <button type="button" class="key-pill key-accent" id="key-snippets" title="Quick Snippets">⚡</button>
              <button type="button" class="key-pill" id="key-paste" title="Paste into terminal">Paste</button>
              <button type="button" class="key-pill" id="key-copy" title="Copy from terminal">Copy</button>
              <span class="key-sep"></span>
              <button type="button" class="key-pill" data-key="esc">ESC</button>
              <button type="button" class="key-pill" data-key="tab">TAB</button>
              <button type="button" class="key-pill" id="key-ctrl">CTRL</button>
              <button type="button" class="key-pill" id="key-alt">ALT</button>
              <button type="button" class="key-pill key-danger" data-key="ctrl-c">^C</button>
              <span class="key-sep"></span>
              <button type="button" class="key-pill" data-key="up">↑</button>
              <button type="button" class="key-pill" data-key="down">↓</button>
              <button type="button" class="key-pill" data-key="left">←</button>
              <button type="button" class="key-pill" data-key="right">→</button>
              <span class="key-sep"></span>
              <button type="button" class="key-pill" data-key="|">|</button>
              <button type="button" class="key-pill" data-key="/">/</button>
              <button type="button" class="key-pill" data-key="~">~</button>
              <button type="button" class="key-pill" data-key="-">-</button>
              <button type="button" class="key-pill" data-key="_">_</button>
              <button type="button" class="key-pill" data-key="$">$</button>
              <button type="button" class="key-pill" data-key=">">&gt;</button>
            </div>
            <div id="stage-overlay"></div>
          </div>
          <aside class="files-drawer" id="files-drawer" style="display:none;"></aside>
        </div>
      </main>
    </div>
  `;

  document.getElementById("btn-new-instance")!.addEventListener("click", () => {
    setSidebarOpen(false);
    state.modal = "create";
    renderModal();
  });
  document.getElementById("btn-collapse-sidebar")!.addEventListener("click", () => {
    setSidebarCollapsed(true);
  });
  document.getElementById("btn-import-instance")!.addEventListener("click", () => {
    setSidebarOpen(false);
    state.modal = "import";
    renderModal();
  });

  const filterInput = document.getElementById("sidebar-filter-input") as HTMLInputElement;
  filterInput.addEventListener("input", () => {
    state.sidebarFilter = filterInput.value;
    renderApp(false);
  });

  const sortSelect = document.getElementById("sidebar-sort-select") as HTMLSelectElement;
  sortSelect.addEventListener("change", () => {
    state.sidebarSort = sortSelect.value as SidebarSortMode;
    localStorage.setItem("kernbox:sidebarSort", state.sidebarSort);
    renderApp(false);
  });

  const desktopHostEl = document.getElementById("desktop-host")!;
  const switchToShell = () => {
    const cur = selectedInstance();
    if (!cur) return;
    state.activeTabId = cur.terminals[0]?.id ?? (cur.computeMode === "browser" ? null : "default");
    renderApp(true);
  };
  desktopCtrl = new DesktopViewController(desktopHostEl, browserVms, {
    onInstallDesktop: (target, layout) => void launchDesktopSession(target, true, layout),
    onStartDesktop: (target) => void launchDesktopSession(target, false),
    onSwitchToShell: switchToShell,
    onNotify: (msg, kind) => toast(msg, kind ?? "info")
  });
  waylandCtrl = new WaylandViewController(desktopHostEl, browserVms, {
    onInstallWaylandApps: (target) => void launchWaylandSession(target, true, "foot"),
    onLaunchWaylandApp: (target, cmd) => void launchWaylandSession(target, false, cmd),
    onSwitchToShell: switchToShell,
    onNotify: (msg, kind) => toast(msg, kind ?? "info")
  });

  document.getElementById("btn-close-sidebar")!.addEventListener("click", () => setSidebarOpen(false));
  document.getElementById("mobile-drawer-backdrop")!.addEventListener("click", () => setSidebarOpen(false));

  // Termius-style extra-keys bar: preventDefault on pointerdown keeps the mobile keyboard open!
  const KEY_SEQUENCES: Record<string, string> = {
    esc: "\x1b",
    tab: "\t",
    "ctrl-c": "\x03",
    up: "\x1b[A",
    down: "\x1b[B",
    left: "\x1b[D",
    right: "\x1b[C"
  };
  const keybar = document.getElementById("term-keybar")!;
  keybar.querySelectorAll<HTMLButtonElement>("[data-key]").forEach((btn) => {
    btn.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      const k = btn.dataset.key || "";
      const seq = KEY_SEQUENCES[k] ?? k;
      sendTerminalBytes(applyStickyModifiers(seq));
      term?.focus();
    });
  });

  document.getElementById("key-ctrl")!.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    state.ctrlArmed = !state.ctrlArmed;
    updateKeybarModifiers();
    term?.focus();
  });

  document.getElementById("key-alt")!.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    state.altArmed = !state.altArmed;
    updateKeybarModifiers();
    term?.focus();
  });

  // Use a real click event (required by iOS Safari for navigator.clipboard.readText);
  // if iOS denies/blocks Clipboard API, open the native-textarea Paste sheet automatically.
  document.getElementById("key-paste")!.addEventListener("click", async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
        const text = await navigator.clipboard.readText();
        if (text) {
          sendTerminalBytes(text.replace(/\r\n/g, "\n").replace(/\r/g, "\n"));
          term?.focus();
          return;
        }
      }
    } catch {
      // Fall through to native Paste sheet below
    }
    state.modal = "paste";
    renderModal();
  });

  document.getElementById("key-copy")!.addEventListener("click", async () => {
    const sel = term?.getSelection();
    if (sel) {
      try {
        await navigator.clipboard.writeText(sel);
        toast("Copied selection", "success");
        term?.focus();
        return;
      } catch {
        // Fall through to Copy sheet
      }
    }
    state.modal = "copy";
    renderModal();
  });

  document.getElementById("key-snippets")!.addEventListener("click", () => {
    state.modal = "snippets";
    renderModal();
  });

  // Left-edge swipe to open / swipe left to close mobile sidebar
  let touchStartX = 0;
  let touchStartY = 0;
  const workspaceEl = document.getElementById("workspace-root")!;
  workspaceEl.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length !== 1) return;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    },
    { passive: true }
  );
  workspaceEl.addEventListener(
    "touchend",
    (e) => {
      if (!isMobileViewport() || e.changedTouches.length !== 1) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      const dy = Math.abs(e.changedTouches[0].clientY - touchStartY);
      if (dy > 60) return;
      if (!state.sidebarOpen && touchStartX < 32 && dx > 55) {
        setSidebarOpen(true);
      } else if (state.sidebarOpen && dx < -55) {
        setSidebarOpen(false);
      }
    },
    { passive: true }
  );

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
  const effectiveInstances = state.instances.map(effectiveInstance);
  const runningCount = serverRunning();
  const localCount = effectiveInstances.filter(i => i.computeMode === "browser" && ["running","starting"].includes(i.status)).length;
  quotaEl.title = "Stored instances · Active server VMs (∞ means unlimited)";
  quotaEl.textContent = state.limits
    ? `${state.instances.length}/${formatQuota(state.limits.maxInstancesPerUser)} · ${runningCount}/${formatQuota(state.limits.maxRunningPerUser)} server${localCount ? " · " + localCount + " local" : ""}`
    : `${state.instances.length}`;

  // Show sort selector at 2+ instances and quick search filter at 3+ instances
  const controlsWrap = document.getElementById("sidebar-controls-wrap");
  const filterInputEl = document.getElementById("sidebar-filter-input") as HTMLInputElement | null;
  const sortSelectEl = document.getElementById("sidebar-sort-select") as HTMLSelectElement | null;
  if (controlsWrap) {
    controlsWrap.style.display = state.instances.length >= 2 ? "flex" : "none";
  }

  // Show 1-click migration banner when legacy instances need metadata/snapshot migration
  const migrateWrap = document.getElementById("sidebar-migrate-wrap");
  if (migrateWrap) {
    const legacyInstances = state.instances.filter((i) => i.needsMigration);
    if (legacyInstances.length > 0) {
      migrateWrap.style.display = "block";
      migrateWrap.innerHTML = `<button type="button" class="sidebar-migrate-btn" id="btn-open-migrate" title="Update legacy instances for unkernel ${escapeHtml(state.unkernelVersion || "latest")} (zram swap &amp; snapshot cleanup)"><span>⚡ Migrate ${legacyInstances.length} legacy ${legacyInstances.length === 1 ? "box" : "boxes"}</span><span>→</span></button>`;
      migrateWrap.querySelector("#btn-open-migrate")?.addEventListener("click", () => {
        state.modal = "migrate";
        renderModal();
      });
    } else {
      migrateWrap.style.display = "none";
      migrateWrap.innerHTML = "";
    }
  }
  if (filterInputEl) {
    filterInputEl.style.display = state.instances.length >= 3 ? "block" : "none";
  }
  if (sortSelectEl && sortSelectEl.value !== state.sidebarSort) {
    sortSelectEl.value = state.sidebarSort;
  }

  const sortedInstances = sortInstancesForSidebar(effectiveInstances);
  const needle = state.sidebarFilter.trim().toLowerCase();
  const visibleInstances = needle
    ? sortedInstances.filter(
        (i) => i.name.toLowerCase().includes(needle) || i.id.toLowerCase().includes(needle) || i.distro.includes(needle)
      )
    : sortedInstances;
  const canDragReorder = state.sidebarSort === "custom" && !needle && visibleInstances.length >= 2;

  // Sidebar instance list
  const listEl = document.getElementById("instance-list")!;
  if (state.instances.length === 0) {
    listEl.innerHTML = `<div style="padding:18px 10px;color:var(--text-muted);font-size:12.5px;text-align:center;">
      No instances yet. Click <strong>+ New</strong> to spin up your first Linux sandbox.
    </div>`;
  } else if (visibleInstances.length === 0) {
    listEl.innerHTML = `<div style="padding:18px 10px;color:var(--text-muted);font-size:12.5px;text-align:center;">
      No instances match "${escapeHtml(state.sidebarFilter)}".
    </div>`;
  } else {
    listEl.innerHTML = visibleInstances
      .map((inst) => {
        const active = inst.id === state.selectedId;
        const totalDisk = formatBytes(inst.diskUsageBytes + inst.workUsageBytes);
        const computeBadge =
          inst.computeMode === "browser"
            ? `<span class="compute-pill browser" title="Runs locally in your browser (0% server load)">💻 Local</span>`
            : "";
        return `
          <div class="instance-item ${active ? "active" : ""}" role="button" tabindex="0" data-select-id="${escapeHtml(inst.id)}" ${canDragReorder ? 'draggable="true"' : ""}>
            <div class="instance-item-top">
              ${canDragReorder ? `<span class="instance-drag-handle" title="Drag to reorder" aria-hidden="true">⋮⋮</span>` : ""}
              <span class="status-dot ${inst.status}" title="Status: ${statusLabel(inst.status)}"></span>
              <span class="instance-name">${escapeHtml(inst.name)}</span>
              <span class="badge badge-${inst.distro}" title="Base distro: ${escapeHtml(inst.distro)}">${inst.distro}</span>
            </div>
            <div class="instance-id-row">
              <code class="instance-id-text" title="Instance ID: ${escapeHtml(inst.id)}">${escapeHtml(inst.id)}</code>
              <button type="button" class="instance-id-copy" data-copy-id="${escapeHtml(inst.id)}" title="Copy instance ID">Copy</button>
            </div>
            <div class="instance-meta-row">
              ${computeBadge}
              <span title="Allocated RAM">${inst.memoryMiB} MiB</span>
              <span>·</span>
              <span title="${inst.computeMode === "browser" ? "Stored locally in browser OPFS/IndexedDB" : `OS ${formatBytes(inst.diskUsageBytes)} / ${inst.diskSizeGiB ?? 4} GiB · /work ${formatBytes(inst.workUsageBytes)}`}">${inst.computeMode === "browser" ? "OPFS/IDB" : totalDisk}</span>
              ${inst.stats ? `<span>·</span><span title="Current VM uptime">${formatUptime(inst.stats.uptimeMs)}</span>` : ""}
              ${inst.desktop ? `<span title="Graphical Desktop enabled (/dev/fb0)">🖥️</span>` : ""}
              ${inst.keepAlive ? `<span title="Keep running (idle auto-stop disabled)" style="color:var(--accent);">∞</span>` : ""}
              ${inst.autoStartOnBoot ? `<span title="Auto-starts on app restart" style="color:var(--green);">↻</span>` : ""}
              ${(inst.domainRouteCount ?? 0) > 0 ? `<span title="${inst.domainRouteCount} custom domain route(s)">🌍</span>` : ""}
              ${inst.publicShareCount > 0 ? `<span title="${inst.publicShareCount} public share link(s)">🔗</span>` : ""}
            </div>
          </div>
        `;
      })
      .join("");

    let draggedInstanceId: string | null = null;
    const clearDragMarkers = () => {
      listEl.querySelectorAll(".drag-over-before, .drag-over-after, .dragging").forEach((n) => {
        n.classList.remove("drag-over-before", "drag-over-after", "dragging");
      });
    };

    listEl.querySelectorAll<HTMLElement>("[data-select-id]").forEach((el) => {
      el.addEventListener("click", (e) => {
        if ((e.target as HTMLElement).closest("[data-copy-id]")) return;
        setSidebarOpen(false);
        void selectInstance(el.dataset.selectId!);
      });
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          setSidebarOpen(false);
          void selectInstance(el.dataset.selectId!);
        }
      });

      if (canDragReorder) {
        el.addEventListener("dragstart", (e) => {
          draggedInstanceId = el.dataset.selectId || null;
          el.classList.add("dragging");
          if (e.dataTransfer && draggedInstanceId) {
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", draggedInstanceId);
          }
          hideHoverTooltip();
        });
        el.addEventListener("dragover", (e) => {
          const targetId = el.dataset.selectId;
          if (!draggedInstanceId || !targetId || draggedInstanceId === targetId) return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
          const rect = el.getBoundingClientRect();
          const after = e.clientY > rect.top + rect.height / 2;
          el.classList.toggle("drag-over-after", after);
          el.classList.toggle("drag-over-before", !after);
        });
        el.addEventListener("dragleave", () => {
          el.classList.remove("drag-over-before", "drag-over-after");
        });
        el.addEventListener("drop", (e) => {
          e.preventDefault();
          const targetId = el.dataset.selectId;
          const srcId = draggedInstanceId || e.dataTransfer?.getData("text/plain") || null;
          const rect = el.getBoundingClientRect();
          const after = e.clientY > rect.top + rect.height / 2;
          clearDragMarkers();
          draggedInstanceId = null;
          if (srcId && targetId && srcId !== targetId) {
            moveInstanceOrder(srcId, targetId, after);
          }
        });
        el.addEventListener("dragend", () => {
          clearDragMarkers();
          draggedInstanceId = null;
        });
      }
    });

    listEl.querySelectorAll<HTMLButtonElement>("[data-copy-id]").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const id = btn.dataset.copyId || "";
        try {
          await navigator.clipboard.writeText(id);
          btn.textContent = "✓";
          btn.classList.add("copied");
          window.setTimeout(() => {
            btn.textContent = "Copy";
            btn.classList.remove("copied");
          }, 1200);
          toast(`Copied ID: ${id}`, "success");
        } catch {
          window.prompt("Copy instance ID:", id);
        }
      });
    });
  }

  // Sidebar footer (balanced full-width Templates + 2-column Secrets / API + full user row)
  const user = state.auth.user!;
  const footerEl = document.getElementById("sidebar-footer")!;
  const isBuildingTemplate =
    state.activeBuildJob?.status === "running" || state.templateBuilds.some((b) => b.status === "running");
  const tplCountBadge = isBuildingTemplate
    ? `<span class="sidebar-tool-count building">Building…</span>`
    : state.templates.length > 0
      ? `<span class="sidebar-tool-count">${state.templates.length}</span>`
      : `<span class="sidebar-tool-count">New</span>`;
  footerEl.innerHTML = `
    <div class="sidebar-footer-tools">
      <button class="sidebar-tool-btn sidebar-tool-full" id="btn-templates" title="Custom Templates &amp; Blueprint Builder">
        <span>📦 Templates &amp; Blueprints</span>
        ${tplCountBadge}
      </button>
      <button class="sidebar-tool-btn sidebar-tool-full" id="btn-git-import" title="Open a Git Repository / devcontainer.json Workspace">
        <span>📂 Open Git Repo / Devcontainer</span>
        <span class="sidebar-tool-count">${state.activeWorkspaceImport?.status === "running" ? "Cloning…" : "Git"}</span>
      </button>
      <button class="sidebar-tool-btn" id="btn-user-secrets" title="Encrypted Secret Vault">🔑 Secrets</button>
      <button class="sidebar-tool-btn" id="btn-api-tokens" title="REST API Tokens &amp; MCP">🔌 API &amp; MCP</button>
    </div>
    <div class="sidebar-footer-user">
      <div class="avatar">${escapeHtml(initials(user.name))}</div>
      <div class="user-info">
        <div class="user-name">${escapeHtml(user.name)}</div>
        <div class="user-sub">${escapeHtml(user.authMode === "oidc" ? state.auth.providerName : user.authMode === "local" ? (user.role === "admin" ? "Local Admin" : "Local Account") : "Local Dev")} · @${escapeHtml(user.username)}</div>
      </div>
      <a class="btn-ghost btn-sm" href="${DOCS_URL}/" target="_blank" rel="noopener" style="text-decoration:none;" title="Open Kernbox Documentation &amp; Guides">📖</a>
      <button class="btn-ghost btn-sm" id="btn-logout" title="Sign out">Out</button>
    </div>
  `;
  document.getElementById("btn-templates")!.addEventListener("click", async () => {
    setSidebarOpen(false);
    await refreshTemplates();
    state.modal = "templates";
    renderModal();
  });
  document.getElementById("btn-git-import")!.addEventListener("click", async () => {
    setSidebarOpen(false);
    try {
      const { jobs } = await api.listWorkspaceImports();
      // Resume running jobs, but don't resurrect dismissed results or deleted VMs.
      const latest = jobs[0];
      const resume = latest && (latest.status === "running" || state.activeWorkspaceImport?.id === latest.id);
      const deleted = latest?.instanceId && latest.status !== "running" &&
        !state.instances.some((inst) => inst.id === latest.instanceId);
      state.activeWorkspaceImport = resume && !deleted ? latest : null;
    } catch {
      // ignore
    }
    state.modal = "git-import";
    renderModal();
  });
  document.getElementById("btn-api-tokens")!.addEventListener("click", async () => {
    setSidebarOpen(false);
    try {
      state.newlyCreatedToken = null;
      state.apiTokens = (await api.listTokens()).tokens;
      state.modal = "api-tokens";
      renderModal();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  });
  document.getElementById("btn-user-secrets")!.addEventListener("click", async () => {
    setSidebarOpen(false);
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

  const expandSidebarBtnHtml = state.sidebarCollapsed
    ? `<button class="btn btn-sm desktop-only" id="btn-expand-sidebar" title="Expand sidebar (Ctrl+Shift+B)" aria-label="Expand sidebar">◧</button>`
    : "";

  if (!inst) {
    topbarEl.innerHTML = `
      <div class="topbar-left">
        ${expandSidebarBtnHtml}
        <button class="btn btn-sm mobile-only" id="btn-open-sidebar" title="Instances" aria-label="Open instances">☰</button>
        <span class="active-title">Welcome to Kernbox</span>
      </div>
      <div class="topbar-actions">
        <a class="btn btn-ghost btn-sm desktop-only" href="${DOCS_URL}/" target="_blank" rel="noopener" style="text-decoration:none;" title="Open Kernbox Documentation">📖 Docs ↗</a>
      </div>
    `;
    document.getElementById("btn-expand-sidebar")?.addEventListener("click", () => setSidebarCollapsed(false));
    document.getElementById("btn-open-sidebar")?.addEventListener("click", () => setSidebarOpen(true));
    disposeTerminal();
    document.getElementById("desktop-host")?.classList.remove("visible");
    xtermHostEl.style.display = "none";
    tabbarEl.style.display = "none";
    document.getElementById("term-keybar")?.classList.remove("visible");
    filesDrawerEl.style.display = "none";
    overlayEl.innerHTML = `
      <div class="stopped-overlay">
        <div class="stage-card">
          ${BRAND_SVG}
          <h1>Spin up a personal Linux playground</h1>
          <p>
            Boot isolated Alpine, Debian 13, or BusyBox Linux instances in under a second — with persistent
            <code>/work</code> storage, custom alias domains, reusable templates, and optional Browser-Compute.
          </p>
          <div class="stage-card-actions">
            <button class="btn btn-primary" id="hero-create-btn">+ Create instance</button>
            <button class="btn" id="hero-templates-btn">📦 Templates &amp; OCI import${state.templates.length > 0 ? ` (${state.templates.length})` : ""}</button>
            <button class="btn btn-ghost" id="hero-import-btn">⬆ Import archive</button>
            <a class="btn btn-ghost" href="${DOCS_URL}/guide/what-is-kernbox" target="_blank" rel="noopener" style="text-decoration:none;">📖 Docs ↗</a>
          </div>
        </div>
      </div>
    `;
    document.getElementById("hero-create-btn")?.addEventListener("click", () => {
      state.modal = "create";
      renderModal();
    });
    document.getElementById("hero-templates-btn")?.addEventListener("click", async () => {
      await refreshTemplates();
      state.modal = "templates";
      renderModal();
    });
    document.getElementById("hero-import-btn")?.addEventListener("click", () => {
      state.modal = "import";
      renderModal();
    });
    return;
  }

  const isRunning = inst.status === "running";
  const isHibernated = inst.status === "hibernated";
  const isBusy =
    state.busyAction !== null ||
    inst.status === "starting" ||
    inst.status === "stopping" ||
    inst.status === "hibernating" ||
    inst.status === "waking";
  const metaSummaryParts = [
    `${inst.cpus} vCPU · ${inst.memoryMiB} MiB RAM`,
    `${formatBytes(inst.diskUsageBytes + inst.workUsageBytes)} used`,
    inst.stats ? `up ${formatUptime(inst.stats.uptimeMs)}` : isHibernated ? "hibernated" : inst.network ? "net" : "offline"
  ];

  topbarEl.innerHTML = `
    <div class="topbar-left">
      ${expandSidebarBtnHtml}
      <button class="btn btn-sm mobile-only" id="btn-open-sidebar" title="Switch instance" aria-label="Switch instance">☰</button>
      <span class="status-dot ${inst.status}" title="Status: ${statusLabel(inst.status)}"></span>
      <span class="active-title" title="${escapeHtml(inst.name)}">${escapeHtml(inst.name)}</span>
      ${
        inst.ociImage
          ? `<span class="badge badge-alpine" title="Imported OCI linux/arm64 image: ${escapeHtml(inst.ociImage)}">🐳 OCI</span>`
          : `<span class="badge badge-${inst.distro}" title="Base distro: ${escapeHtml(inst.distro)}">${inst.distro}</span>`
      }
      <span class="topbar-meta" title="OS ${formatBytes(inst.diskUsageBytes)} / ${inst.diskSizeGiB ?? 4} GiB · /work ${formatBytes(inst.workUsageBytes)}${inst.stats ? ` · JIT ${inst.stats.jitCompiled}` : ""}">${escapeHtml(metaSummaryParts.join(" · "))}</span>
      <div class="topbar-flags">
        ${
          inst.computeMode === "browser"
            ? `<span class="flag-chip teal" title="Running locally on your browser CPU & RAM (0% server load)">💻 Local</span>`
            : ""
        }
        ${
          inst.desktop
            ? inst.desktopBackend === "wayland"
              ? `<span class="flag-chip accent" title="Wayland Multi-Window Desktop (wland)">🪟 Wayland</span>`
              : `<span class="flag-chip ${inst.displayActive ? "green" : ""}" title="Graphical Desktop (/dev/fb0 · ${inst.desktopSize})">🖥️</span>`
            : ""
        }
        ${inst.sharedMount && inst.sharedMount !== "off" ? `<span class="flag-chip teal" title="Per-user shared folder mounted at /shared (${inst.sharedMount})">📂 /shared:${inst.sharedMount}</span>` : ""}
        ${inst.keepAlive ? `<span class="flag-chip accent" title="Keep running (idle auto-stop disabled)">∞</span>` : ""}
        ${inst.autoHibernate && !inst.keepAlive ? `<span class="flag-chip accent" title="Auto-hibernate on idle${inst.idleTimeoutMinutes ? ` (${inst.idleTimeoutMinutes}m)` : ""}${inst.wakeOnRequest !== false ? " · Wake-on-Request enabled" : ""}">💤 Auto</span>` : ""}
        ${inst.autoStartOnBoot ? `<span class="flag-chip green" title="Auto-starts on container/app restart">↻</span>` : ""}
        ${inst.startupCommand ? `<span class="flag-chip" title="Startup command: ${escapeHtml(inst.startupCommand)}">⚡</span>` : ""}
        ${inst.egressPolicy && inst.egressPolicy.mode !== "allow-all" ? `<span class="flag-chip amber" title="Outbound egress ${escapeHtml(inst.egressPolicy.mode)} (${inst.egressPolicy.domains.length} rule(s))">🛡️ ${escapeHtml(inst.egressPolicy.mode === "allowlist" ? "Allow" : "Deny")}</span>` : ""}
        ${inst.snapshotCount > 0 ? `<button type="button" class="flag-chip accent" id="chip-snapshots" style="border:none;cursor:pointer;" title="${inst.snapshotCount} saved VM snapshot(s) — click to manage">📸 ${inst.snapshotCount}</button>` : ""}
        ${inst.computeMode === "browser" && browserVms.getLocalSnapshotMeta(inst.id) ? `<button type="button" class="flag-chip teal" id="chip-snapshots" style="border:none;cursor:pointer;" title="Local browser checkpoint saved — click to resume or manage">📸 Local</button>` : ""}
        ${inst.diskError ? `<span class="flag-chip" style="background:rgba(248,113,113,0.18);color:var(--red);" title="Disk write error: ${escapeHtml(inst.diskError)}">⚠️ Disk</span>` : ""}
        ${
          inst.computeMode !== "browser" && isRunning && inst.listeningPorts && inst.listeningPorts.length > 0
            ? (() => {
                const webOnly = inst.listeningPorts.filter((p) => !classifyGuestPort(p).internal);
                const zeroNet = /zeronet/i.test(inst.name + " " + inst.startupCommand);
                const visible = zeroNet && webOnly.includes(43110) ? [43110] : webOnly.slice(0, 2);
                return visible
                  .map((p) => {
                    const wc = state.limits?.previewWildcardDomain || "";
                    const meta = classifyGuestPort(p);
                    if (!wc && p === 43110 && zeroNet)
                      return '<button class="flag-chip accent" id="chip-root-preview" title="Open private root domain settings">:43110 · Domain</button>';
                    const href = wc
                      ? `${window.location.protocol}//${p}-${inst.id}.${wc}${window.location.port ? `:${window.location.port}` : ""}/`
                      : `/preview/${encodeURIComponent(inst.id)}/${p}/`;
                    const titleText = wc
                      ? `Open root-path subdomain preview on port ${p}${meta.label ? ` (${meta.label})` : ""}`
                      : `Open live HTTP/WS preview on port ${p}${meta.label ? ` (${meta.label})` : ""}`;
                    return `<a class="flag-chip accent" href="${escapeHtml(href)}" target="_blank" rel="noopener" style="text-decoration:none;" title="${escapeHtml(titleText)}">🌐 :${p}</a>`;
                  })
                  .join("");
              })()
            : ""
        }
        ${(inst.domainRouteCount ?? 0) > 0 ? `<button type="button" class="flag-chip green flag-chip-btn" id="chip-domains" title="${inst.domainRouteCount} custom domain route(s) mapped — click to manage">🌍 ${inst.domainRouteCount}</button>` : ""}
        ${inst.publicShareCount > 0 ? `<button type="button" class="flag-chip accent flag-chip-btn" id="chip-shares" title="${inst.publicShareCount} active public share link(s) — click to manage">🔗 ${inst.publicShareCount}</button>` : ""}
        ${
          inst.tailscaleStatus?.authURL && inst.tailscaleStatus.state === "needs-login"
            ? `<a class="flag-chip accent" href="${escapeHtml(inst.tailscaleStatus.authURL)}" target="_blank" rel="noopener" style="text-decoration:none;" title="Complete Tailscale login">TS Login ↗</a>`
            : inst.tailscaleStatus?.addresses?.length
              ? `<span class="flag-chip green" title="Tailscale connected (${inst.tailscaleStatus.peerCount} peers)">TS ${escapeHtml(inst.tailscaleStatus.addresses[0])}</span>`
              : inst.tailscale?.enabled
                ? `<span class="flag-chip" title="Tailscale (${escapeHtml(inst.tailscaleStatus?.state || "configured")})">TS</span>`
                : ""
        }
        ${
          inst.netbirdStatus?.authURL && !inst.netbirdStatus.ip
            ? `<a class="flag-chip accent" href="${escapeHtml(inst.netbirdStatus.authURL)}" target="_blank" rel="noopener" style="text-decoration:none;" title="Complete NetBird SSO login">NB Login ↗</a>`
            : inst.netbirdStatus?.ip
              ? `<span class="flag-chip green" title="NetBird connected (${inst.netbirdStatus.peerCount}/${inst.netbirdStatus.totalPeers} peers)">NB ${escapeHtml(inst.netbirdStatus.ip)}</span>`
              : inst.netbird?.enabled
                ? `<span class="flag-chip" title="NetBird (${escapeHtml(inst.netbirdStatus?.state || "configured")})">NB</span>`
                : ""
        }
      </div>
    </div>
    <div class="topbar-actions">
      ${
        isRunning
          ? `${inst.computeMode !== "browser" ? `<button class="btn btn-sm desktop-only" id="act-hibernate" title="Hibernate instance to live RAM checkpoint (0 B RAM in use, instant wake)" ${isBusy ? "disabled" : ""}>💤 Hibernate</button>` : ""}<button class="btn btn-sm" id="act-stop" title="Stop instance cleanly (persists OS &amp; /work)" ${isBusy ? "disabled" : ""}>Stop</button>`
          : isHibernated
            ? `<button class="btn btn-primary btn-sm" id="act-start" title="Wake from hibernation RAM checkpoint" ${isBusy ? "disabled" : ""}>⚡ Wake</button>`
            : `<button class="btn btn-primary btn-sm" id="act-start" title="Boot this instance" ${isBusy ? "disabled" : ""}>Start</button>`
      }
      ${
        inst.computeMode === "browser" && isRunning
          ? `<button class="btn btn-sm" id="act-sync-work" title="Sync /work between browser and Cloudron">⇅ Sync</button>`
          : ""
      }
      ${
        inst.computeMode === "browser" && (inst.browserSerial || inst.browserUsb || inst.browserBluetooth)
          ? `<button class="btn btn-sm desktop-only" id="act-hardware" title="Attach Serial, USB, or Bluetooth LE hardware">🔌 HW</button>`
          : ""
      }
      <button class="btn btn-sm ${state.filesOpen ? "is-active" : ""}" id="act-files" title="Toggle /work file browser &amp; inline editor">/work</button>
      ${
        inst.computeMode !== "browser"
          ? `<button class="btn btn-sm desktop-only" id="act-ssh" title="Connect via VS Code / Cursor Remote-SSH over WebSocket">💻 SSH</button>
             <button class="btn btn-sm desktop-only" id="act-preview" title="Bind custom domains, open port previews, or create public share links">🌐 Domains &amp; Preview${inst.publicShareCount + (inst.domainRouteCount ?? 0) > 0 ? ` · ${inst.publicShareCount + (inst.domainRouteCount ?? 0)}` : ""}</button>`
          : ""
      }
      <button class="btn btn-sm desktop-only" id="act-snippets" title="Quick Snippets" aria-label="Quick Snippets">⚡</button>
      <div class="more-menu-wrap desktop-only">
        <button class="btn btn-sm ${state.moreMenuOpen ? "is-active" : ""}" id="act-desktop-more" title="Instance actions &amp; settings" aria-label="More actions">⋯</button>
        ${
          state.moreMenuOpen
            ? `<div class="dropdown-menu" id="desktop-more-menu">
                 ${isRunning && inst.computeMode !== "browser" ? `<button class="dropdown-item" id="dm-hibernate" ${isBusy ? "disabled" : ""}><span>💤 Hibernate Instance</span><span class="dropdown-hint">0 B RAM</span></button>` : ""}
                 ${isHibernated ? `<button class="dropdown-item" id="dm-cold-boot" ${isBusy ? "disabled" : ""}><span>↻ Cold Boot (discard RAM)</span></button>` : ""}
                 ${isRunning ? `<button class="dropdown-item" id="dm-restart" ${isBusy ? "disabled" : ""}><span>↻ Restart Instance</span></button>` : ""}
                 ${inst.computeMode !== "browser" ? `<button class="dropdown-item" id="dm-ssh"><span>💻 SSH / VS Code Remote</span><span class="dropdown-hint">WS Tunnel</span></button>` : ""}
                 <button class="dropdown-item" id="dm-snapshots"><span>📸 ${inst.computeMode === "browser" ? "Local Checkpoint" : "Snapshots"}</span>${inst.computeMode === "browser" ? `<span class="dropdown-hint">${browserVms.getLocalSnapshotMeta(inst.id) ? "Saved" : "OPFS/IDB"}</span>` : inst.snapshotCount > 0 ? `<span class="dropdown-hint">${inst.snapshotCount}</span>` : `<span class="dropdown-hint">RAM+Disk</span>`}</button>
                 ${inst.computeMode === "browser" ? `<button class="dropdown-item" id="dm-hardware"><span>🔌 Hardware Devices</span><span class="dropdown-hint">Serial/USB/BLE</span></button>` : ""}
                 <button class="dropdown-item" id="dm-settings" ${isBusy ? "disabled" : ""}><span>⚙ Settings</span><span class="dropdown-hint">RAM / Disk / Boot</span></button>
                 <button class="dropdown-item" id="dm-secrets"><span>🔑 Instance Secrets</span>${inst.secretCount > 0 ? `<span class="dropdown-hint">${inst.secretCount}</span>` : ""}</button>
                 <div class="dropdown-sep"></div>
                 <button class="dropdown-item" id="dm-save-template" ${isBusy ? "disabled" : ""}><span>📦 Save as Template</span><span class="dropdown-hint">Golden</span></button>
                 <button class="dropdown-item" id="dm-clone" ${isBusy ? "disabled" : ""}><span>⧉ Clone Instance</span></button>
                 <button class="dropdown-item" id="dm-export"><span>⬇ Export Archive</span><span class="dropdown-hint">.tar.gz</span></button>
                 <div class="dropdown-sep"></div>
                 <button class="dropdown-item" id="dm-reset" ${isBusy ? "disabled" : ""}><span>⟲ Reset OS Overlay</span></button>
                 <button class="dropdown-item danger" id="dm-delete" ${isBusy ? "disabled" : ""}><span>✕ Delete Instance</span></button>
               </div>`
            : ""
        }
      </div>
      <button class="btn btn-sm mobile-only" id="act-mobile-more" title="More actions" aria-label="More actions">⋯</button>
    </div>
  `;

  document.getElementById("btn-expand-sidebar")?.addEventListener("click", () => setSidebarCollapsed(false));
  document.getElementById("btn-open-sidebar")?.addEventListener("click", () => setSidebarOpen(true));
  document.getElementById("act-mobile-more")?.addEventListener("click", () => {
    state.modal = "mobile-actions";
    renderModal();
  });
  document.getElementById("act-desktop-more")?.addEventListener("click", (e) => {
    e.stopPropagation();
    state.moreMenuOpen = !state.moreMenuOpen;
    renderApp(false);
  });
  document.getElementById("act-snippets")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
    state.modal = "snippets";
    renderModal();
  });
  document.getElementById("act-ssh")?.addEventListener("click", () => void openSshModal(inst.id));
  document.getElementById("dm-ssh")?.addEventListener("click", () => void openSshModal(inst.id));
  const openHardwareModal = () => {
    state.moreMenuOpen = false;
    state.modal = "hardware";
    renderApp(false);
    renderModal();
  };
  document.getElementById("act-hardware")?.addEventListener("click", openHardwareModal);
  document.getElementById("dm-hardware")?.addEventListener("click", openHardwareModal);

  document.getElementById("act-start")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
    void handleStart(inst.id);
  });
  document.getElementById("act-hibernate")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
    void handleHibernate(inst.id);
  });
  document.getElementById("dm-hibernate")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
    void handleHibernate(inst.id);
  });
  document.getElementById("dm-cold-boot")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
    void handleStart(inst.id, { cold: true });
  });
  document.getElementById("act-stop")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
    void handleStop(inst.id);
  });
  document.getElementById("act-sync-work")?.addEventListener("click", async () => {
    try {
      await browserVms.syncWorkToServer(inst.id, true);
      if (state.filesOpen) void refreshFiles();
      const rec = browserVms.getRecord(inst.id);
      toast(rec?.workNotice ?? (rec?.workDirty ? "New guest changes pending" : "/work synced · Browser ↔ Cloudron"), rec?.workNotice ? "info" : "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  });
  document.getElementById("dm-restart")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
    void handleRestart(inst.id);
  });
  const openSnapshotsModal = async () => {
    state.moreMenuOpen = false;
    if (inst.computeMode !== "browser") {
      try {
        state.instanceSnapshots = (await api.listSnapshots(inst.id)).snapshots;
      } catch {
        state.instanceSnapshots = [];
      }
    }
    state.modal = "snapshots";
    renderApp(false);
    renderModal();
  };
  document.getElementById("dm-snapshots")?.addEventListener("click", () => void openSnapshotsModal());
  document.getElementById("chip-snapshots")?.addEventListener("click", () => void openSnapshotsModal());
  document.getElementById("dm-save-template")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
    state.modal = "save-template";
    renderApp(false);
    renderModal();
  });
  document.getElementById("dm-clone")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
    void handleClone(inst.id);
  });
  document.getElementById("dm-export")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
    renderApp(false);
    window.location.href = api.exportInstanceUrl(inst.id);
    toast("Exporting .kernbox.tar.gz...", "info");
  });
  document.getElementById("dm-delete")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
    void handleDelete(inst);
  });
  const openPreviewModal = async () => {
    state.moreMenuOpen = false;
    state.portsLoading = inst.status === "running";
    state.instancePorts = inst.listeningPorts ?? [];
    try {
      const [sharesRes, domainsRes] = await Promise.all([
        api.listShares(inst.id),
        api.listInstanceDomains(inst.id)
      ]);
      state.instanceShares = sharesRes.shares;
      state.instanceDomains = domainsRes.domains;
    } catch {
      state.instanceShares = [];
      state.instanceDomains = [];
    }
    state.modal = "preview";
    renderModal();
  };
  document.getElementById("act-preview")?.addEventListener("click", () => void openPreviewModal());
  document.getElementById("chip-root-preview")?.addEventListener("click", () => void openPreviewModal());
  document.getElementById("chip-domains")?.addEventListener("click", () => void openPreviewModal());
  document.getElementById("chip-shares")?.addEventListener("click", () => void openPreviewModal());
  document.getElementById("dm-settings")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
    state.modal = "rename";
    renderApp(false);
    renderModal();
  });
  document.getElementById("dm-reset")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
    state.modal = "reset";
    renderApp(false);
    renderModal();
  });
  document.getElementById("dm-secrets")?.addEventListener("click", async () => {
    state.moreMenuOpen = false;
    try {
      state.instanceSecrets = (await api.listInstanceSecrets(inst.id)).secrets;
      state.modal = "instance-secrets";
      renderApp(false);
      renderModal();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  });
  document.getElementById("act-files")?.addEventListener("click", () => {
    state.moreMenuOpen = false;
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

  const desktopHostEl = document.getElementById("desktop-host")!;

  // Terminal & Desktop tabs bar
  // Do not recreate a disposed terminal while an asynchronous shutdown is in flight.
  if (isRunning && ["stop", "restart", "hibernate"].some(action => state.busyAction === action + ":" + inst.id)) return;
  if (isRunning) {
    tabbarEl.style.display = "flex";
    const isDesktopActive = inst.desktop && state.activeTabId === DESKTOP_TAB_ID;
    const desktopTabHtml = inst.desktop
      ? `<div class="term-tab desktop-tab ${isDesktopActive ? "active" : ""}" data-tab-id="${DESKTOP_TAB_ID}" title="Graphical Linux Desktop (${inst.desktopBackend === "wayland" ? "Wayland" : "/dev/fb0"})">
           ${inst.displayActive ? `<span class="desktop-live-dot"></span>` : ""}
           <span>🖥️ Desktop</span>
         </div>`
      : "";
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
      <div class="tabbar-left">
        <div class="tabs-scroll">
          ${desktopTabHtml}
          ${tabsHtml}
        </div>
        <button class="btn-ghost btn-sm tabbar-add-btn" id="btn-add-tab" aria-label="New shell tab" title="New shell tab">+<span class="tabbar-add-label"> Shell</span></button>
      </div>
      <div class="tabbar-tools">
        ${
          !isDesktopActive
            ? `<button class="btn-ghost btn-sm" id="btn-keybar-toggle" aria-label="Toggle extra keys" title="Toggle extra keys bar">⌨</button>
               <button class="btn-ghost btn-sm" id="btn-search-toggle" title="Find in terminal">Find</button>
               <button class="btn-ghost btn-sm" id="btn-font-dec" title="Smaller font (${state.fontSize}px)">A-</button>
               <button class="btn-ghost btn-sm" id="btn-font-inc" title="Larger font (${state.fontSize}px)">A+</button>
               <button class="btn-ghost btn-sm" id="btn-reconnect" aria-label="Reconnect shell" title="Reconnect terminal">↻</button>`
            : ""
        }
        ${isDesktopActive ? "" : `<span id="conn-pill" class="conn-pill ${inst.computeMode === "browser" ? "connected" : state.connState}">${inst.computeMode === "browser" ? "local" : "Shell · " + state.connState}</span>`}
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
    document.getElementById("btn-keybar-toggle")?.addEventListener("click", () => {
      state.keybarVisible = !state.keybarVisible;
      document.getElementById("term-keybar")?.classList.toggle("visible", state.keybarVisible);
      window.setTimeout(() => fitAddon?.fit(), 40);
    });
    document.getElementById("btn-reconnect")?.addEventListener("click", () => {
      if (inst.computeMode === "browser") {
        const tid =
          state.activeTabId && state.activeTabId !== DESKTOP_TAB_ID && inst.terminals.some((t) => t.id === state.activeTabId)
            ? state.activeTabId
            : inst.terminals[0]?.id;
        if (tid) connectLocalTerminal(inst.id, tid, true);
      } else {
        connectTerminalWs(inst.id, state.activeTabId || "default", true);
      }
    });
    document.getElementById("btn-font-dec")?.addEventListener("click", () => adjustFont(-1));
    document.getElementById("btn-font-inc")?.addEventListener("click", () => adjustFont(1));
    document.getElementById("btn-search-toggle")?.addEventListener("click", () => {
      state.searchOpen = !state.searchOpen;
      const bar = document.getElementById("search-bar")!;
      bar.style.display = state.searchOpen ? "flex" : "none";
      requestAnimationFrame(() => fitAddon?.fit());
      if (state.searchOpen) {
        (document.getElementById("search-input") as HTMLInputElement).focus();
      } else {
        term?.focus();
      }
    });

    overlayEl.innerHTML = "";
    if (isDesktopActive) {
      if (activeWs || activeLocalUnsub) disconnectWs(false);
      xtermHostEl.style.display = "none";
      document.getElementById("term-keybar")?.classList.remove("visible");
      document.getElementById("search-bar")!.style.display = "none";
      desktopHostEl.classList.add("visible");
      if (inst.desktopBackend === "wayland") {
        desktopCtrl?.unmount();
        waylandCtrl?.mount(inst);
      } else {
        waylandCtrl?.unmount();
        desktopCtrl?.mount(inst);
      }
    } else {
      desktopCtrl?.unmount();
      // The compositor owns the running guest apps. Keep it connected across shell tabs.
      if (!inst.desktop || inst.desktopBackend !== "wayland") waylandCtrl?.unmount();
      desktopHostEl.classList.remove("visible");
      xtermHostEl.style.display = "block";
      document.getElementById("term-keybar")?.classList.toggle("visible", state.keybarVisible);
      mountTerminal(xtermHostEl);
      if (inst.computeMode === "browser") {
        const tid =
          state.activeTabId && state.activeTabId !== DESKTOP_TAB_ID && inst.terminals.some((t) => t.id === state.activeTabId)
            ? state.activeTabId
            : inst.terminals[0]?.id;
        if (tid && (connectIfRunning || !activeLocalTermKey?.startsWith(`${inst.id}:`))) {
          state.activeTabId = tid;
          connectLocalTerminal(inst.id, tid);
        }
      } else if (connectIfRunning || (!state.busyAction && !activeWsKey?.startsWith(`${inst.id}:`))) {
        connectTerminalWs(inst.id, state.activeTabId || "default");
      }
    }
  } else {
    disposeTerminal();
    desktopHostEl.classList.remove("visible");
    xtermHostEl.style.display = "none";
    tabbarEl.style.display = "none";
    document.getElementById("term-keybar")?.classList.remove("visible");
    const browserSupport = isBrowserComputeSupported();
    const browserBlockedHere = inst.computeMode === "browser" && !browserSupport.ok;
    const isTransitioning =
      inst.status === "starting" ||
      inst.status === "stopping" ||
      inst.status === "hibernating" ||
      inst.status === "waking";
    const isHibernatedStage = inst.status === "hibernated";
    const stageStatusText =
      inst.status === "starting"
        ? inst.computeMode === "browser"
          ? "Booting Linux kernel locally in your browser…"
          : "Booting Linux kernel…"
        : inst.status === "waking"
          ? "Waking instance from RAM checkpoint…"
          : inst.status === "hibernating"
            ? "Saving live RAM checkpoint & releasing memory…"
            : inst.status === "stopping"
              ? inst.computeMode === "browser"
                ? "Syncing /work to server & stopping…"
                : "Syncing disks & shutting down…"
              : isHibernatedStage
                ? `Hibernated (0 B RAM in use${inst.hibernateSizeBytes ? ` · ${formatBytes(inst.hibernateSizeBytes)} RAM checkpoint` : ""}).${inst.wakeOnRequest !== false ? " Wakes automatically on HTTP, WebSocket, or MCP traffic." : " Wake it to resume exactly where you left off."}`
                : browserBlockedHere
                  ? browserSupport.reason || "Browser-Compute is not supported in this browser."
                  : inst.computeMode === "browser"
                    ? "Browser-VM is stopped — runs locally on your CPU & RAM with 0% server load."
                    : "Instance is stopped. Start it to attach a shell or graphical desktop.";

    overlayEl.innerHTML = `
      <div class="stopped-overlay">
        <div class="stage-card">
          <div class="stage-card-specs">
            <span class="badge badge-${inst.distro}" style="font-size:11.5px;padding:2px 9px;">${inst.distro}</span>
            ${inst.computeMode === "browser" ? `<span class="compute-pill browser">💻 Browser-Compute</span>` : `<span class="compute-pill server">☁️ Server</span>`}
            ${isHibernatedStage ? `<span class="flag-chip accent">💤 Hibernated</span>` : ""}
            <span class="flag-chip">${inst.cpus} vCPU · ${inst.memoryMiB} MiB</span>
            ${inst.computeMode !== "browser" ? `<span class="flag-chip">${inst.diskSizeGiB ?? 4} GiB${inst.swapMode && inst.swapMode !== "off" ? ` · ${inst.swapMode}` : ""}</span>` : ""}
            ${inst.desktop ? `<span class="flag-chip">🖥️ ${inst.desktopSize}</span>` : ""}
          </div>
          <h2>${escapeHtml(inst.name)}</h2>
          ${inst.computeMode !== "browser" && inst.meshHostname ? `<div class="stage-mesh-pill" title="Private VM-to-VM mesh DNS hostname">🔗 ${escapeHtml(inst.meshHostname)}</div>` : ""}
          ${
            inst.status === "error"
              ? `<div class="stage-error-box">${escapeHtml(inst.errorMessage || "Failed to start instance.")}</div>`
              : `<p style="display:inline-flex;align-items:center;gap:8px;justify-content:center;">${isTransitioning ? `<span class="spinner" aria-hidden="true"></span>` : ""}<span>${escapeHtml(stageStatusText)}</span></p>`
          }
          <div class="stage-card-actions">
            ${
              (inst.status === "stopped" || inst.status === "error" || isHibernatedStage) && !browserBlockedHere
                ? `<button class="btn btn-primary" id="overlay-start-btn">${isHibernatedStage ? "⚡ Wake Instance" : inst.computeMode === "browser" ? "▶ Start in Browser" : "▶ Start Instance"}</button>`
                : ""
            }
            ${
              isHibernatedStage
                ? `<button class="btn" id="overlay-cold-boot-btn" title="Discard RAM checkpoint and perform a fresh boot">↻ Cold Boot (discard RAM)</button>`
                : ""
            }
            ${
              browserBlockedHere
                ? `<button class="btn btn-primary" id="overlay-switch-server-btn">Switch to ☁️ Server &amp; Start</button>`
                : ""
            }
            ${
              !isTransitioning
                ? `<button class="btn" id="overlay-settings-btn">⚙ Settings</button>
                   <button class="btn btn-ghost" id="overlay-files-btn">📁 /work</button>`
                : ""
            }
          </div>
        </div>
      </div>
    `;
    document.getElementById("overlay-start-btn")?.addEventListener("click", () => void handleStart(inst.id));
    document.getElementById("overlay-cold-boot-btn")?.addEventListener("click", () => void handleStart(inst.id, { cold: true }));
    document.getElementById("overlay-settings-btn")?.addEventListener("click", () => {
      state.modal = "rename";
      renderModal();
    });
    document.getElementById("overlay-files-btn")?.addEventListener("click", () => {
      state.filesOpen = true;
      localStorage.setItem("kernbox:filesOpen", "1");
      renderApp(false);
      void refreshFiles();
    });
    document.getElementById("overlay-switch-server-btn")?.addEventListener("click", async () => {
      try {
        await api.updateInstance(inst.id, { computeMode: "server" });
        await refreshInstances(false);
        await handleStart(inst.id);
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    });
  }
}

function adjustFont(delta: number): void {
  state.fontSize = Math.max(11, Math.min(22, state.fontSize + delta));
  localStorage.setItem("kernbox:fontSize", String(state.fontSize));
  if (term) {
    term.options.fontSize = state.fontSize;
    fitAddon?.fit();
  }
  const dec = document.getElementById("btn-font-dec");
  const inc = document.getElementById("btn-font-inc");
  if (dec) dec.title = `Smaller font (${state.fontSize}px)`;
  if (inc) inc.title = `Larger font (${state.fontSize}px)`;
}

async function pollGuestNotifications(): Promise<void> {
  try {
    const res = await api.pollNotifications(state.lastNotificationId);
    if (!state.notificationsPrimed) {
      state.lastNotificationId = res.latestId;
      state.notificationsPrimed = true;
      return;
    }
    if (res.latestId > state.lastNotificationId) {
      state.lastNotificationId = res.latestId;
    }
    for (const n of res.notifications) {
      toast(`[${n.instanceName}] ${n.message}`, n.kind);
    }
  } catch {
    // ignore transient poll failures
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
  if (me.unkernelVersion) {
    state.unkernelVersion = me.unkernelVersion;
    browserVms.setUnkernelVersion(me.unkernelVersion);
  }
  await Promise.all([refreshInstances(true, true), refreshTemplates(), pollGuestNotifications()]);
  if (state.filesOpen) void refreshFiles();

  if (pollTimer) window.clearInterval(pollTimer);
  pollTimer = window.setInterval(() => {
    void refreshInstances(false);
    void pollGuestNotifications();
  }, 5000);
}

function setupMobileViewportAndPwa(): void {
  // Keep terminal and modals sized cleanly above the virtual keyboard on iOS & Android
  const syncViewportHeight = () => {
    const vv = window.visualViewport;
    if (vv && vv.offsetTop > 0) {
      window.scrollTo(0, 0);
    }
    const h = vv ? vv.height : window.innerHeight;
    const top = vv ? vv.offsetTop : 0;
    document.documentElement.style.setProperty("--vvh", `${Math.round(h)}px`);
    document.documentElement.style.setProperty("--vvt", `${Math.round(top)}px`);
    const kb = document.getElementById("term-keybar");
    if (kb && selectedInstance()?.status === "running") {
      kb.classList.toggle("visible", state.keybarVisible);
    }
    if (fitAddon && term) {
      try {
        fitAddon.fit();
        term.scrollToBottom();
      } catch {
        // ignore while hidden
      }
    }
  };

  window.visualViewport?.addEventListener("resize", syncViewportHeight);
  window.visualViewport?.addEventListener("scroll", syncViewportHeight);
  window.addEventListener("resize", syncViewportHeight);
  syncViewportHeight();

  // Capture PWA install prompt (Chrome / Android / Edge)
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    state.installPrompt = e as BeforeInstallPromptEvent;
  });

  // Register offline-shell Service Worker for PWA installability
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    });
  }

  // Workaround for iOS 26/27 standalone PWA WebKit progressive-blur overlay bleeding onto top headers
  const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const isStandalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  if (isIos && isStandalone) {
    const triggerRepaint = () => {
      const fixer = document.createElement("div");
      fixer.style.cssText =
        "position:fixed;inset:0;z-index:2147483647;background:rgba(17,23,34,0.01);pointer-events:none;display:none;";
      document.body.appendChild(fixer);
      requestAnimationFrame(() => {
        fixer.style.display = "block";
        void fixer.offsetWidth;
        window.setTimeout(() => fixer.remove(), 250);
      });
    };
    window.addEventListener("load", triggerRepaint, { once: true });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") triggerRepaint();
    });
  }
}

async function init(): Promise<void> {
  setupMobileViewportAndPwa();
  setupHoverTooltips();
  window.addEventListener("focus", async () => {
    if (!state.auth?.authenticated) return;
    await refreshTemplates();
    renderApp(false);
  });
  window.addEventListener("beforeunload", (e) => {
    if (document.querySelector(".blueprint-builder[data-dirty]") || state.editingFile?.dirty || browserVms.hasActiveOrDirtyVms()) {
      browserVms.flushAllDirtyWorkBestEffort();
      e.preventDefault();
      e.returnValue = "";
    }
  });
  window.addEventListener("pagehide", () => {
    browserVms.flushAllDirtyWorkBestEffort();
  });
  document.addEventListener("click", (e) => {
    if (state.moreMenuOpen && !(e.target as HTMLElement | null)?.closest(".more-menu-wrap")) {
      state.moreMenuOpen = false;
      renderApp(false);
    }
  });
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "B" || e.key === "b")) {
      if (!isMobileViewport() && state.auth?.authenticated && !state.modal) {
        e.preventDefault();
        setSidebarCollapsed(!state.sidebarCollapsed);
        return;
      }
    }
    if (e.key !== "Escape") return;
    if (state.modal) {
      e.preventDefault();
      closeActiveModal(true);
    } else if (state.moreMenuOpen) {
      state.moreMenuOpen = false;
      renderApp(false);
    } else if (state.sidebarOpen) {
      setSidebarOpen(false);
    }
  });
  const connect = async () => {
    try {
      await bootstrapAuthenticated();
    } catch (err) {
      rootEl.innerHTML = `<div class="login-shell"><div class="login-card">
        <h3>Waiting for Kernbox</h3>
        <p role="status"></p>
        <button type="button" class="btn" id="retry-connect">Retry now</button>
      </div></div>`;
      rootEl.querySelector("p")!.textContent = (err instanceof Error ? err.message : String(err)) + " Retrying in 5 seconds.";
      const timer = window.setTimeout(connect, 5000);
      rootEl.querySelector("#retry-connect")!.addEventListener("click", () => {
        window.clearTimeout(timer);
        void connect();
      }, { once: true });
    }
  };
  await connect();
}

void init();
