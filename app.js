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
const ticketSearch = { ticketId: "", firm: "", serial: "", category: "", dateFrom: "", dateTo: "", assignee: "" };
const allCategories = ["Add-on", "Cloud", "Customization", "GST", "Accounting", "Inventory", "Payroll"];

function toast(message) {
  const node = $("#toast");
  node.textContent = message;
  node.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.remove("show"), 2800);
}

function setLoginError(message = "") {
  const error = $("#login-error");
  error.textContent = message;
  error.classList.toggle("hidden", !message);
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

function setTicketCategories() {
  const select = $("#ticket-category");
  const selected = select.value;
  const allowed = currentUser && !currentUser.isAdmin && Array.isArray(currentUser.serviceCategories)
    ? currentUser.serviceCategories : allCategories;
  select.innerHTML = '<option value="" disabled>Select a category</option>' + allowed.map((item) => `<option>${escapeHtml(item)}</option>`).join("");
  if (allowed.includes(selected)) select.value = selected;
  else select.value = "";
  select.disabled = allowed.length === 0;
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
  const expiresOn = firm.expiresOn;
  if (expiresOn) {
    const expiry = new Date(`${expiresOn}T23:59:59`);
    if (!Number.isNaN(expiry.getTime()) && expiry.getTime() < Date.now()) return "expired";
  }
  return firm.status || "active";
}

async function loadFirms() {
  const { firms = [] } = await adminApiRequest("/firms");
  $("#firm-count").textContent = String(firms.length).padStart(2, "0");
  $("#firm-rows").innerHTML = firms.map((firm) => {
    const status = firmStatusLabel(firm);
    const statusClassName = status === "expired" ? "status-pending" : "status-closed";
    return `<tr><td class="ticket-subject">${escapeHtml(firm.firmName)}</td><td>${escapeHtml(firm.serialNumber)}</td><td>${(firm.serviceCategories || []).map(escapeHtml).join(", ")}</td><td>${formatExpiry(firm.expiresOn)}</td><td><span class="status-pill ${statusClassName}">${escapeHtml(status)}</span></td></tr>`;
  }).join("");
  $("#firms-empty").classList.toggle("hidden", firms.length > 0);
  $(".customer-admin .ticket-table-wrap").classList.toggle("hidden", firms.length === 0);
}

function showPage(page) {
  const overviewParts = ["#hero-banner", "#stats-grid", "#ticket-panel", "#quick-help", ".page-footer"];
  overviewParts.forEach((selector) => $(selector).classList.toggle("hidden", page === "customers" || (page === "tickets" && selector !== "#ticket-panel")));
  $("#customers-panel").classList.toggle("hidden", page !== "customers");
  $("#welcome-eyebrow").textContent = page === "customers" ? "SUPPORT TEAM WORKSPACE" : currentRole === "agent" ? "SUPPORT TEAM WORKSPACE" : "CUSTOMER SPACE";
  $("#page-title").innerHTML = page === "customers" ? 'Customer firms <span class="wave">✳</span>' : currentRole === "agent" ? `Good ${greetingForCurrentTime()}, TiSaKa support team <span class="wave">✳</span>` : `Good ${greetingForCurrentTime()}, ${escapeHtml(currentUser?.name?.split(/\s+/)[0] || "there")} <span class="wave">✳</span>`;
  $("#page-subtitle").textContent = page === "customers" ? "Register each firm’s serial number, services, and expiry before users sign up." : page === "tickets" ? "Review your support requests and their latest updates." : currentRole === "agent" ? "Here’s what needs your attention across the support queue." : currentUser ? "Your support, all in one place. What can we help you with today?" : "Raise a ticket without signing in, or sign in to see your requests.";
  $("#crumb-current").textContent = page === "customers" ? "Customers" : page === "tickets" ? "Tickets" : "Overview";
  $$('[data-page]').forEach((item) => item.classList.toggle("active", item.dataset.page === page));
  if (page === "customers") loadFirms().catch((error) => toast(error.message));
  if (page === "tickets") $("#ticket-panel").scrollIntoView({ behavior: "smooth" });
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
  if (assigneeQuery && !String(ticket.assignee || "").toLowerCase().includes(assigneeQuery)) return false;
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

function renderTickets() {
  const body = $("#ticket-rows");
  $("#search-assignee-field")?.classList.toggle("hidden", currentRole !== "agent");
  const filtered = tickets.filter((ticket) => {
    const byStatus = currentFilter === "all" || (currentFilter === "closed" ? isResolved(ticket) : !isResolved(ticket));
    return byStatus && ticketMatchesSearch(ticket);
  });
  $("#ticket-total").textContent = String(filtered.length).padStart(2, "0");
  $("#nav-count").textContent = tickets.filter((ticket) => !isResolved(ticket)).length;
  $("#open-stat").textContent = String(tickets.filter((ticket) => !isResolved(ticket)).length).padStart(2, "0");
  const resolvedCount = tickets.filter(currentRole === "agent" ? isResolvedToday : isResolvedThisMonth).length;
  $("#resolved-stat").textContent = String(resolvedCount).padStart(2, "0");
  $("#total-stat").textContent = String(tickets.length).padStart(2, "0");
  $("#empty-state").classList.toggle("hidden", filtered.length > 0);
  $(".ticket-table-wrap").classList.toggle("hidden", filtered.length === 0);
  body.innerHTML = filtered.map((ticket) => {
    const metaBits = [ticket.firmName, ticket.serial].filter(Boolean).map(escapeHtml);
    const meta = metaBits.length ? metaBits.join(" · ") : "—";
    const assignee = currentRole === "agent" && ticket.assignee ? `<span class="ticket-category">Assigned: ${escapeHtml(ticket.assignee)}</span>` : "";
    return `<tr data-ticket="${ticket.id}">
    <td class="ticket-id">${escapeHtml(ticket.id)}</td>
    <td class="ticket-subject">${escapeHtml(ticket.subject)}${ticket.category ? `<span class="ticket-category">${escapeHtml(ticket.category)}</span>` : ""}${assignee}</td>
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
    toast("Support team access is required");
    role = "customer";
  }
  currentRole = role;
  $("#customers-nav").classList.toggle("hidden", !currentUser?.isAdmin);
  $("#new-ticket").classList.toggle("hidden", Boolean(currentUser?.isAdmin));
  if (currentUser?.isAdmin) $("#ticket-dialog").close();
  document.body.classList.toggle("role-agent", role === "agent");
  $("#welcome-eyebrow").textContent = role === "agent" ? "SUPPORT TEAM WORKSPACE" : "CUSTOMER SPACE";
  const firstName = currentUser?.name?.split(/\s+/)[0] || currentUser?.email?.split("@")[0] || "there";
  const greeting = greetingForCurrentTime();
  $("#page-title").innerHTML = role === "agent" ? `Good ${greeting}, TiSaKa support team <span class="wave">✳</span>` : currentUser ? `Good ${greeting}, ${escapeHtml(firstName)} <span class="wave">✳</span>` : 'Welcome to TiSaKa support <span class="wave">✳</span>';
  $("#page-subtitle").textContent = role === "agent" ? "Here’s what needs your attention across the support queue." : currentUser ? "View your tickets, read comments, and add updates anytime." : "Raise a ticket without signing in, or sign in to track and reply on your requests.";
  $("#profile-name").textContent = role === "agent" ? "TiSaKa Support" : currentUser?.name || "Guest";
  $("#profile-email").textContent = role === "agent" ? "support team" : currentUser?.email || "Not signed in";
  const initials = role === "agent" ? "TS" : userInitials(currentUser);
  const avatarContent = initials || '<svg class="user-glyph" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"></circle><path d="M4 21a8 8 0 0 1 16 0z"></path></svg>';
  $(".avatar-user").innerHTML = avatarContent;
  $(".top-avatar").innerHTML = avatarContent;
  $("#hero-banner").classList.toggle("hidden", role === "agent");
  $("#stats-grid .stat-card:nth-child(1) .stat-top span:first-child").textContent = role === "agent" ? "Needs attention" : "Open tickets";
  $("#stats-grid .stat-card:nth-child(2) .stat-top span:first-child").textContent = role === "agent" ? "Resolved today" : "Resolved this month";
  $("#ticket-heading").childNodes[0].textContent = role === "agent" ? "Team queue " : "Recent tickets ";
  $("#crumb-current").textContent = role === "agent" ? "Team queue" : "Overview";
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

async function loadTickets() {
  if (!realMode || !currentUser) return;
  const result = await apiRequest("/tickets");
  tickets.splice(0, tickets.length, ...(result.tickets || []));
  renderTickets();
}

async function finishSignIn(payload) {
  sessionStorage.setItem("tisaka-session", payload.token);
  currentUser = { ...payload.user, isAdmin: payload.user.role === "admin" };
  setTicketAreaVisible(true);
  $("#sign-in-button").textContent = "Sign out";
  $(".preview-badge").classList.add("hidden");
  $(".role-switch").classList.toggle("hidden", !currentUser.isAdmin);
  $("#role-select").value = currentUser.isAdmin ? "agent" : "customer";
  $("#ticket-email").value = currentUser.email;
  $("#ticket-name").value = currentUser.name;
  if (currentUser.tallySerialKey) {
    const serialInput = $('#ticket-form [name="serial"]');
    if (serialInput) serialInput.value = currentUser.tallySerialKey;
  }
  setTicketCategories();
  setRole(currentUser.isAdmin ? "agent" : "customer");
  try { await loadTickets(); } catch (error) { toast(error.message); }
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
    loginStep = "form"; loginMode = "signin"; setLoginMode("signin");
    toast(realMode ? "Password reset. Sign in with your new password." : "Password reset. (Preview only)");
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
  const resolved = isResolved(ticket);
  const categoryMeta = ticket.category ? `${escapeHtml(ticket.category)} · ` : "";
  const commentForm = realMode && currentUser && !resolved
    ? `<form class="reply-form" id="reply-form"><label class="field"><span>Add a comment</span><textarea name="message" rows="3" required placeholder="Share an update or ask a follow-up question…"></textarea></label><button class="button button-primary" type="submit">Post comment <span>→</span></button></form>`
    : resolved
      ? `<div class="thread-empty">This ticket is resolved. Raise a new ticket if you need more help.</div>`
      : "";
  const detailBits = [
    ticket.firmName ? `Firm: ${escapeHtml(ticket.firmName)}` : "",
    ticket.serial ? `Serial: ${escapeHtml(ticket.serial)}` : "",
    ticket.assignee ? `Assignee: ${escapeHtml(ticket.assignee)}` : "",
  ].filter(Boolean).join(" · ");
  const agentActions = currentRole === "agent"
    ? `<div class="agent-controls"><label class="field"><span>Assignee email</span><input id="ticket-assignee" value="${escapeHtml(ticket.assignee || "")}" placeholder="agent@company.com" /></label><div class="modal-actions status-actions"><button class="button button-secondary" data-status="Open" type="button">Open</button><button class="button button-secondary" data-status="In Progress" type="button">In Progress</button><button class="button button-secondary" data-status="Waiting on Customer" type="button">Waiting on customer</button><button class="button button-primary" data-status="Resolved" type="button">Mark resolved ✓</button></div><button class="button button-secondary" id="save-assignee" type="button">Save assignee</button></div>`
    : "";
  $("#detail-content").innerHTML = `<div class="section-kicker">TICKET ${escapeHtml(ticket.id)}</div><h2 class="detail-title">${escapeHtml(ticket.subject)}</h2><div class="detail-meta">${categoryMeta}Updated ${escapeHtml(displayUpdate(ticket))}${detailBits ? ` · ${detailBits}` : ""}</div><div style="margin-top:14px"><span class="status-pill ${statusClass(ticket.status)}">${escapeHtml(displayStatus(ticket.status))}</span></div><div class="detail-block"><strong>CONVERSATION</strong>${renderConversation(messages)}</div>${commentForm}${agentActions}`;
  $("#detail-dialog").showModal();
  $$("[data-status]").forEach((button) => button.addEventListener("click", () => {
    const assignee = $("#ticket-assignee")?.value.trim() || "";
    updateTicket(id, button.dataset.status, assignee);
  }));
  $("#save-assignee")?.addEventListener("click", () => {
    const assignee = $("#ticket-assignee")?.value.trim() || "";
    updateTicket(id, "", assignee, true);
  });
  $("#reply-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector('button[type="submit"]');
    const form = new FormData(event.currentTarget);
    submit.disabled = true;
    try {
      const result = await apiRequest(`/tickets/${encodeURIComponent(id)}/messages`, { method: "POST", body: JSON.stringify({ message: form.get("message") }) });
      const local = tickets.find((item) => item.id === id);
      if (local) {
        local.status = result.status || local.status;
        local.updated = "Just now";
        local.updatedAt = result.createdAt || local.updatedAt;
      }
      await openTicket(id);
      if (realMode) await loadTickets();
      toast(currentRole === "agent" ? "Reply sent to customer" : "Comment added");
    } catch (error) {
      toast(error.message);
      submit.disabled = false;
    }
  });
}

async function updateTicket(id, status, assignee = "", assigneeOnly = false) {
  const ticket = tickets.find((item) => item.id === id);
  if (!ticket) return;
  const payload = {};
  if (!assigneeOnly && status) payload.status = status;
  if (assigneeOnly || assignee !== undefined) payload.assignee = assignee;
  if (realMode) {
    try { await apiRequest(`/tickets/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(payload) }); }
    catch (error) { toast(error.message); return; }
  }
  if (payload.status) ticket.status = payload.status;
  if ("assignee" in payload) ticket.assignee = payload.assignee;
  ticket.updated = "Just now";
  $("#detail-dialog").close();
  if (realMode) await loadTickets();
  renderTickets();
  toast(assigneeOnly ? `Assignee updated for ${id}` : `Ticket ${id} updated`);
}

