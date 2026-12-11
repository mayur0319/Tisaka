import appConfig from "./app-config.js";

const realMode = appConfig.mode === "aws" && Boolean(appConfig.apiUrl);

const tickets = [];
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
let currentRole = "customer";
let currentFilter = "all";
let loginStep = "form";
let loginMode = "signin";
let sentCodeEmail = "";
let sentCodeName = "";
let currentUser = null;
const ticketSearch = { ticketId: "", firm: "", serial: "", category: "", dateFrom: "", dateTo: "", assignee: "", assignment: "" };
const allCategories = ["Add-on", "Cloud", "Customization", "GST", "Accounting", "Inventory", "Payroll"];
const ASC_TICKET_CATEGORIES = ["GST", "Accounting", "Inventory", "Payroll"];
const LEGACY_ASC_CATEGORIES = new Set(ASC_TICKET_CATEGORIES);
let firmCache = [];
let engineerCache = [];
let serialLookupTimer = null;
let ticketPollTimer = null;
let ticketPollInFlight = false;
let ticketWatchReady = false;
let knownTicketIds = new Set();
let latestAlertTicketId = "";
const STAFF_TICKET_POLL_MS = 5000;

function toast(message, durationMs = 2800) {
  const node = $("#toast");
  node.textContent = message;
  node.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.remove("show"), durationMs);
}

function setLoginError(message = "") {
  const error = $("#login-error");
  error.textContent = message;
  error.classList.toggle("hidden", !message);
  if (message) setLoginSuccess("");
}

function setLoginSuccess(message = "") {
  const success = $("#login-success");
  if (!success) return;
  success.textContent = message;
  success.classList.toggle("hidden", !message);
  if (message) {
    const error = $("#login-error");
    error.textContent = "";
    error.classList.add("hidden");
  }
}

function wirePasswordToggles(root = document) {
  $$("[data-toggle-password]", root).forEach((button) => {
    if (button.dataset.bound === "1") return;
    button.dataset.bound = "1";
    button.addEventListener("click", () => {
      const input = $("#" + button.dataset.togglePassword);
      if (!input) return;
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      button.textContent = show ? "Hide" : "Show";
      button.setAttribute("aria-label", show ? "Hide password" : "Show password");
    });
  });
}

function setSidebarOpen(open) {
  $("#sidebar").classList.toggle("open", open);
  $("#sidebar-backdrop").classList.toggle("open", open);
  $("#mobile-menu").setAttribute("aria-expanded", String(open));
}

function setTicketAreaVisible(visible) {
  $("#stats-grid").classList.toggle("hidden", !visible);
  $("#ticket-panel").classList.toggle("hidden", !visible);
  $('.nav-item[data-page="tickets"]').classList.toggle("hidden", !visible);
}

function isStaffUser(user = currentUser) {
  return Boolean(user?.isAdmin || user?.isEngineer);
}

function expandTicketCategories(categories) {
  const selected = Array.isArray(categories) ? categories : [];
  const expanded = [];
  const seen = new Set();
  const hasAsc = selected.includes("ASC") || selected.some((item) => LEGACY_ASC_CATEGORIES.has(item));
  selected.forEach((item) => {
    if (item === "ASC" || LEGACY_ASC_CATEGORIES.has(item)) return;
    if (allCategories.includes(item) && !seen.has(item)) {
      expanded.push(item);
      seen.add(item);
    }
  });
  if (hasAsc) {
    ASC_TICKET_CATEGORIES.forEach((item) => {
      if (!seen.has(item)) {
        expanded.push(item);
        seen.add(item);
      }
    });
  }
  return expanded;
}

function fillTicketCategories(categories, preferred = "") {
  const select = $("#ticket-category");
  const allowed = expandTicketCategories(categories).filter((item) => allCategories.includes(item));
  const selected = preferred || select.value;
  select.innerHTML = '<option value="" disabled selected>Select a service</option>' + allowed.map((item) => `<option>${escapeHtml(item)}</option>`).join("");
  if (allowed.includes(selected)) select.value = selected;
  else select.value = "";
  select.disabled = allowed.length === 0;
}

function displayTicketSubject(ticket) {
  const subject = String(ticket?.subject || "").trim();
  if (subject) return subject;
  const description = String(ticket?.description || "").trim().replace(/\s+/g, " ");
  return description ? description.slice(0, 180) : "Support request";
}

function setTicketCategories() {
  if (currentUser && !isStaffUser(currentUser) && Array.isArray(currentUser.serviceCategories)) {
    fillTicketCategories(currentUser.serviceCategories);
    return;
  }
  fillTicketCategories([]);
}

async function loadServicesForSerial(serial) {
  const value = String(serial || "").trim();
  if (!realMode || value.length < 4) {
    fillTicketCategories(currentUser && !isStaffUser(currentUser) ? (currentUser.serviceCategories || []) : []);
    return;
  }
  try {
    const result = await apiRequest(`/registry/services?serial=${encodeURIComponent(value)}`);
    fillTicketCategories(result.firm?.serviceCategories || []);
  } catch (error) {
    fillTicketCategories([]);
    if (!/not registered|not active/i.test(error.message)) toast(error.message);
  }
}

async function adminApiRequest(path, options = {}) {
  if (!appConfig.customerAdminApiUrl) throw new Error("Firm onboarding is not configured yet.");
  const token = sessionStorage.getItem("tisaka-session");
  const response = await fetch(`${appConfig.customerAdminApiUrl.replace(/\/$/, "")}${path}`, {
    ...options,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(options.headers || {}) },
  });
  const payload = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.message || "The request could not be completed.");
  return payload;
}

function formatExpiry(value) {
  if (!value) return "—";
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return escapeHtml(value);
  return date.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}

function firmStatusLabel(firm) {
  return firm.status === "inactive" ? "inactive" : "active";
}

function firmExpirySummary(firm) {
  return [
    `Cloud: ${formatExpiry(firm.expiresOnCloud)}`,
    `Customisation: ${formatExpiry(firm.expiresOnCustomization)}`,
    `ASC: ${formatExpiry(firm.expiresOnOther || firm.expiresOn)}`,
    firm.tssExpiresOn ? `License: ${formatExpiry(firm.tssExpiresOn)}` : "",
  ].filter(Boolean).join("<br>");
}

function selectedFirmCategories() {
  return $$('#firm-form [name="serviceCategories"]:checked').map((input) => input.value);
}

function firmExpiryRequirements(categories = selectedFirmCategories()) {
  const selected = new Set(categories);
  return {
    cloud: selected.has("Cloud"),
    customization: selected.has("Customization"),
    asc: selected.has("ASC") || [...selected].some((value) => LEGACY_ASC_CATEGORIES.has(value)),
  };
}

function setFirmExpiryField(selector, enabled) {
  const field = $(selector);
  if (!field) return;
  field.classList.toggle("hidden", !enabled);
  const input = field.querySelector("input");
  if (!input) return;
  input.required = enabled;
  input.disabled = !enabled;
  if (!enabled) input.value = "";
}

function syncFirmExpiryFields() {
  const needed = firmExpiryRequirements();
  setFirmExpiryField('.firm-expiry-field[data-expiry-for="Cloud"]', needed.cloud);
  setFirmExpiryField('.firm-expiry-field[data-expiry-for="Customization"]', needed.customization);
  setFirmExpiryField('.firm-expiry-field[data-expiry-for="ASC"]', needed.asc);
}

function firmHasAsc(categories = []) {
  return categories.includes("ASC") || categories.some((value) => LEGACY_ASC_CATEGORIES.has(value));
}

function resetFirmForm() {
  $("#firm-form")?.reset();
  $("#firm-edit-key").value = "";
  $("#firm-serial-input").disabled = false;
  $("#save-firm").innerHTML = 'Add firm <span>→</span>';
  $("#cancel-firm-edit").classList.add("hidden");
  $("#firm-form-message").textContent = "";
  syncFirmExpiryFields();
}

