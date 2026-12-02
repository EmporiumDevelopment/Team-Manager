/* global document, window, DOMParser */
// Panel behaviour (inline scripts are blocked by the page's security policy).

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
        const response = await fetch(`${form.action}?name=${encodeURIComponent(name)}&kind=${encodeURIComponent(kind)}`, { method: "POST", body: file, headers: { "Content-Type": file.type || "application/octet-stream" } });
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
    if (event.defaultPrevented || form.method.toLowerCase() !== "post" || form.matches("[data-upload], [data-native]")) return;
    const target = new URL(form.action, window.location.href);
    if (target.origin !== window.location.origin || !target.pathname.startsWith("/g/")) return;
    event.preventDefault();
    const data = new FormData(form);
    if (event.submitter?.name) data.append(event.submitter.name, event.submitter.value);
    const buttons = [...form.querySelectorAll("button")];
    buttons.forEach(b => { b.disabled = true; });
    event.submitter?.classList.add("busy");
    try {
        const response = await fetch(target, {
            method: "POST", body: new URLSearchParams(data),
            headers: { "X-Panel-Fetch": "1", Accept: "application/json" },
        });
        const json = (response.headers.get("content-type") ?? "").includes("application/json") ? await response.json() : null;
        if (!json) {
            // Not a panel action (it answered with a page): go where it went.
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
                window.location.href = `${next.pathname}${next.search}${next.search ? "&" : "?"}ok=${encodeURIComponent(json.ok)}`;
                return;
            }
        }
        toast(json.ok);
        await refreshAfter(form);
    } catch {
        toast("Couldn't reach the panel. Check your connection and try again.", "err");
    } finally {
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