function openLogin() {
  setLoginError();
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
    $("#hero-banner").classList.remove("hidden");
    $("#quick-help").classList.remove("hidden");
    $(".page-footer").classList.remove("hidden");
    $$('[data-page]').forEach((item) => item.classList.toggle("active", item.dataset.page === "overview"));
    $("#page-title").innerHTML = 'Welcome to TiSaKa support <span class="wave">✳</span>';
    $("#page-subtitle").textContent = "Raise a ticket without signing in, or sign in to track and reply on your requests.";
    toast("You’re signed out.");
  } catch (error) { toast(error.message); }
});
function showTicketSuccess(ticketId) {
  $("#created-ticket-id").textContent = ticketId;
  $("#copy-ticket-id").textContent = "Copy";
  $("#ticket-success-dialog").showModal();
}

function isServiceExpiredError(message) {
  return /service has expired|service is not active/i.test(String(message || ""));
}

function showServiceExpired(message) {
  $("#service-expired-message").textContent = message || "Your service has expired. Please contact TiSaKa support to renew before raising a ticket.";
  $("#ticket-dialog").close();
  $("#service-expired-dialog").showModal();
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

$("#new-ticket").addEventListener("click", () => {
  if (currentUser?.isAdmin) {
    toast("Support team accounts manage the queue and cannot raise tickets.");
    return;
  }
  $("#ticket-email").value = currentUser?.email || "";
  $("#ticket-name").value = currentUser?.name || "";
  if (currentUser?.tallySerialKey) $('#ticket-form [name="serial"]').value = currentUser.tallySerialKey;
  $("#ticket-dialog").showModal();
});
$("#copy-ticket-id").addEventListener("click", () => { copyTicketId().catch(() => {}); });
$("#ticket-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  if (realMode) {
    const payload = Object.fromEntries(form.entries());
    payload.notify = form.get("notify") === "on";
    if (currentUser) {
      payload.email = currentUser.email;
      payload.name = currentUser.name || payload.name;
    }
    try {
      const created = await apiRequest("/tickets", { method: "POST", body: JSON.stringify(payload) });
      event.currentTarget.reset();
      $("#ticket-dialog").close();
      currentFilter = "all";
      $$(".filter-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.filter === "all"));
      if (currentUser) {
        await loadTickets();
        showPage("tickets");
      }
      showTicketSuccess(created.ticketId);
    } catch (error) {
      if (isServiceExpiredError(error.message)) showServiceExpired(error.message);
      else toast(error.message);
    }
    return;
  }
  const id = `TSK-${tickets.length + 1}-${new Date().getFullYear()}`;
  tickets.unshift({ id, subject: form.get("subject"), category: form.get("category"), updated: "Just now", status: "Open", description: form.get("description") });
  event.currentTarget.reset();
  $("#ticket-dialog").close();
  currentFilter = "all";
  $$(".filter-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.filter === "all"));
  renderTickets();
  showTicketSuccess(id);
});

$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = $("#login-submit");
  setLoginError();
  submit.disabled = true;
  try { await submitAuth(); }
  catch (error) { setLoginError(error.message || "Unable to complete this request. Please try again."); }
  finally { submit.disabled = false; }
});

