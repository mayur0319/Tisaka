import appConfig from "./app-config.js";

const realMode = appConfig.mode === "aws" && Boolean(appConfig.apiUrl);

const initialTickets = [
  { id: "TSK-1048", subject: "Unable to sync company data", company: "Acme Textiles", updated: "Today, 10:42 am", status: "In progress", kind: "open", detail: "Company data is not syncing after the latest update. The sync process stops at 74% and then shows a connection timeout." },
  { id: "TSK-1039", subject: "Help with GST report setup", company: "Northstar Traders", updated: "Yesterday, 4:18 pm", status: "Waiting on you", kind: "pending", detail: "We sent a couple of questions about your report configuration. Reply to this ticket whenever you’re ready and we’ll continue." },
  { id: "TSK-1012", subject: "Add a user to our account", company: "Acme Textiles", updated: "Nov 19, 2026", status: "Resolved", kind: "closed", detail: "The new user has been added to your account. Let us know if you need help with anything else." },
];
const tickets = [...initialTickets];
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
let currentRole = "customer";
let currentFilter = "all";
let loginStep = "form";
let loginMode = "signin";
let sentCodeEmail = "";
let sentCodeName = "";
let currentUser = null;

function toast(message) {
  const node = $("#toast");
  node.textContent = message;
  node.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.remove("show"), 2800);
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

function statusClass(status) {
  const normalized = String(status || "").toLowerCase();
  if (normalized === "resolved") return "status-closed";
  if (normalized.includes("waiting")) return "status-pending";
  return "status-open";
}

function isResolved(ticket) { return String(ticket.status || "").toLowerCase() === "resolved"; }
function displayUpdate(ticket) {
  if (ticket.updated) return ticket.updated;
  const date = new Date(ticket.updatedAt || ticket.createdAt);
  return Number.isNaN(date.getTime()) ? "Recently" : date.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
}
function displayStatus(status) {
  if (currentRole === "customer" && status === "Waiting on Customer") return "Waiting on your reply";
  return status;
}

function renderTickets() {
  const body = $("#ticket-rows");
  const filtered = tickets.filter((ticket) => currentFilter === "all" || (currentFilter === "closed" ? isResolved(ticket) : !isResolved(ticket)));
  $("#ticket-total").textContent = String(filtered.length).padStart(2, "0");
  $("#nav-count").textContent = tickets.filter((ticket) => !isResolved(ticket)).length;
  $("#open-stat").textContent = String(tickets.filter((ticket) => !isResolved(ticket)).length).padStart(2, "0");
  $("#empty-state").classList.toggle("hidden", filtered.length > 0);
  $(".ticket-table-wrap").classList.toggle("hidden", filtered.length === 0);
  body.innerHTML = filtered.map((ticket) => `<tr data-ticket="${ticket.id}">
    <td class="ticket-id">${ticket.id}</td>
    <td class="ticket-subject">${escapeHtml(ticket.subject)}<span class="ticket-company">${escapeHtml(ticket.company)}</span></td>
    <td>${escapeHtml(displayUpdate(ticket))}</td>
    <td><span class="status-pill ${statusClass(ticket.status)}">${escapeHtml(displayStatus(ticket.status))}</span></td>
    <td class="row-arrow">›</td>
  </tr>`).join("");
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
  document.body.classList.toggle("role-agent", role === "agent");
  $("#welcome-eyebrow").textContent = role === "agent" ? "SUPPORT TEAM WORKSPACE" : "CUSTOMER SPACE";
  const firstName = currentUser?.name?.split(/\s+/)[0] || currentUser?.email?.split("@")[0] || "there";
  $("#page-title").innerHTML = role === "agent" ? 'Good morning, support team <span class="wave">✳</span>' : `Good morning, ${escapeHtml(realMode ? firstName : "Priya")} <span class="wave">✳</span>`;
  $("#page-subtitle").textContent = role === "agent" ? "Here’s what needs your attention across the support queue." : "Your support, all in one place. What can we help you with today?";
  $("#profile-name").textContent = role === "agent" ? "TISAKA Support" : realMode ? (currentUser?.name || "Guest") : "Priya Shah";
  $("#profile-email").textContent = role === "agent" ? "support team" : realMode ? (currentUser?.email || "Not signed in") : "priya@acme.in";
  $(".avatar-user").textContent = role === "agent" ? "TS" : "PS";
  $(".top-avatar").textContent = role === "agent" ? "TS" : "PS";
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
  currentUser = { email: payload.user.email, name: payload.user.name, isAdmin: payload.user.role === "admin" };
  setTicketAreaVisible(true);
  $("#sign-in-button").textContent = "Sign out";
  $(".preview-badge").classList.add("hidden");
  $(".role-switch").classList.toggle("hidden", !currentUser.isAdmin);
  $("#role-select").value = currentUser.isAdmin ? "agent" : "customer";
  $("#ticket-email").value = currentUser.email;
  $("#ticket-name").value = currentUser.name;
  setRole(currentUser.isAdmin ? "agent" : "customer");
  try { await loadTickets(); } catch (error) { toast(error.message); }
  $("#login-dialog").close();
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
    if (realMode) await apiRequest("/auth/signup/start", { method: "POST", body: JSON.stringify({ email, name: sentCodeName, password }) });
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

async function openTicket(id) {
  const ticket = tickets.find((item) => item.id === id);
  if (!ticket) return;
  let messages = [];
  if (realMode && currentUser) {
    try { messages = (await apiRequest(`/tickets/${encodeURIComponent(id)}/messages`)).messages || []; }
    catch (error) { toast(error.message); return; }
  }
  const initialMessage = ticket.description || ticket.detail || "Our support team will review your request and follow up by email.";
  const thread = messages.map((message) => `<div class="thread-message"><strong>${escapeHtml(message.authorName || (message.authorRole === "support" ? "TISAKA Support" : "Customer"))}</strong><small>${escapeHtml(displayUpdate(message))}</small><p>${escapeHtml(message.message)}</p></div>`).join("");
  $("#detail-content").innerHTML = `<div class="section-kicker">TICKET ${escapeHtml(ticket.id)}</div><h2 class="detail-title">${escapeHtml(ticket.subject)}</h2><div class="detail-meta">${escapeHtml(ticket.company)} · Updated ${escapeHtml(displayUpdate(ticket))}</div><div style="margin-top:14px"><span class="status-pill ${statusClass(ticket.status)}">${escapeHtml(ticket.status)}</span></div><div class="detail-block"><strong>YOUR REQUEST</strong>${escapeHtml(initialMessage)}</div>${thread ? `<div class="thread-list">${thread}</div>` : ""}${realMode && currentUser ? `<form class="reply-form" id="reply-form"><label class="field"><span>Reply to this ticket</span><textarea name="message" rows="3" required placeholder="Write a reply…"></textarea></label><button class="button button-primary" type="submit">Send reply <span>→</span></button></form>` : ""}${currentRole === "agent" ? `<div class="modal-actions"><button class="button button-secondary" id="mark-pending">Waiting on customer</button><button class="button button-primary" id="mark-resolved">Mark resolved ✓</button></div>` : ""}`;
  $("#detail-dialog").showModal();
  const resolve = $("#mark-resolved");
  const pending = $("#mark-pending");
  if (resolve) resolve.addEventListener("click", () => updateTicket(id, "Resolved"));
  if (pending) pending.addEventListener("click", () => updateTicket(id, "Waiting on Customer"));
  $("#reply-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await apiRequest(`/tickets/${encodeURIComponent(id)}/messages`, { method: "POST", body: JSON.stringify({ message: form.get("message") }) });
      $("#detail-dialog").close();
      await openTicket(id);
      toast("Reply sent");
    } catch (error) { toast(error.message); }
  });
}