function populateFirmForm(firm) {
  $("#firm-edit-key").value = firm.serialKey || "";
  $('#firm-form [name="firmName"]').value = firm.firmName || "";
  $("#firm-serial-input").value = firm.serialNumber || firm.serialKey || "";
  $("#firm-serial-input").disabled = true;
  const categories = firm.serviceCategories || [];
  $$('#firm-form [name="serviceCategories"]').forEach((input) => {
    if (input.value === "ASC") input.checked = firmHasAsc(categories);
    else input.checked = categories.includes(input.value);
  });
  syncFirmExpiryFields();
  const cloudInput = $('#firm-form [name="expiresOnCloud"]');
  const customInput = $('#firm-form [name="expiresOnCustomization"]');
  const otherInput = $('#firm-form [name="expiresOnOther"]');
  if (cloudInput && !cloudInput.disabled) cloudInput.value = firm.expiresOnCloud || "";
  if (customInput && !customInput.disabled) customInput.value = firm.expiresOnCustomization || "";
  if (otherInput && !otherInput.disabled) otherInput.value = firm.expiresOnOther || firm.expiresOn || "";
  $('#firm-form [name="tssExpiresOn"]').value = firm.tssExpiresOn || "";
  $("#save-firm").innerHTML = 'Save firm updates <span>→</span>';
  $("#cancel-firm-edit").classList.remove("hidden");
  $("#firm-form-message").textContent = `Editing ${firm.firmName}`;
  $("#firm-form").scrollIntoView({ behavior: "smooth", block: "start" });
}

async function loadFirms() {
  const { firms = [] } = await adminApiRequest("/firms");
  firmCache = firms;
  $("#firm-count").textContent = String(firms.length).padStart(2, "0");
  $("#firm-rows").innerHTML = firms.map((firm) => {
    const status = firmStatusLabel(firm);
    const statusClassName = status === "inactive" ? "status-pending" : "status-closed";
    const toggleLabel = status === "inactive" ? "Activate" : "Deactivate";
    return `<tr>
      <td class="ticket-subject">${escapeHtml(firm.firmName)}</td>
      <td>${escapeHtml(firm.serialNumber || firm.serialKey)}</td>
      <td>${(firm.serviceCategories || []).map(escapeHtml).join(", ")}</td>
      <td><div class="firm-expiry-stack">${firmExpirySummary(firm)}</div></td>
      <td><span class="status-pill ${statusClassName}">${escapeHtml(status)}</span></td>
      <td><div class="firm-row-actions">
        <button type="button" class="button button-secondary" data-edit-firm="${escapeHtml(firm.serialKey)}">Edit</button>
        <button type="button" class="button button-secondary" data-toggle-firm="${escapeHtml(firm.serialKey)}" data-next-status="${status === "inactive" ? "active" : "inactive"}">${toggleLabel}</button>
      </div></td>
    </tr>`;
  }).join("");
  $("#firms-empty").classList.toggle("hidden", firms.length > 0);
  $("#customers-panel .ticket-table-wrap").classList.toggle("hidden", firms.length === 0);
  $$("[data-edit-firm]").forEach((button) => button.addEventListener("click", () => {
    const firm = firmCache.find((item) => item.serialKey === button.dataset.editFirm);
    if (firm) populateFirmForm(firm);
  }));
  $$("[data-toggle-firm]").forEach((button) => button.addEventListener("click", async () => {
    try {
      await adminApiRequest(`/firms/${encodeURIComponent(button.dataset.toggleFirm)}`, {
        method: "PATCH",
        body: JSON.stringify({ status: button.dataset.nextStatus }),
      });
      await loadFirms();
      toast(button.dataset.nextStatus === "active" ? "Firm activated" : "Firm deactivated");
    } catch (error) {
      toast(error.message);
    }
  }));
}

async function loadEngineers() {
  const { engineers = [] } = await apiRequest("/engineers");
  engineerCache = engineers;
  $("#engineer-count").textContent = String(engineers.length).padStart(2, "0");
  $("#engineer-rows").innerHTML = engineers.map((engineer) => {
    const status = engineer.accountStatus || "active";
    const next = status === "inactive" ? "active" : "inactive";
    return `<tr>
      <td class="ticket-subject">${escapeHtml(engineer.name)}</td>
      <td>${escapeHtml(engineer.email)}</td>
      <td><span class="status-pill ${status === "inactive" ? "status-pending" : "status-closed"}">${escapeHtml(status)}</span></td>
      <td><button type="button" class="button button-secondary" data-toggle-engineer="${escapeHtml(engineer.email)}" data-next-status="${next}">${status === "inactive" ? "Activate" : "Deactivate"}</button></td>
    </tr>`;
  }).join("");
  $("#engineers-empty").classList.toggle("hidden", engineers.length > 0);
  $("#engineers-panel .ticket-table-wrap").classList.toggle("hidden", engineers.length === 0);
  $$("[data-toggle-engineer]").forEach((button) => button.addEventListener("click", async () => {
    try {
      await apiRequest(`/engineers/${encodeURIComponent(button.dataset.toggleEngineer)}`, {
        method: "PATCH",
        body: JSON.stringify({ accountStatus: button.dataset.nextStatus }),
      });
      await loadEngineers();
      toast("Engineer account updated");
    } catch (error) {
      toast(error.message);
    }
  }));
}

function renderCustomerServicePanel(firm) {
  if (!firm) {
    $("#service-panel").classList.add("hidden");
    return;
  }
  $("#service-panel").classList.remove("hidden");
  $("#customer-serial").textContent = firm.serialNumber || firm.serialKey || currentUser?.tallySerialKey || "—";
  $("#customer-firm-name").textContent = firm.firmName || currentUser?.firmName || "—";
  const expiries = firm.expiries || {};
  $("#expiry-grid").innerHTML = ["cloud", "customization", "other"].map((key) => {
    const item = expiries[key] || {};
    const status = item.status || "Active";
    return `<article class="expiry-card"><span>${escapeHtml(item.label || key)}</span><strong>${formatExpiry(item.expiresOn)}</strong><span class="status-pill ${status === "Expired" ? "status-pending" : "status-closed"}">${escapeHtml(status)}</span></article>`;
  }).join("");
  const tss = firm.tssExpiresOn;
  $("#tss-expiry-value").textContent = tss ? formatExpiry(tss) : "Not set";
  const tssStatus = $("#tss-expiry-status");
  if (tss) {
    tssStatus.textContent = firm.tssStatus || "Active";
    tssStatus.className = `status-pill ${firm.tssStatus === "Expired" ? "status-pending" : "status-closed"}`;
    tssStatus.classList.remove("hidden");
  } else {
    tssStatus.textContent = "";
    tssStatus.classList.add("hidden");
  }
}

async function loadCustomerFirm() {
  if (!realMode || !currentUser || isStaffUser(currentUser)) {
    $("#service-panel").classList.add("hidden");
    return;
  }
  try {
    const result = await apiRequest("/me/firm");
    renderCustomerServicePanel(result.firm);
  } catch {
    renderCustomerServicePanel({
      serialNumber: currentUser.serialNumber || currentUser.tallySerialKey,
      firmName: currentUser.firmName,
      expiries: {
        cloud: { label: "Cloud Services", expiresOn: "", status: "Active" },
        customization: { label: "Customisation Services", expiresOn: "", status: "Active" },
        other: { label: "ASC", expiresOn: "", status: "Active" },
      },
    });
  }
}

