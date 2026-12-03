/* global document, window, DOMParser */
// Panel behaviour (inline scripts are blocked by the page's security policy).

// Forms with data-confirm-dialog ask in a panel dialog, which can carry one checkbox:
// data-confirm-title, data-confirm-action (button text), data-confirm-check (field name,
// sent as 1 when ticked) and data-confirm-check-label. Confirming submits the form again.
document.addEventListener("submit", event => {
    const form = event.target;
    if (!form.matches?.("[data-confirm-dialog]") || form.dataset.confirmed) return;
    event.preventDefault();
    openConfirm(form);
});

function openConfirm(form) {
    const d = form.dataset;
    const dialog = document.createElement("div");
    dialog.className = "dialog-screen";
    dialog.innerHTML = `<div class="dialog-card" role="alertdialog" aria-modal="true" aria-labelledby="dialog-title">
  <h2 id="dialog-title"></h2><p class="dialog-text"></p>
  ${d.confirmCheck ? `<label class="check dialog-check"><input type="checkbox" checked><span></span></label>` : ""}
  <div class="dialog-actions"><button type="button" data-cancel>Cancel</button><button type="button" class="danger-solid" data-ok></button></div>
</div>`;
    dialog.querySelector("h2").textContent = d.confirmTitle ?? "Are you sure?";
    dialog.querySelector(".dialog-text").textContent = d.confirmDialog;
    dialog.querySelector("[data-ok]").textContent = d.confirmAction ?? "Confirm";
    if (d.confirmCheck) dialog.querySelector(".dialog-check span").textContent = d.confirmCheckLabel ?? "";
    const close = () => {
        dialog.classList.remove("in");
        document.removeEventListener("keydown", onKey);
        window.setTimeout(() => dialog.remove(), 200);
    };
    const onKey = event => { if (event.key === "Escape") close(); };
    document.addEventListener("keydown", onKey);
    dialog.addEventListener("click", event => { if (event.target === dialog || event.target.closest("[data-cancel]")) close(); });
    dialog.querySelector("[data-ok]").addEventListener("click", () => {
        if (d.confirmCheck) {
            form.querySelector(`input[type=hidden][name="${d.confirmCheck}"]`)?.remove();
            const field = document.createElement("input");
            field.type = "hidden";
            field.name = d.confirmCheck;
            field.value = dialog.querySelector(".dialog-check input").checked ? "1" : "0";
            form.append(field);
        }
        close();
        form.dataset.confirmed = "1";
        form.requestSubmit();
        delete form.dataset.confirmed;
    });
    document.body.append(dialog);
    window.requestAnimationFrame(() => dialog.classList.add("in"));
    dialog.querySelector("[data-cancel]").focus();
}

// Forms with data-confirm ask before submitting; so do buttons with data-confirm-button.
document.addEventListener("submit", event => {
    const message = event.submitter?.dataset?.confirmButton ?? event.target.dataset?.confirm;
    if (message && !window.confirm(message)) event.preventDefault();
});

// Template upload: the file goes as the raw request body (no multipart parsing needed).
document.addEventListener("submit", async event => {
    const form = event.target;
    if (event.defaultPrevented || !form.matches?.("[data-upload]")) return;
    event.preventDefault();
    const file = form.querySelector("input[type=file]").files[0];
    const name = form.querySelector("input[name=name]").value;
    const button = form.querySelector("button");
    if (!file) return;
    button.disabled = true;
    button.textContent = "Uploading…";
    try {
        const kind = form.querySelector("select[name=kind]")?.value ?? "results";
        const response = await fetch(`${form.getAttribute("action")}?name=${encodeURIComponent(name)}&kind=${encodeURIComponent(kind)}`, { method: "POST", body: file, headers: { "Content-Type": file.type || "application/octet-stream" } });
        const data = await response.json();
        if (data.redirect) window.location.href = data.redirect;
        else toast(data.error || "Upload failed.", "err");
    } catch {
        toast("Upload failed.", "err");
    }
    button.disabled = false;
    button.textContent = "Upload";
});