async function updateTicket(id, status) {
  const ticket = tickets.find((item) => item.id === id);
  if (!ticket) return;
  if (realMode) {
    try { await apiRequest(`/tickets/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ status }) }); }
    catch (error) { toast(error.message); return; }
  }
  ticket.status = status;
  ticket.kind = status === "Resolved" ? "closed" : "open";
  ticket.updated = "Just now";
  $("#detail-dialog").close();
  if (realMode) await loadTickets();
  renderTickets();
  toast(`Ticket ${id} updated`);
}

function openLogin() {
  loginStep = "form";
  loginMode = "signin";
  $("#login-form").reset();
  $("#login-email").disabled = false; $("#login-password").required = true; $("#new-password").required = false;
  $("#signup-name-field").classList.add("hidden");
  $("#signup-name").required = false;
  $("#signup-name").disabled = false;
  $("#login-foot").innerHTML = 'New to TISAKA? <button type="button" id="signup-toggle">Create an account</button> · <button type="button" id="reset-toggle">Forgot password?</button>';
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
  loginMode = mode;
  loginStep = "form";
  $("#signup-name-field").classList.toggle("hidden", mode !== "signup");
  $("#signup-name").required = mode === "signup";
  $("#login-title").textContent = mode === "signup" ? "Create your TISAKA profile" : mode === "reset" ? "Reset your password" : "Sign in to your space";
  $("#login-copy").textContent = mode === "signup" ? "Create a password. We’ll verify your email with a six-digit code." : mode === "reset" ? "Enter your account email and we’ll send a reset code." : "Sign in with your email and password.";
  $("#password-field").classList.toggle("hidden", mode === "reset"); $("#new-password-field").classList.add("hidden");
  $("#login-password").required = mode !== "reset"; $("#login-password").disabled = false;
  $("#login-email").disabled = false; $("#code-field").classList.add("hidden"); $("#login-code").required = false;
  $("#new-password").required = false;
  $("#login-submit").innerHTML = mode === "signup" ? 'Send verification code <span>→</span>' : mode === "reset" ? 'Send reset code <span>→</span>' : 'Sign in <span>→</span>';
  $("#login-foot").innerHTML = mode === "signup" ? 'Already have an account? <button type="button" id="signup-toggle">Sign in</button>' : mode === "reset" ? 'Remembered it? <button type="button" id="signup-toggle">Sign in</button>' : 'New to TISAKA? <button type="button" id="signup-toggle">Create an account</button> · <button type="button" id="reset-toggle">Forgot password?</button>';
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
    if (!realMode) tickets.push(...initialTickets);
    setTicketAreaVisible(!realMode);
    $("#sign-in-button").innerHTML = 'Sign in <span>↗</span>';
    $(".role-switch").classList.add("hidden");
    $("#ticket-email").value = "";
    $("#ticket-name").value = "";
    setRole("customer");
    $("#page-title").innerHTML = 'Welcome to TISAKA support <span class="wave">✳</span>';
    $("#page-subtitle").textContent = "Raise a ticket without signing in, or sign in to see your requests.";
    toast("You’re signed out.");
  } catch (error) { toast(error.message); }
});
$("#new-ticket").addEventListener("click", () => $("#ticket-dialog").showModal());
$("#hero-ticket").addEventListener("click", () => $("#ticket-dialog").showModal());
$("#quick-new").addEventListener("click", () => $("#ticket-dialog").showModal());
$("#empty-create").addEventListener("click", () => $("#ticket-dialog").showModal());
$("#ticket-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  if (realMode) {
    const payload = Object.fromEntries(form.entries());
    payload.notify = form.get("notify") === "on";
    try {
      const created = await apiRequest("/tickets", { method: "POST", body: JSON.stringify(payload) });
      event.currentTarget.reset();
      $("#ticket-dialog").close();
      currentFilter = "all";
      $$(".filter-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.filter === "all"));
      if (currentUser) await loadTickets();
      toast(`Ticket ${created.ticketId} submitted${currentUser ? "." : ". Save this reference; guest tracking is not available."}`);
    } catch (error) { toast(error.message); }
    return;
  }
  const id = `TSK-${1050 + tickets.length}`;
  tickets.unshift({ id, subject: form.get("subject"), company: form.get("company"), updated: "Just now", status: "In Progress", kind: "open", detail: form.get("description") });
  event.currentTarget.reset();
  $("#ticket-dialog").close();
  currentFilter = "all";
  $$(".filter-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.filter === "all"));
  renderTickets();
  toast(`Ticket ${id} created. (Preview only)`);
});

$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try { await submitAuth(); }
  catch (error) { toast(error.message || "Unable to complete this request. Please try again."); }
});


$("#view-all").addEventListener("click", () => { $("#ticket-panel").scrollIntoView({ behavior: "smooth" }); $("#crumb-current").textContent = "Tickets"; });
$("#footer-all").addEventListener("click", () => { $("#ticket-panel").scrollIntoView({ behavior: "smooth" }); $("#crumb-current").textContent = "Tickets"; });
$("#filter-tabs").addEventListener("click", (event) => {
  const button = event.target.closest("[data-filter]");
  if (!button) return;
  currentFilter = button.dataset.filter;
  $$(".filter-tab").forEach((tab) => tab.classList.toggle("active", tab === button));
  renderTickets();
});
$$('[data-page-link]').forEach((button) => button.addEventListener("click", () => {
  $("#crumb-current").textContent = "Help centre";
  toast("Help guides are coming soon");
}));
$$('[data-page]').forEach((button) => button.addEventListener("click", () => {
  $$("[data-page]").forEach((item) => item.classList.toggle("active", item === button));
  $("#crumb-current").textContent = button.dataset.page === "overview" ? "Overview" : button.dataset.page === "tickets" ? "Tickets" : "Help centre";
  if (button.dataset.page === "help") toast("Help guides are coming soon");
  if (button.dataset.page === "tickets") $("#ticket-panel").scrollIntoView({ behavior: "smooth" });
  if (button.dataset.page === "overview") window.scrollTo({ top: 0, behavior: "smooth" });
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
  if (!realMode) { setTicketAreaVisible(true); setRole("customer"); return; }
  tickets.splice(0, tickets.length);
  setTicketAreaVisible(false);
  $(".preview-badge").classList.add("hidden");
  $(".role-switch").classList.add("hidden");
  $("#sign-in-button").innerHTML = 'Sign in <span>↗</span>';
  $("#profile-name").textContent = "Guest";
  $("#profile-email").textContent = "Not signed in";
  $("#page-title").innerHTML = 'Welcome to TISAKA support <span class="wave">✳</span>';
  $("#page-subtitle").textContent = "Raise a ticket without signing in, or sign in to see your requests.";
  renderTickets();
  const token = sessionStorage.getItem("tisaka-session");
  if (token) {
    try {
      const result = await apiRequest("/auth/me"); currentUser = result.user;
      currentUser.isAdmin = currentUser.role === "admin";
      setTicketAreaVisible(true);
      $("#sign-in-button").textContent = "Sign out";
      $(".role-switch").classList.toggle("hidden", !currentUser.isAdmin);
      setRole(currentUser.isAdmin ? "agent" : "customer"); await loadTickets();
    } catch { sessionStorage.removeItem("tisaka-session"); currentUser = null; }
  }
}

initializePortal();