function syncHomeLayout(page = "overview") {
  const onManage = page === "customers" || page === "engineers";
  const onTickets = page === "tickets";
  const guestHome = !currentUser && currentRole === "customer" && !onManage;
  const signedCustomer = Boolean(currentUser) && !isStaffUser(currentUser);
  $("#hero-banner")?.classList.toggle("hidden", !guestHome || onTickets);
  $("#home-steps")?.classList.toggle("hidden", !guestHome || onTickets);
  $("#welcome-row")?.classList.toggle("hidden", guestHome || onManage);
  if (onManage) {
    $("#stats-grid")?.classList.add("hidden");
    $("#service-panel")?.classList.add("hidden");
    $("#ticket-panel")?.classList.add("hidden");
  } else if (onTickets) {
    $("#stats-grid")?.classList.toggle("hidden", !currentUser);
    $("#ticket-panel")?.classList.toggle("hidden", !currentUser);
    if (signedCustomer) loadCustomerFirm();
    else $("#service-panel")?.classList.add("hidden");
  } else {
    $("#stats-grid")?.classList.toggle("hidden", !currentUser);
    $("#ticket-panel")?.classList.toggle("hidden", !currentUser);
    if (signedCustomer) loadCustomerFirm();
    else $("#service-panel")?.classList.add("hidden");
  }
}

function showPage(page) {
  syncHomeLayout(page);
  $("#customers-panel").classList.toggle("hidden", page !== "customers");
  $("#engineers-panel").classList.toggle("hidden", page !== "engineers");
  $(".page-footer")?.classList.toggle("hidden", page === "customers" || page === "engineers");
  const staffLabel = currentRole === "engineer" ? "SUPPORT ENGINEER WORKSPACE" : "SUPPORT TEAM WORKSPACE";
  $("#welcome-eyebrow").textContent = page === "customers" || page === "engineers" || currentRole !== "customer" ? staffLabel : "CUSTOMER SPACE";
  const firstName = currentUser?.name?.split(/\s+/)[0] || "there";
  $("#page-title").textContent = page === "customers"
    ? "Customer firms"
    : page === "engineers"
      ? "Support engineers"
      : currentRole === "agent"
        ? `Good ${greetingForCurrentTime()}, TiSaKa admin`
        : currentRole === "engineer"
          ? `Good ${greetingForCurrentTime()}, ${firstName}`
          : `Good ${greetingForCurrentTime()}, ${firstName}`;
  $("#page-subtitle").textContent = page === "customers"
    ? "Register each firm’s serial number, services, and expiry dates before users sign up."
    : page === "engineers"
      ? "Create and manage support engineer access for the ticket queue."
      : page === "tickets"
        ? "Review your support requests and their latest updates."
        : currentRole === "agent"
          ? "Here’s what needs your attention across the support queue."
          : currentRole === "engineer"
            ? "Pick up unassigned tickets or continue work on tickets assigned to you."
            : "Your support, all in one place. What can we help you with today?";
  $("#crumb-current").textContent = page === "customers" ? "Customers" : page === "engineers" ? "Engineers" : page === "tickets" ? "Tickets" : "Overview";
  $$('[data-page]').forEach((item) => item.classList.toggle("active", item.dataset.page === page));
  if (page === "customers") loadFirms().catch((error) => toast(error.message));
  if (page === "engineers") loadEngineers().catch((error) => toast(error.message));
  if (page === "tickets") $("#ticket-panel")?.scrollIntoView({ behavior: "smooth" });
  if (page === "overview") window.scrollTo({ top: 0, behavior: "smooth" });
}

function statusClass(status) {
  const normalized = String(status || "").toLowerCase();
  if (normalized === "resolved") return "status-closed";
  if (normalized.includes("waiting")) return "status-pending";
  return "status-open";
}

function isResolved(ticket) { return String(ticket.status || "").toLowerCase() === "resolved"; }
function greetingForCurrentTime() {
  const hour = new Date().getHours();
  if (hour < 12) return "morning";
  if (hour < 17) return "afternoon";
  return "evening";
}
function isResolvedThisMonth(ticket) {
  if (!isResolved(ticket)) return false;
  const updatedAt = new Date(ticket.updatedAt || ticket.createdAt);
  const now = new Date();
  return !Number.isNaN(updatedAt.getTime())
    && updatedAt.getFullYear() === now.getFullYear()
    && updatedAt.getMonth() === now.getMonth();
}
function isResolvedToday(ticket) {
  if (!isResolved(ticket)) return false;
  const updatedAt = new Date(ticket.updatedAt || ticket.createdAt);
  const now = new Date();
  return !Number.isNaN(updatedAt.getTime())
    && updatedAt.getFullYear() === now.getFullYear()
    && updatedAt.getMonth() === now.getMonth()
    && updatedAt.getDate() === now.getDate();
}
function displayUpdate(ticket) {
  if (ticket.updated) return ticket.updated;
  const date = new Date(ticket.updatedAt || ticket.createdAt);
  return Number.isNaN(date.getTime()) ? "Recently" : date.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
}
function displayStatus(status) {
  if (currentRole === "customer" && status === "Waiting on Customer") return "Waiting on your reply";
  return status;
}

function displayAssignee(ticket) {
  const name = String(ticket?.assigneeName || "").trim();
  if (name) return name;
  const email = String(ticket?.assignee || "").trim();
  if (!email) return "";
  return email.split("@")[0];
}

function engineerOptionsHtml(selectedEmail = "") {
  const active = (engineerCache || []).filter((item) => (item.accountStatus || "active") !== "inactive");
  const options = ['<option value="">Unassigned</option>'].concat(
    active.map((engineer) => {
      const selected = String(engineer.email || "").toLowerCase() === String(selectedEmail || "").toLowerCase() ? " selected" : "";
      return `<option value="${escapeHtml(engineer.email)}"${selected}>${escapeHtml(engineer.name || engineer.email)}</option>`;
    })
  );
  return options.join("");
}

async function ensureEngineersLoaded() {
  if (!currentUser?.isAdmin) return;
  if (engineerCache.length) return;
  try {
    await loadEngineers();
  } catch {
    /* list may still be empty */
  }
}