$("#firm-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const submit = $("#save-firm");
  const message = $("#firm-form-message");
  submit.disabled = true; message.textContent = "";
  try {
    await adminApiRequest("/firms", { method: "POST", body: JSON.stringify({ firmName: form.get("firmName"), serialNumber: form.get("serialNumber"), expiresOn: form.get("expiresOn"), serviceCategories: form.getAll("serviceCategories") }) });
    formElement.reset();
    message.textContent = "Firm added. Its users can now sign up with this serial number until the expiry date.";
    await loadFirms();
  } catch (error) { message.textContent = error.message; }
  finally { submit.disabled = false; }
});
$("#refresh-firms").addEventListener("click", () => loadFirms().catch((error) => toast(error.message)));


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
$$('[data-page-link]').forEach((button) => button.addEventListener("click", () => {
  $("#crumb-current").textContent = "Help centre";
  toast("Help guides are coming soon");
}));
$$('[data-page]').forEach((button) => button.addEventListener("click", () => {
  if (button.dataset.page === "help") { toast("Help guides are coming soon"); return; }
  if (button.dataset.page === "customers" && !currentUser?.isAdmin) return;
  showPage(button.dataset.page);
  setSidebarOpen(false);
}));
$$("[data-close]").forEach((button) => button.addEventListener("click", () => $("#" + button.dataset.close).close()));
$("#mobile-menu").addEventListener("click", () => setSidebarOpen(!$("#sidebar").classList.contains("open")));
$("#sidebar-close").addEventListener("click", () => setSidebarOpen(false));
$("#sidebar-backdrop").addEventListener("click", () => setSidebarOpen(false));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && $("#sidebar").classList.contains("open")) setSidebarOpen(false);
});
$("#profile-button").addEventListener("click", () => toast("Profile settings will be available after sign-in is connected"));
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
    $("#page-title").innerHTML = 'Welcome to TiSaKa support <span class="wave">✳</span>';
    $("#page-subtitle").textContent = "Raise a ticket without signing in, or sign in to track and reply on your requests.";
    renderTickets();
    const token = sessionStorage.getItem("tisaka-session");
    if (token) {
      try {
        const result = await apiRequest("/auth/me"); currentUser = result.user;
        currentUser.isAdmin = currentUser.role === "admin";
        setTicketCategories();
        setTicketAreaVisible(true);
        $("#sign-in-button").textContent = "Sign out";
        $(".role-switch").classList.toggle("hidden", !currentUser.isAdmin);
        $("#role-select").value = currentUser.isAdmin ? "agent" : "customer";
        setRole(currentUser.isAdmin ? "agent" : "customer");
        await loadTickets();
        if (!currentUser.isAdmin) showPage("tickets");
      } catch { sessionStorage.removeItem("tisaka-session"); currentUser = null; }
    }
  } finally {
    document.body.classList.remove("auth-pending");
    document.body.removeAttribute("aria-busy");
    $("#portal-loader").classList.add("hidden");
  }
}

initializePortal();