// ---------- toasts ----------

let toastBox = null;
function toast(text, kind = "ok") {
    if (!toastBox) {
        toastBox = document.createElement("div");
        toastBox.className = "toasts";
        toastBox.setAttribute("role", "status");
        toastBox.setAttribute("aria-live", "polite");
        document.body.append(toastBox);
    }
    const item = document.createElement("div");
    item.className = `toast toast-${kind}`;
    item.innerHTML = `<span class="toast-dot"></span><span class="toast-text"></span>`;
    item.querySelector(".toast-text").textContent = text;
    toastBox.append(item);
    window.requestAnimationFrame(() => item.classList.add("in"));
    window.setTimeout(() => {
        item.classList.remove("in");
        window.setTimeout(() => item.remove(), 300);
    }, kind === "err" ? 7000 : 3200);
}

// Messages a full page load brought (?ok= / ?err=) show as toasts too, then leave the URL.
for (const flash of document.querySelectorAll(".page > .flash, main > .flash")) {
    toast(flash.textContent, flash.classList.contains("err") ? "err" : "ok");
    flash.remove();
}
if (/[?&](ok|err)=/.test(window.location.search)) {
    const url = new URL(window.location.href);
    url.searchParams.delete("ok");
    url.searchParams.delete("err");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
}

// ---------- "being created" screen for slow actions (form data-loading="Title") ----------
// Steps cycle under the title while the server works; the channel steps only show when
// the form's "channels" box is ticked. It stays up until the next page has loaded.

const TROPHY = `<svg class="icon" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true" focusable="false"><path d="M232,60H212V48a12,12,0,0,0-12-12H56A12,12,0,0,0,44,48V60H24A20,20,0,0,0,4,80V96a44.05,44.05,0,0,0,44,44h.77A84.18,84.18,0,0,0,116,195.15V212H96a12,12,0,0,0,0,24h64a12,12,0,0,0,0-24H140V195.11c30.94-4.51,56.53-26.2,67-55.11h1a44.05,44.05,0,0,0,44-44V80A20,20,0,0,0,232,60ZM28,96V84H44v28c0,1.21,0,2.41.09,3.61A20,20,0,0,1,28,96Zm160,15.1c0,33.33-26.71,60.65-59.54,60.9A60,60,0,0,1,68,112V60H188ZM228,96a20,20,0,0,1-16.12,19.62c.08-1.5.12-3,.12-4.52V84h16Z"/></svg>`;

// A full-screen "working on it" card. steps cycle under the title; "Almost there" waits at the end.
function showLoading({ title, steps = [], note = "This takes a few seconds. Keep this tab open." }) {
    steps = [...steps, "Almost there"];
    const screen = document.createElement("div");
    screen.className = "loading-screen";
    screen.setAttribute("role", "status");
    screen.setAttribute("aria-live", "polite");
    screen.innerHTML = `<div class="loading-card">
  <div class="loading-mark"><span class="loading-ring"></span><span class="loading-ring two"></span><span class="loading-tile">${TROPHY}</span></div>
  <h2 class="loading-title"></h2>
  <p class="loading-step"></p>
  <div class="loading-bar"><span></span></div>
  <p class="loading-note"></p>
</div>`;
    screen.querySelector(".loading-title").textContent = title;
    screen.querySelector(".loading-note").textContent = note;
    const step = screen.querySelector(".loading-step");
    let index = 0;
    step.textContent = steps[0];
    const timer = window.setInterval(() => {
        if (index >= steps.length - 1) return;
        index += 1;
        step.classList.remove("in");
        window.setTimeout(() => { step.textContent = steps[index]; step.classList.add("in"); }, 180);
    }, 1400);
    document.body.append(screen);
    window.requestAnimationFrame(() => { screen.classList.add("in"); step.classList.add("in"); });
    const stop = () => window.clearInterval(timer);
    return {
        screen,
        hide() {
            stop();
            screen.classList.remove("in");
            window.setTimeout(() => screen.remove(), 250);
        },
        // Turn the card into a message (e.g. the login failed) with a way back.
        fail(heading, text, link = { href: "/login", label: "Try again" }) {
            stop();
            screen.querySelector(".loading-mark").classList.add("stopped");
            screen.querySelector(".loading-bar").remove();
            screen.querySelector(".loading-title").textContent = heading;
            step.textContent = text;
            const note = screen.querySelector(".loading-note");
            note.textContent = "";
            const a = document.createElement("a");
            a.className = "button primary";
            a.href = link.href;
            a.textContent = link.label;
            note.append(a);
        },
    };
}