function userInitials(user) {
  if (!user) return "";
  const value = String(user.name || user.email || "").trim();
  if (!value) return "";
  const parts = value.includes("@") ? [value.split("@")[0]] : value.split(/\s+/);
  return parts.length > 1
    ? `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase()
    : parts[0].slice(0, 2).toUpperCase();
}

function ticketMatchesSearch(ticket) {
  const idQuery = ticketSearch.ticketId.trim().toLowerCase();
  if (idQuery && !String(ticket.id || "").toLowerCase().includes(idQuery)) return false;
  const firmQuery = ticketSearch.firm.trim().toLowerCase();
  if (firmQuery && !String(ticket.firmName || "").toLowerCase().includes(firmQuery)) return false;
  const serialQuery = ticketSearch.serial.trim().toLowerCase();
  if (serialQuery && !String(ticket.serial || "").toLowerCase().includes(serialQuery)) return false;
  if (ticketSearch.category && ticket.category !== ticketSearch.category) return false;
  const assigneeQuery = ticketSearch.assignee.trim().toLowerCase();
  if (assigneeQuery) {
    const haystack = `${ticket.assigneeName || ""} ${ticket.assignee || ""}`.toLowerCase();
    if (!haystack.includes(assigneeQuery)) return false;
  }
  const created = new Date(ticket.createdAt || ticket.updatedAt || "");
  if (ticketSearch.dateFrom) {
    const from = new Date(`${ticketSearch.dateFrom}T00:00:00`);
    if (!Number.isNaN(created.getTime()) && created < from) return false;
  }
  if (ticketSearch.dateTo) {
    const to = new Date(`${ticketSearch.dateTo}T23:59:59`);
    if (!Number.isNaN(created.getTime()) && created > to) return false;
  }
  return true;
}

function configureSearchFields() {
  const customer = currentRole === "customer";
  const engineer = currentRole === "engineer";
  const admin = currentRole === "agent";
  $("#search-ticket-id-field")?.classList.remove("hidden");
  $("#search-serial-field")?.classList.toggle("hidden", customer);
  $("#search-firm-field")?.classList.toggle("hidden", true);
  $("#search-category-field")?.classList.toggle("hidden", true);
  $("#search-date-from-field")?.classList.toggle("hidden", true);
  $("#search-date-to-field")?.classList.toggle("hidden", true);
  $("#search-assignee-field")?.classList.toggle("hidden", !admin);
  $$('#filter-tabs [data-filter="mine"], #filter-tabs [data-filter="unassigned"]').forEach((tab) => {
    tab.classList.toggle("hidden", !(engineer || admin));
  });
}

function renderTickets() {
  const body = $("#ticket-rows");
  configureSearchFields();
  const myEmail = String(currentUser?.email || "").toLowerCase();
  const filtered = tickets.filter((ticket) => {
    let byStatus = true;
    if (currentFilter === "closed") byStatus = isResolved(ticket);
    else if (currentFilter === "open") byStatus = !isResolved(ticket);
    else if (currentFilter === "mine") byStatus = String(ticket.assignee || "").toLowerCase() === myEmail;
    else if (currentFilter === "unassigned") byStatus = !String(ticket.assignee || "").trim();
    return byStatus && ticketMatchesSearch(ticket);
  });
  $("#ticket-total").textContent = String(filtered.length).padStart(2, "0");
  $("#nav-count").textContent = tickets.filter((ticket) => !isResolved(ticket)).length;
  $("#open-stat").textContent = String(tickets.filter((ticket) => !isResolved(ticket)).length).padStart(2, "0");
  const resolvedCount = tickets.filter(currentRole !== "customer" ? isResolvedToday : isResolvedThisMonth).length;
  $("#resolved-stat").textContent = String(resolvedCount).padStart(2, "0");
  $("#total-stat").textContent = String(tickets.length).padStart(2, "0");
  $("#empty-state").classList.toggle("hidden", filtered.length > 0);
  $("#ticket-panel .ticket-table-wrap").classList.toggle("hidden", filtered.length === 0);
  body.innerHTML = filtered.map((ticket) => {
    const metaBits = [ticket.firmName, ticket.serial].filter(Boolean).map(escapeHtml);
    const meta = metaBits.length ? metaBits.join(" · ") : "—";
    const assigneeLabel = displayAssignee(ticket);
    const assignee = assigneeLabel ? `<span class="ticket-category">Assigned: ${escapeHtml(assigneeLabel)}</span>` : "";
    return `<tr data-ticket="${ticket.id}">
    <td class="ticket-id">${escapeHtml(ticket.id)}</td>
    <td class="ticket-subject">${escapeHtml(displayTicketSubject(ticket))}${ticket.category ? `<span class="ticket-category">${escapeHtml(ticket.category)}</span>` : ""}${assignee}</td>
    <td>${meta}</td>
    <td>${escapeHtml(displayUpdate(ticket))}</td>
    <td><span class="status-pill ${statusClass(ticket.status)}">${escapeHtml(displayStatus(ticket.status))}</span></td>
    <td class="row-arrow">›</td>
  </tr>`;
  }).join("");
  $$("[data-ticket]").forEach((row) => row.addEventListener("click", () => openTicket(row.dataset.ticket)));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

function setRole(role) {
  if (realMode && role === "agent" && !currentUser?.isAdmin) {
    toast("Admin access is required");
    role = currentUser?.isEngineer ? "engineer" : "customer";
  }
  if (realMode && role === "engineer" && !(currentUser?.isEngineer || currentUser?.isAdmin)) {
    toast("Support engineer access is required");
    role = "customer";
  }
  currentRole = role;
  $("#customers-nav").classList.toggle("hidden", !currentUser?.isAdmin);
  $("#engineers-nav").classList.toggle("hidden", !currentUser?.isAdmin);
  $("#new-ticket").classList.toggle("hidden", isStaffUser(currentUser));
  if (isStaffUser(currentUser)) $("#ticket-dialog").close();
  document.body.classList.toggle("role-agent", role === "agent" || role === "engineer");
  $("#welcome-eyebrow").textContent = role === "customer" ? "CUSTOMER SPACE" : role === "engineer" ? "SUPPORT ENGINEER WORKSPACE" : "SUPPORT TEAM WORKSPACE";
  const firstName = currentUser?.name?.split(/\s+/)[0] || currentUser?.email?.split("@")[0] || "there";
  const greeting = greetingForCurrentTime();
  $("#page-title").textContent = role === "agent"
    ? `Good ${greeting}, TiSaKa admin`
    : currentUser
      ? `Good ${greeting}, ${firstName}`
      : "Welcome to TiSaKa support";
  $("#page-subtitle").textContent = role === "agent"
    ? "Here’s what needs your attention across the support queue."
    : role === "engineer"
      ? "Pick up unassigned tickets or continue work on tickets assigned to you."
      : currentUser
        ? "View your tickets, read comments, and add updates anytime."
        : "Raise a ticket without signing in, or sign in to track and reply on your requests.";
  $("#profile-name").textContent = currentUser?.name || "Guest";
  $("#profile-email").textContent = currentUser?.email || "Not signed in";
  const menuLabel = $("#profile-menu-label");
  if (menuLabel) menuLabel.textContent = currentUser ? "Edit" : "···";
  const initials = userInitials(currentUser) || (role === "agent" ? "TS" : "");
  const avatarContent = initials || '<svg class="user-glyph" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"></circle><path d="M4 21a8 8 0 0 1 16 0z"></path></svg>';
  $(".avatar-user").innerHTML = avatarContent;
  $(".top-avatar").innerHTML = avatarContent;
  $("#stats-grid .stat-card:nth-child(1) .stat-top span:first-child").textContent = role === "customer" ? "Open tickets" : "Needs attention";
  $("#stats-grid .stat-card:nth-child(2) .stat-top span:first-child").textContent = role === "customer" ? "Resolved this month" : "Resolved today";
  $("#ticket-heading").childNodes[0].textContent = role === "customer" ? "Recent tickets " : "Team queue ";
  $("#crumb-current").textContent = role === "customer" ? "Overview" : "Team queue";
  syncHomeLayout(currentUser && !isStaffUser(currentUser) ? "tickets" : "overview");
  renderTickets();
}

async function apiRequest(path, options = {}) {
  const headers = { "content-type": "application/json", ...(options.headers || {}) };
  const token = sessionStorage.getItem("tisaka-session");
  if (token && !headers.authorization) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${appConfig.apiUrl.replace(/\/$/, "")}${path}`, { ...options, headers });
  const payload = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.message || "The request could not be completed.");
  return payload;
}

function stopTicketPolling() {
  if (ticketPollTimer) clearInterval(ticketPollTimer);
  ticketPollTimer = null;
  ticketPollInFlight = false;
  ticketWatchReady = false;
}

function startTicketPolling() {
  stopTicketPolling();
  if (!realMode || !isStaffUser(currentUser)) return;
  knownTicketIds = new Set(tickets.map((ticket) => ticket.id).filter(Boolean));
  ticketWatchReady = true;
  ticketPollTimer = setInterval(() => {
    refreshStaffTickets().catch(() => {});
  }, STAFF_TICKET_POLL_MS);
}

function anyBlockingDialogOpen() {
  return ["detail-dialog", "ticket-dialog", "login-dialog", "ticket-success-dialog", "service-expired-dialog", "new-ticket-alert-dialog", "profile-dialog"]
    .some((id) => Boolean($("#" + id)?.open));
}

function setProfileMessage(id, message = "", isError = false) {
  const node = $("#" + id);
  if (!node) return;
  node.textContent = message;
  node.classList.toggle("hidden", !message);
  node.classList.toggle("is-error", Boolean(message && isError));
}

function openProfileDialog() {
  if (!currentUser) {
    openLogin();
    return;
  }
  setSidebarOpen(false);
  setProfileMessage("profile-form-message");
  setProfileMessage("password-form-message");
  $("#profile-email-display").textContent = currentUser.email || "—";
  const firmBits = [currentUser.firmName, currentUser.serialNumber || currentUser.tallySerialKey].filter(Boolean);
  $("#profile-firm-wrap").classList.toggle("hidden", !firmBits.length);
  $("#profile-firm-display").textContent = firmBits.join(" · ") || "—";
  $("#profile-name-input").value = currentUser.name || "";
  $("#profile-phone-input").value = currentUser.phone || "";
  $("#profile-callback-input").value = currentUser.preferredCallback || "";
  $("#password-form")?.reset();
  wirePasswordToggles($("#profile-dialog"));
  $("#profile-dialog").showModal();
  $("#profile-name-input").focus();
}

function applyProfileUser(user) {
  const next = { ...currentUser, ...user };
  currentUser = {
    ...next,
    isAdmin: next.role === "admin",
    isEngineer: next.role === "engineer",
  };
  $("#profile-name").textContent = currentUser.name || "Guest";
  $("#profile-email").textContent = currentUser.email || "Not signed in";
  $("#ticket-name").value = currentUser.name || "";
  $("#ticket-email").value = currentUser.email || "";
  const phoneInput = $('#ticket-form [name="phone"]');
  if (phoneInput && currentUser.phone) phoneInput.value = currentUser.phone;
}

async function saveProfileDetails(event) {
  event.preventDefault();
  if (!currentUser) return;
  const name = $("#profile-name-input").value.trim();
  const phone = $("#profile-phone-input").value.trim();
  const preferredCallback = $("#profile-callback-input").value;
  if (!name) {
    setProfileMessage("profile-form-message", "Enter your name.", true);
    return;
  }
  const submit = $("#save-profile");
  submit.disabled = true;
  setProfileMessage("profile-form-message");
  try {
    if (realMode) {
      const result = await apiRequest("/auth/me", {
        method: "PATCH",
        body: JSON.stringify({ name, phone, preferredCallback }),
      });
      applyProfileUser(result.user);
    } else {
      applyProfileUser({ ...currentUser, name, phone, preferredCallback });
    }
    setProfileMessage("profile-form-message", "Profile details saved.");
    toast("Profile updated.");
  } catch (error) {
    setProfileMessage("profile-form-message", error.message, true);
  } finally {
    submit.disabled = false;
  }
}

async function saveProfilePassword(event) {
  event.preventDefault();
  if (!currentUser) return;
  const currentPassword = $("#profile-current-password").value;
  const newPassword = $("#profile-new-password").value;
  const confirmPassword = $("#profile-confirm-password").value;
  if (newPassword !== confirmPassword) {
    setProfileMessage("password-form-message", "New password and confirmation do not match.", true);
    return;
  }
  if (newPassword.length < 12) {
    setProfileMessage("password-form-message", "Use a password with at least 12 characters.", true);
    return;
  }
  const submit = $("#save-password");
  submit.disabled = true;
  setProfileMessage("password-form-message");
  try {
    if (realMode) {
      await apiRequest("/auth/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword, newPassword }),
      });
    }
    $("#password-form")?.reset();
    setProfileMessage("password-form-message", realMode ? "Password updated successfully." : "Password updated. (Preview only)");
    toast(realMode ? "Password updated." : "Password updated. (Preview only)");
  } catch (error) {
    setProfileMessage("password-form-message", error.message, true);
  } finally {
    submit.disabled = false;
  }
}

function showNewTicketAlert(arrived) {
  const newest = arrived[0];
  if (!newest?.id) return;
  latestAlertTicketId = newest.id;
  const count = arrived.length;
  const message = count === 1
    ? `Ticket ${newest.id} — ${displayTicketSubject(newest)}`
    : `${count} new tickets arrived. Latest: ${newest.id} — ${displayTicketSubject(newest)}`;
  const meta = [newest.firmName, newest.serial, newest.name].filter(Boolean).join(" · ");
  $("#new-ticket-alert-message").textContent = message;
  $("#new-ticket-alert-meta").textContent = meta;
  if (anyBlockingDialogOpen()) {
    toast(`New ticket arrived: ${newest.id}`, 5000);
    return;
  }
  openDialogAfterClose($("#new-ticket-alert-dialog"));
}

async function refreshStaffTickets() {
  if (!realMode || !isStaffUser(currentUser) || ticketPollInFlight) return;
  ticketPollInFlight = true;
  try {
    const result = await apiRequest("/tickets");
    const next = result.tickets || [];
    const arrived = next.filter((ticket) => ticket.id && !knownTicketIds.has(ticket.id));
    tickets.splice(0, tickets.length, ...next);
    renderTickets();
    knownTicketIds = new Set(next.map((ticket) => ticket.id).filter(Boolean));
    if (ticketWatchReady && arrived.length) showNewTicketAlert(arrived);
  } finally {
    ticketPollInFlight = false;
  }
}

async function loadTickets() {
  if (!realMode || !currentUser) return;
  const result = await apiRequest("/tickets");
  tickets.splice(0, tickets.length, ...(result.tickets || []));
  knownTicketIds = new Set(tickets.map((ticket) => ticket.id).filter(Boolean));
  renderTickets();
}

function applySignedInUser(user) {
  currentUser = {
    ...user,
    isAdmin: user.role === "admin",
    isEngineer: user.role === "engineer",
  };
  setTicketAreaVisible(true);
  $("#sign-in-button").textContent = "Sign out";
  $(".preview-badge").classList.add("hidden");
  $(".role-switch").classList.add("hidden");
  $("#ticket-email").value = currentUser.email;
  $("#ticket-name").value = currentUser.name;
  if (currentUser.tallySerialKey) {
    const serialInput = $("#ticket-serial");
    if (serialInput) {
      serialInput.value = currentUser.tallySerialKey;
      serialInput.readOnly = true;
    }
  }
  setTicketCategories();
  const role = currentUser.isAdmin ? "agent" : currentUser.isEngineer ? "engineer" : "customer";
  $("#role-select").value = role;
  setRole(role);
}

async function finishSignIn(payload) {
  sessionStorage.setItem("tisaka-session", payload.token);
  applySignedInUser(payload.user);
  try { await loadTickets(); } catch (error) { toast(error.message); }
  if (!isStaffUser(currentUser)) await loadCustomerFirm();
  else startTicketPolling();
  $("#login-dialog").close();
  if (!currentUser.isAdmin) showPage("tickets");
  toast("You’re signed in securely.");
}

async function submitAuth() {
  const email = $("#login-email").value.trim().toLowerCase();
  const password = $("#login-password").value;
  if (loginStep === "signup-code" || loginStep === "reset-code") {
    const code = $("#login-code").value.trim();
    if (!realMode && code !== "246810") throw new Error("Use preview code 246810.");
    if (loginStep === "signup-code") {
      const result = realMode ? await apiRequest("/auth/signup/verify", { method: "POST", body: JSON.stringify({ email: sentCodeEmail, code }) }) : { token: "preview", user: { email: sentCodeEmail, name: sentCodeName, role: "customer" } };
      loginMode = "signin";
      if (realMode) return finishSignIn(result);
      currentUser = { email: sentCodeEmail, name: sentCodeName, isAdmin: false };
      $("#login-dialog").close(); toast("Profile verified. (Preview only)"); return;
    }
    if (realMode) await apiRequest("/auth/reset/verify", { method: "POST", body: JSON.stringify({ email: sentCodeEmail, code, newPassword: $("#new-password").value }) });
    const resetEmail = sentCodeEmail;
    loginStep = "form";
    loginMode = "signin";
    setLoginMode("signin");
    $("#login-email").value = resetEmail;
    $("#login-password").value = "";
    $("#login-password").focus();
    setLoginSuccess(realMode
      ? "Password reset successfully. Sign in with your new password."
      : "Password reset successfully. (Preview only)");
    return;
  }
  if (loginMode === "signup") {
    sentCodeEmail = email; sentCodeName = $("#signup-name").value.trim();
    const tallySerial = $("#signup-serial").value.trim();
    if (realMode) await apiRequest("/auth/signup/start", { method: "POST", body: JSON.stringify({ email, name: sentCodeName, password, tallySerial }) });
    loginStep = "signup-code"; showCodeStep(`We sent a six-digit code to ${email}. Enter it to verify your account.`, "Verify your email", "Verify and create profile"); return;
  }
  if (loginMode === "reset") {
    sentCodeEmail = email;
    if (realMode) await apiRequest("/auth/reset/start", { method: "POST", body: JSON.stringify({ email }) });
    loginStep = "reset-code"; showCodeStep(`If an account exists, a reset code has been sent to ${email}.`, "Reset your password", "Save new password");
    $("#password-field").classList.add("hidden"); $("#new-password-field").classList.remove("hidden"); $("#new-password").required = true; return;
  }
  if (realMode) return finishSignIn(await apiRequest("/auth/login", { method: "POST", body: JSON.stringify({ email, password }) }));
  currentUser = { email, name: email.split("@")[0], isAdmin: false };
  $("#profile-email").textContent = email; $("#profile-name").textContent = currentUser.name; $("#login-dialog").close(); toast("Signed in. (Preview only)");
}