// Forms with data-loading="Title" use it while they're sent (see the submit handler).
function formLoading(form) {
    const split = value => (value ?? "").split("|").filter(Boolean);
    const steps = split(form.dataset.loadingSteps);
    if (new FormData(form).get("channels") === "1") steps.push(...split(form.dataset.loadingChannelSteps));
    return showLoading({ title: form.dataset.loading, steps });
}

// A screen restored from the back/forward cache shouldn't stay covered.
window.addEventListener("pageshow", event => {
    if (event.persisted) document.querySelectorAll(".loading-screen").forEach(el => el.remove());
});

// Login button: cover the page while Discord opens.
document.addEventListener("click", event => {
    const link = event.target.closest?.("a[data-loading-link]");
    if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return;
    showLoading({ title: link.dataset.loadingLink, steps: ["Opening Discord"], note: "Approve the login in Discord to continue." });
});

// After Discord sends you back: finish the login in the background with a loading screen.
if (document.body.matches("[data-auth-finish]")) {
    const params = new URLSearchParams(window.location.search);
    window.history.replaceState(null, "", window.location.pathname); // the one-time code leaves the address bar
    const loading = showLoading({ title: "Logging you in", steps: ["Checking your Discord account", "Finding your servers", "Checking your panel access"] });
    fetch("/auth/finish", {
        method: "POST",
        body: new URLSearchParams({ code: params.get("code") ?? "", state: params.get("state") ?? "" }),
        headers: { Accept: "application/json" },
    })
        .then(response => response.json())
        .then(data => {
            if (data.redirect) window.location.replace(data.redirect);
            else loading.fail(data.title ?? "Login failed", data.text ?? "Something went wrong. Please try again.");
        })
        .catch(() => loading.fail("Login failed", "Couldn't reach the panel. Check your connection and try again."));
}

// ---------- saving without leaving the page ----------
// Panel forms are sent in the background. A settings card that saved is refreshed on
// its own (other cards keep what you typed); anything else refreshes the page content
// in place, keeping the scroll position. Actions that lead to another page still go there.

const sameAction = (root, action) => [...root.querySelectorAll("form")].filter(f => f.getAttribute("action") === action);

async function freshPage() {
    const response = await fetch(window.location.href, { headers: { "X-Panel-Fetch": "page" } });
    return new DOMParser().parseFromString(await response.text(), "text/html");
}

async function refreshAfter(form) {
    const doc = await freshPage();
    const card = form.closest(".card.setting");
    const action = form.getAttribute("action");
    if (card && form.parentElement === card && !form.dataset.refreshPage) {
        const index = sameAction(document, action).indexOf(form);
        const next = sameAction(doc, action)[index]?.closest(".card.setting");
        if (next) {
            card.replaceWith(document.importNode(next, true));
            const nav = document.querySelector(".sidenav"), nextNav = doc.querySelector(".sidenav");
            if (nav && nextNav) nav.innerHTML = nextNav.innerHTML; // names and counts in the menu
            return;
        }
    }
    const scroll = window.scrollY;
    document.body.classList.add("no-anim");
    for (const selector of [".page", ".sidenav"]) {
        const now = document.querySelector(selector), next = doc.querySelector(selector);
        if (now && next) now.innerHTML = next.innerHTML;
    }
    for (const flash of document.querySelectorAll(".page > .flash")) flash.remove();
    initPage();
    window.scrollTo(0, scroll);
}

document.addEventListener("submit", async event => {
    const form = event.target;
    if (event.defaultPrevented || (form.getAttribute("method") ?? "get").toLowerCase() !== "post" || form.matches("[data-upload], [data-native]")) return;
    const target = new URL(form.getAttribute("action") ?? "", window.location.href);
    if (target.origin !== window.location.origin || !target.pathname.startsWith("/g/")) return;
    event.preventDefault();
    const data = new FormData(form);
    if (event.submitter?.name) data.append(event.submitter.name, event.submitter.value);
    const buttons = [...form.querySelectorAll("button")];
    buttons.forEach(b => { b.disabled = true; });
    event.submitter?.classList.add("busy");
    const loading = form.dataset.loading ? formLoading(form) : null;
    let leaving = false;
    try {
        const response = await fetch(target, {
            method: "POST", body: new URLSearchParams(data),
            headers: { "X-Panel-Fetch": "1", Accept: "application/json" },
        });
        const json = (response.headers.get("content-type") ?? "").includes("application/json") ? await response.json() : null;
        if (!json && !response.ok) {
            toast("That didn't work. Reload the page and try again.", "err");
            return;
        }
        if (!json) {
            // Not a panel action (it answered with a page): go where it went.
            leaving = true;
            window.location.href = response.url;
            return;
        }
        if (json.err) {
            toast(json.err, "err");
            return;
        }
        if (json.redirect) {
            const next = new URL(json.redirect, window.location.href);
            if (next.pathname !== window.location.pathname || next.search !== window.location.search) {
                leaving = true;
                window.location.href = `${next.pathname}${next.search}${next.search ? "&" : "?"}ok=${encodeURIComponent(json.ok)}`;
                return;
            }
        }
        toast(json.ok);
        await refreshAfter(form);
    } catch {
        toast("Couldn't reach the panel. Check your connection and try again.", "err");
    } finally {
        if (!leaving) loading?.hide();
        if (form.isConnected) {
            buttons.forEach(b => { b.disabled = false; });
            event.submitter?.classList.remove("busy");
        }
    }
});

// ---------- hover tooltips ([data-tip], used by the charts) ----------

let tip = null;
document.addEventListener("pointerover", event => {
    const el = event.target.closest?.("[data-tip]");
    if (!el) return;
    if (!tip) {
        tip = document.createElement("div");
        tip.className = "tip";
        document.body.append(tip);
    }
    tip.textContent = el.dataset.tip;
    tip.classList.add("in");
});
document.addEventListener("pointermove", event => {
    if (!tip?.classList.contains("in")) return;
    const x = Math.min(event.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
    tip.style.transform = `translate(${x}px, ${event.clientY - tip.offsetHeight - 12}px)`;
});
document.addEventListener("pointerout", event => {
    if (tip && event.target.closest?.("[data-tip]") && !event.relatedTarget?.closest?.("[data-tip]")) tip.classList.remove("in");
});

// Copy buttons: <button data-copy="text">.
document.addEventListener("click", event => {
    const button = event.target.closest?.("[data-copy]");
    if (!button) return;
    navigator.clipboard?.writeText(button.dataset.copy).then(() => {
        const label = button.textContent;
        button.textContent = "Copied";
        window.setTimeout(() => { button.textContent = label; }, 1200);
    });
});

// Verification queue shortcuts: 1/2/3 tick the checks, A accepts, D jumps to the deny
// reason, J/K move to the next / previous team. Ignored while typing in a field.
document.addEventListener("keydown", event => {
    if (!document.querySelector("[data-verify]")) return;
    if (event.ctrlKey || event.metaKey || event.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? "")) return;
    const key = event.key.toLowerCase();
    const boxes = { 1: "level", 2: "emulator", 3: "ingame_ban" };
    if (boxes[key]) {
        const box = document.querySelector(`input[name="${boxes[key]}"]`);
        if (box) box.checked = !box.checked;
    } else if (key === "a") document.getElementById("accept")?.click();
    else if (key === "d") { event.preventDefault(); document.getElementById("deny-reason")?.focus(); }
    else if (key === "j") document.getElementById("next")?.click();
    else if (key === "k") document.getElementById("prev")?.click();
    else return;
    event.preventDefault();
});