function showCodeStep(copy, title, buttonText) {
  $("#code-field").classList.remove("hidden"); $("#preview-code").classList.toggle("hidden", realMode);
  $("#login-email").disabled = true; $("#signup-name").disabled = true; $("#login-password").disabled = true;
  $("#login-code").required = true; $("#login-title").textContent = title; $("#login-copy").textContent = copy;
  $("#login-submit").innerHTML = `${buttonText} <span>→</span>`; $("#login-code").value = ""; $("#login-code").focus();
}

function renderConversation(messages) {
  if (!messages.length) {
    return `<div class="thread-empty">No comments yet. Add a comment below to continue this ticket.</div>`;
  }
  return `<div class="thread-list">${messages.map((message) => {
    const roleLabel = message.authorRole === "support" ? "TiSaKa Support" : "You";
    const roleClass = message.authorRole === "support" ? "thread-support" : "thread-customer";
    const name = message.authorName || roleLabel;
    return `<div class="thread-message ${roleClass}"><div class="thread-message-head"><strong>${escapeHtml(name)}</strong><span>${escapeHtml(message.authorRole === "support" ? "Support" : "Customer")}</span><small>${escapeHtml(displayUpdate(message))}</small></div><p>${escapeHtml(message.message)}</p></div>`;
  }).join("")}</div>`;
}