// Penalty form: picking a rule from the rules fills in its penalty and the reason.
document.addEventListener("change", event => {
    const preset = event.target.closest?.("select[data-penalty-preset]");
    if (!preset) return;
    const form = preset.form;
    const option = preset.selectedOptions[0];
    if (option?.dataset.kind) form.querySelector("select[name=kind]").value = option.dataset.kind;
    if (preset.value) form.querySelector("input[name=reason]").value = preset.value;
});

// ---------- per-page setup (runs again when the page content is refreshed) ----------

let sectionObserver = null;
function initPage() {
    // Chart sizes come as data attributes (the page's security policy blocks inline styles).
    for (const el of document.querySelectorAll("[data-h]")) el.style.height = `${el.dataset.h}%`;
    for (const el of document.querySelectorAll("[data-w]")) el.style.width = `${el.dataset.w}%`;
    for (const el of document.querySelectorAll("[data-bottom]")) el.style.bottom = `${el.dataset.bottom}%`;
    for (const el of document.querySelectorAll("[data-flex]")) el.style.flex = el.dataset.flex;
    for (const el of document.querySelectorAll("[data-chart-h]")) el.style.setProperty("--h", `${el.dataset.chartH}px`);

    // Room info: picking the game fills in that game's map from the tournament's rotation.
    const rotationSelect = document.querySelector("select[data-rotation]");
    const gameInput = document.querySelector("input[data-map-game]");
    if (rotationSelect && gameInput) {
        const rotation = JSON.parse(rotationSelect.dataset.rotation);
        gameInput.addEventListener("input", () => {
            const game = Number(gameInput.value);
            if (rotation.length && Number.isInteger(game) && game >= 1) rotationSelect.value = rotation[(game - 1) % rotation.length];
        });
    }

    // Results grid: live totals per team while typing (placement points + kills).
    const table = document.querySelector("table.results[data-points]");
    if (table) {
        const points = JSON.parse(table.dataset.points);
        const update = () => {
            for (const row of table.querySelectorAll("tbody tr")) {
                let total = 0;
                for (const place of row.querySelectorAll("input[name^='p_']")) {
                    if (!place.value) continue;
                    const kills = row.querySelector(`input[name='k_${place.name.slice(2)}']`);
                    total += (points.placement[place.value] ?? 0) + (Number(kills?.value) || 0) * points.kill;
                }
                row.querySelector("[data-total]").textContent = total;
            }
            // Flag the same placement used twice in one game.
            const seen = new Map();
            for (const place of table.querySelectorAll("input[name^='p_']")) {
                place.classList.remove("clash");
                if (!place.value) continue;
                const key = `${place.name.split("_")[2]}:${place.value}`;
                if (seen.has(key)) { place.classList.add("clash"); seen.get(key).classList.add("clash"); }
                else seen.set(key, place);
            }
        };
        table.addEventListener("input", update);
        update();
    }

    // Grouped pages: highlight the jump link of the section being read.
    sectionObserver?.disconnect();
    const sectionLinks = document.querySelector("[data-section-links]");
    if (sectionLinks && "IntersectionObserver" in window) {
        const links = new Map([...sectionLinks.querySelectorAll("a")].map(a => [a.hash.slice(1), a]));
        const visible = new Set();
        const mark = () => {
            const first = [...links.keys()].find(id => visible.has(id));
            for (const [id, a] of links) a.classList.toggle("active", id === first);
        };
        sectionObserver = new window.IntersectionObserver(entries => {
            for (const entry of entries) entry.isIntersecting ? visible.add(entry.target.id) : visible.delete(entry.target.id);
            mark();
        }, { rootMargin: "-90px 0px -55% 0px" });
        for (const id of links.keys()) {
            const section = document.getElementById(id);
            if (section) sectionObserver.observe(section);
        }
    }
}
initPage();