async function openTicket(id) {
  let ticket = tickets.find((item) => item.id === id);
  if (!ticket && !(realMode && currentUser)) return;
  let messages = [];
  if (realMode && currentUser) {
    try {
      const result = await apiRequest(`/tickets/${encodeURIComponent(id)}/messages`);
      messages = result.messages || [];
      if (result.ticket) {
        ticket = result.ticket;
        const index = tickets.findIndex((item) => item.id === id);
        if (index >= 0) tickets[index] = { ...tickets[index], ...ticket };
        else tickets.unshift(ticket);
      }
    } catch (error) {
      toast(error.message);
      return;
    }
  }
  if (!ticket) return;
  if (currentRole === "agent") await ensureEngineersLoaded();
  const resolved = isResolved(ticket);
  const categoryMeta = ticket.category ? `${escapeHtml(ticket.category)} · ` : "";
  const canUpdate = realMode && currentUser && (!resolved || currentRole !== "customer");
  const staffView = currentRole === "agent" || currentRole === "engineer";
  const unassigned = !String(ticket.assignee || "").trim();
  const mine = String(ticket.assignee || "").toLowerCase() === String(currentUser?.email || "").toLowerCase();
  const assigneeLabel = displayAssignee(ticket);
  const commentForm = canUpdate
    ? `<form class="reply-form" id="reply-form">
        <label class="field"><span>Add an update</span><textarea name="message" rows="3" ${staffView ? "" : "required"} placeholder="Share an update or ask a follow-up question…"></textarea></label>
        ${staffView ? `<label class="field"><span>Status</span><select id="ticket-status"><option value="">Keep current (${escapeHtml(ticket.status || "Open")})</option><option>Open</option><option>In Progress</option><option>Waiting on Customer</option><option>Resolved</option></select></label>
        ${currentRole === "agent" ? `<label class="field"><span>Assign support engineer</span><select id="ticket-assignee">${engineerOptionsHtml(ticket.assignee || "")}</select></label>` : ""}` : ""}
        <div class="update-ticket-actions">
          <button class="button button-primary" type="submit">Update ticket <span>→</span></button>
          ${staffView && (unassigned || (currentRole === "engineer" && !mine)) ? `<button class="button button-secondary" type="button" id="assign-to-me">Assign to me</button>` : ""}
        </div>
      </form>`
    : resolved
      ? `<div class="thread-empty">This ticket is resolved. Raise a new ticket if you need more help.</div>`
      : "";
  const detailBits = [
    ticket.firmName ? `Firm: ${escapeHtml(ticket.firmName)}` : "",
    ticket.serial ? `Serial: ${escapeHtml(ticket.serial)}` : "",
    assigneeLabel ? `Assigned to: ${escapeHtml(assigneeLabel)}` : "Unassigned",
  ].filter(Boolean).join(" · ");
  $("#detail-content").innerHTML = `<div class="section-kicker">TICKET ${escapeHtml(ticket.id)}</div><h2 class="detail-title">${escapeHtml(displayTicketSubject(ticket))}</h2><div class="detail-meta">${categoryMeta}Updated ${escapeHtml(displayUpdate(ticket))}${detailBits ? ` · ${detailBits}` : ""}</div><div style="margin-top:14px"><span class="status-pill ${statusClass(ticket.status)}">${escapeHtml(displayStatus(ticket.status))}</span></div><div class="detail-block"><strong>CONVERSATION</strong>${renderConversation(messages)}</div>${commentForm}`;
  $("#detail-dialog").showModal();
  $("#assign-to-me")?.addEventListener("click", async () => {
    try {
      const result = await apiRequest(`/tickets/${encodeURIComponent(id)}/assign-me`, { method: "POST", body: "{}" });
      const local = tickets.find((item) => item.id === id);
      if (local) {
        local.assignee = result.assignee || currentUser.email;
        local.assigneeName = result.assigneeName || currentUser.name || displayAssignee({ assignee: currentUser.email, assigneeName: currentUser.name });
      }
      await loadTickets();
      await openTicket(id);
      toast("Ticket assigned to you");
    } catch (error) {
      toast(error.message);
    }
  });
  $("#reply-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const formEl = event.currentTarget;
    const submit = formEl.querySelector('button[type="submit"]');
    const form = new FormData(formEl);
    const message = String(form.get("message") || "").trim();
    submit.disabled = true;
    try {
      if (staffView) {
        const payload = {};
        if (message) payload.message = message;
        const status = $("#ticket-status")?.value || "";
        if (status) payload.status = status;
        if (currentRole === "agent") {
          const select = $("#ticket-assignee");
          payload.assignee = select?.value.trim() || "";
          const selected = select?.selectedOptions?.[0];
          payload.assigneeName = selected && payload.assignee ? selected.textContent.trim() : "";
        }
        if (!payload.message && !payload.status && currentRole !== "agent") throw new Error("Add a comment or choose a status.");
        await apiRequest(`/tickets/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(payload) });
        toast("Ticket updated");
      } else {
        if (!message) throw new Error("A comment is required.");
        await apiRequest(`/tickets/${encodeURIComponent(id)}/messages`, { method: "POST", body: JSON.stringify({ message }) });
        toast("Update sent");
      }
      await loadTickets();
      await openTicket(id);
    } catch (error) {
      toast(error.message);
      submit.disabled = false;
    }
  });
}

function openLogin() {
  setLoginError();
  setLoginSuccess("");
  loginStep = "form";
  loginMode = "signin";
  $("#login-form").reset();
  $("#login-email").disabled = false; $("#login-password").required = true; $("#new-password").required = false;
  $("#signup-name-field").classList.add("hidden");
  $("#signup-serial-field").classList.add("hidden"); $("#signup-serial").required = false;
  $("#signup-name").required = false;
  $("#signup-name").disabled = false;
  $("#login-foot").innerHTML = 'New to TiSaKa? <button type="button" id="signup-toggle">Create an account</button> · <button type="button" id="reset-toggle">Forgot password?</button>';
  $("#signup-toggle").addEventListener("click", () => setLoginMode("signup"));
  $("#reset-toggle").addEventListener("click", () => setLoginMode("reset"));
  $("#login-title").textContent = "Sign in to your space";
  $("#login-copy").textContent = "Sign in with your email and password.";
  $("#login-submit").innerHTML = 'Sign in <span>→</span>';
  $("#code-field").classList.add("hidden");
  $("#new-password-field").classList.add("hidden"); $("#password-field").classList.remove("hidden");
  $("#preview-code").classList.add("hidden");
  $("#login-email").disabled = false; $("#signup-name").disabled = false; $("#login-password").disabled = false;
  $("#login-code").required = false;
  $("#login-dialog").showModal();
}

function setLoginMode(mode) {
  setLoginError();
  setLoginSuccess("");
  loginMode = mode;
  loginStep = "form";
  $("#signup-name-field").classList.toggle("hidden", mode !== "signup");
  $("#signup-name").required = mode === "signup";
  $("#signup-serial-field").classList.toggle("hidden", mode !== "signup");
  $("#signup-serial").required = mode === "signup";
  $("#login-title").textContent = mode === "signup" ? "Create your TiSaKa profile" : mode === "reset" ? "Reset your password" : "Sign in to your space";
  $("#login-copy").textContent = mode === "signup" ? "Create a password. We’ll verify your email with a six-digit code." : mode === "reset" ? "Enter your account email and we’ll send a reset code." : "Sign in with your email and password.";
  $("#password-field").classList.toggle("hidden", mode === "reset"); $("#new-password-field").classList.add("hidden");
  $("#login-password").required = mode !== "reset"; $("#login-password").disabled = false;
  $("#login-email").disabled = false; $("#code-field").classList.add("hidden"); $("#login-code").required = false;
  $("#new-password").required = false;
  $("#login-submit").innerHTML = mode === "signup" ? 'Send verification code <span>→</span>' : mode === "reset" ? 'Send reset code <span>→</span>' : 'Sign in <span>→</span>';
  $("#login-foot").innerHTML = mode === "signup" ? 'Already have an account? <button type="button" id="signup-toggle">Sign in</button>' : mode === "reset" ? 'Remembered it? <button type="button" id="signup-toggle">Sign in</button>' : 'New to TiSaKa? <button type="button" id="signup-toggle">Create an account</button> · <button type="button" id="reset-toggle">Forgot password?</button>';
  $("#signup-toggle").addEventListener("click", () => setLoginMode("signin"));
  if ($("#reset-toggle")) $("#reset-toggle").addEventListener("click", () => setLoginMode("reset"));
}

$("#role-select").addEventListener("change", (event) => setRole(event.target.value));
$("#sign-in-button").addEventListener("click", async () => {
  if (!currentUser) { openLogin(); return; }
  try {
    if (realMode) await apiRequest("/auth/logout", { method: "POST" });
    sessionStorage.removeItem("tisaka-session");
    stopTicketPolling();
    knownTicketIds = new Set();
    currentUser = null;
    tickets.splice(0, tickets.length);
    setTicketAreaVisible(!realMode);
    $("#sign-in-button").innerHTML = 'Sign in <span>↗</span>';
    $(".role-switch").classList.add("hidden");
    $("#ticket-email").value = "";
    $("#ticket-name").value = "";
    setRole("customer");
    $("#new-ticket").classList.remove("hidden");
    $("#customers-panel").classList.add("hidden");
    $("#engineers-panel").classList.add("hidden");
    const serialInput = $("#ticket-serial");
    if (serialInput) serialInput.readOnly = false;
    showPage("overview");
    toast("You’re signed out.");
  } catch (error) { toast(error.message); }
});
function openDialogAfterClose(dialog) {
  if (!dialog) return;
  const open = () => {
    try {
      if (!dialog.open) dialog.showModal();
    } catch {
      try {
        dialog.close();
        dialog.showModal();
      } catch {
        /* ignore */
      }
    }
  };
  // Closing one <dialog> and opening another in the same turn can fail in Chromium.
  requestAnimationFrame(() => setTimeout(open, 0));
}

function showTicketSuccess(ticketId) {
  $("#created-ticket-id").textContent = ticketId || "—";
  $("#copy-ticket-id").textContent = "Copy";
  openDialogAfterClose($("#ticket-success-dialog"));
}

function isServiceExpiredError(message) {
  return /service has expired|service is not active/i.test(String(message || ""));
}

function showServiceExpired(message) {
  $("#service-expired-message").textContent = message || "Your service has expired. Please contact TiSaKa support to renew before raising a ticket.";
  $("#ticket-dialog").close();
  openDialogAfterClose($("#service-expired-dialog"));
}

async function copyTicketId() {
  const ticketId = $("#created-ticket-id").textContent.trim();
  try {
    await navigator.clipboard.writeText(ticketId);
    $("#copy-ticket-id").textContent = "Copied";
    toast("Ticket number copied");
  } catch {
    toast("Could not copy automatically. Please copy the ticket number manually.");
  }
}

function openRaiseTicket() {
  if (isStaffUser(currentUser)) {
    toast("Support team accounts manage the queue and cannot raise tickets.");
    return;
  }
  $("#ticket-email").value = currentUser?.email || "";
  $("#ticket-name").value = currentUser?.name || "";
  const phoneInput = $('#ticket-form [name="phone"]');
  if (phoneInput && currentUser?.phone) phoneInput.value = currentUser.phone;
  const callbackInput = $('#ticket-form [name="callback"]');
  if (callbackInput && currentUser?.preferredCallback) callbackInput.value = currentUser.preferredCallback;
  const serialInput = $("#ticket-serial");
  if (currentUser?.tallySerialKey) {
    serialInput.value = currentUser.tallySerialKey;
    serialInput.readOnly = true;
    loadServicesForSerial(currentUser.tallySerialKey);
  } else {
    serialInput.readOnly = false;
    fillTicketCategories([]);
  }
  $("#ticket-dialog").showModal();
}
$("#new-ticket").addEventListener("click", openRaiseTicket);
$("#ticket-serial")?.addEventListener("input", (event) => {
  clearTimeout(serialLookupTimer);
  const value = event.target.value;
  serialLookupTimer = setTimeout(() => loadServicesForSerial(value), 350);
});
$("#copy-ticket-id").addEventListener("click", () => { copyTicketId().catch(() => {}); });
$("#ticket-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const formEl = event.currentTarget;
  const form = new FormData(formEl);
  if (realMode) {
    const payload = Object.fromEntries(form.entries());
    payload.notify = form.get("notify") === "on";
    if (currentUser) {
      payload.email = currentUser.email;
      payload.name = currentUser.name || payload.name;
    }
    try {
      const created = await apiRequest("/tickets", { method: "POST", body: JSON.stringify(payload) });
      // Keep a stable form reference — event.currentTarget is null after await.
      formEl.reset();
      $("#ticket-dialog").close();
      currentFilter = "all";
      $$(".filter-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.filter === "all"));
      // Show confirmation first so a ticket-list refresh failure cannot hide it.
      showTicketSuccess(created.ticketId);
      if (currentUser) {
        try {
          await loadTickets();
          showPage("tickets");
        } catch (refreshError) {
          toast(refreshError.message);
        }
      }
    } catch (error) {
      if (isServiceExpiredError(error.message)) showServiceExpired(error.message);
      else toast(error.message);
    }
    return;
  }
  const id = `TSK-${tickets.length + 1}-${new Date().getFullYear()}`;
  const description = String(form.get("description") || "").trim();
  const subject = String(form.get("subject") || "").trim() || description.replace(/\s+/g, " ").slice(0, 180);
  tickets.unshift({ id, subject, category: form.get("category"), updated: "Just now", status: "Open", description });
  formEl.reset();
  $("#ticket-dialog").close();
  currentFilter = "all";
  $$(".filter-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.filter === "all"));
  renderTickets();
  showTicketSuccess(id);
});

wirePasswordToggles();
$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = $("#login-submit");
  setLoginError();
  submit.disabled = true;
  try { await submitAuth(); }
  catch (error) { setLoginError(error.message || "Unable to complete this request. Please try again."); }
  finally { submit.disabled = false; }
});

$$('#firm-form [name="serviceCategories"]').forEach((input) => {
  input.addEventListener("change", syncFirmExpiryFields);
});
syncFirmExpiryFields();

$("#firm-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const submit = $("#save-firm");
  const message = $("#firm-form-message");
  const editKey = $("#firm-edit-key").value.trim();
  const serviceCategories = form.getAll("serviceCategories");
  const needed = firmExpiryRequirements(serviceCategories);
  if (!serviceCategories.length) {
    message.textContent = "Select at least one service category.";
    return;
  }
  if (needed.cloud && !form.get("expiresOnCloud")) {
    message.textContent = "Enter the Cloud services expiry date.";
    return;
  }
  if (needed.customization && !form.get("expiresOnCustomization")) {
    message.textContent = "Enter the Customisation services expiry date.";
    return;
  }
  if (needed.asc && !form.get("expiresOnOther")) {
    message.textContent = "Enter the ASC expiry date.";
    return;
  }
  const payload = {
    firmName: form.get("firmName"),
    serialNumber: form.get("serialNumber"),
    expiresOnCloud: form.get("expiresOnCloud") || "",
    expiresOnCustomization: form.get("expiresOnCustomization") || "",
    expiresOnOther: form.get("expiresOnOther") || "",
    tssExpiresOn: form.get("tssExpiresOn") || "",
    serviceCategories,
  };
  submit.disabled = true; message.textContent = "";
  try {
    if (editKey) {
      await adminApiRequest(`/firms/${encodeURIComponent(editKey)}`, { method: "PATCH", body: JSON.stringify(payload) });
      message.textContent = "Firm updated.";
    } else {
      await adminApiRequest("/firms", { method: "POST", body: JSON.stringify(payload) });
      message.textContent = "Firm added. Its users can now sign up with this serial number.";
    }
    resetFirmForm();
    await loadFirms();
  } catch (error) { message.textContent = error.message; }
  finally { submit.disabled = false; }
});
$("#cancel-firm-edit")?.addEventListener("click", () => resetFirmForm());
$("#refresh-firms").addEventListener("click", () => loadFirms().catch((error) => toast(error.message)));
$("#engineer-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const submit = $("#save-engineer");
  const message = $("#engineer-form-message");
  submit.disabled = true; message.textContent = "";
  try {
    await apiRequest("/engineers", {
      method: "POST",
      body: JSON.stringify({
        name: form.get("name"),
        email: form.get("email"),
        password: form.get("password"),
      }),
    });
    formElement.reset();
    message.textContent = "Support engineer account created.";
    await loadEngineers();
  } catch (error) { message.textContent = error.message; }
  finally { submit.disabled = false; }
});
$("#refresh-engineers")?.addEventListener("click", () => loadEngineers().catch((error) => toast(error.message)));


$("#view-all").addEventListener("click", () => { $("#ticket-panel").scrollIntoView({ behavior: "smooth" }); $("#crumb-current").textContent = "Tickets"; });
$("#footer-all").addEventListener("click", () => { $("#ticket-panel").scrollIntoView({ behavior: "smooth" }); $("#crumb-current").textContent = "Tickets"; });
$("#filter-tabs").addEventListener("click", (event) => {
  const button = event.target.closest("[data-filter]");
  if (!button) return;
  currentFilter = button.dataset.filter;
  $$(".filter-tab").forEach((tab) => tab.classList.toggle("active", tab === button));
  renderTickets();
});
function syncTicketSearchFromForm() {
  ticketSearch.ticketId = $("#search-ticket-id")?.value || "";
  ticketSearch.firm = $("#search-firm")?.value || "";
  ticketSearch.serial = $("#search-serial")?.value || "";
  ticketSearch.category = $("#search-category")?.value || "";
  ticketSearch.dateFrom = $("#search-date-from")?.value || "";
  ticketSearch.dateTo = $("#search-date-to")?.value || "";
  ticketSearch.assignee = $("#search-assignee")?.value || "";
  renderTickets();
}
$("#ticket-search")?.addEventListener("input", syncTicketSearchFromForm);
$("#ticket-search")?.addEventListener("change", syncTicketSearchFromForm);
$("#ticket-search")?.addEventListener("submit", (event) => event.preventDefault());
$("#clear-ticket-search")?.addEventListener("click", () => {
  $("#ticket-search")?.reset();
  syncTicketSearchFromForm();
});
$$('[data-page]').forEach((button) => button.addEventListener("click", () => {
  if ((button.dataset.page === "customers" || button.dataset.page === "engineers") && !currentUser?.isAdmin) return;
  showPage(button.dataset.page);
  setSidebarOpen(false);
}));
$$("[data-close]").forEach((button) => button.addEventListener("click", () => $("#" + button.dataset.close).close()));
$("#open-new-ticket-alert")?.addEventListener("click", () => {
  const ticketId = latestAlertTicketId;
  $("#new-ticket-alert-dialog")?.close();
  if (!ticketId) return;
  showPage("tickets");
  openTicket(ticketId).catch((error) => toast(error.message));
});
$("#mobile-menu").addEventListener("click", () => setSidebarOpen(!$("#sidebar").classList.contains("open")));
$("#sidebar-close").addEventListener("click", () => setSidebarOpen(false));
$("#sidebar-backdrop").addEventListener("click", () => setSidebarOpen(false));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && $("#sidebar").classList.contains("open")) setSidebarOpen(false);
});
$("#profile-button").addEventListener("click", openProfileDialog);
$(".top-avatar")?.addEventListener("click", openProfileDialog);
$("#profile-form")?.addEventListener("submit", (event) => { saveProfileDetails(event).catch(() => {}); });
$("#password-form")?.addEventListener("submit", (event) => { saveProfilePassword(event).catch(() => {}); });
async function initializePortal() {
  try {
    if (!realMode) { setTicketAreaVisible(true); setRole("customer"); return; }
    tickets.splice(0, tickets.length);
    setTicketAreaVisible(false);
    $(".preview-badge").classList.add("hidden");
    $(".role-switch").classList.add("hidden");
    $("#sign-in-button").innerHTML = 'Sign in <span>↗</span>';
    $("#profile-name").textContent = "Guest";
    $("#profile-email").textContent = "Not signed in";
    $("#page-title").textContent = "Welcome to TiSaKa support";
    $("#page-subtitle").textContent = "Raise a ticket without signing in, or sign in to track and reply on your requests.";
    renderTickets();
    syncHomeLayout("overview");
    const token = sessionStorage.getItem("tisaka-session");
    if (token) {
      try {
        const result = await apiRequest("/auth/me");
        applySignedInUser(result.user);
        await loadTickets();
        if (!isStaffUser(currentUser)) await loadCustomerFirm();
        else startTicketPolling();
        if (!currentUser.isAdmin) showPage("tickets");
        else showPage("overview");
      } catch { sessionStorage.removeItem("tisaka-session"); currentUser = null; stopTicketPolling(); syncHomeLayout("overview"); }
    }
  } finally {
    document.body.classList.remove("auth-pending");
    document.body.removeAttribute("aria-busy");
    $("#portal-loader").classList.add("hidden");
  }
}

initializePortal();
