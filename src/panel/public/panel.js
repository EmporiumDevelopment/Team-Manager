/* global document, window */
// Panel behaviour (inline scripts are blocked by the page's security policy).

// Forms with data-confirm ask before submitting; so do buttons with data-confirm-button.
document.addEventListener("submit", event => {
    const message = event.submitter?.dataset?.confirmButton ?? event.target.dataset?.confirm;
    if (message && !window.confirm(message)) event.preventDefault();
});

// Template upload: the file goes as the raw request body (no multipart parsing needed).
document.addEventListener("submit", async event => {
    const form = event.target;
    if (!form.matches?.("[data-upload]")) return;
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
        else window.alert(data.error || "Upload failed.");
    } catch {
        window.alert("Upload failed.");
    }
    button.disabled = false;
    button.textContent = "Upload";
});

// Copy buttons: <button data-copy="text">.
document.addEventListener("click", event => {
    const button = event.target.closest?.("[data-copy]");
    if (!button) return;
    navigator.clipboard?.writeText(button.dataset.copy).then(() => {
        const label = button.textContent;
        button.textContent = "Copied";
        setTimeout(() => { button.textContent = label; }, 1200);
    });
});

// Verification queue shortcuts: 1/2/3 tick the checks, A accepts, D jumps to the deny
// reason, J/K move to the next / previous team. Ignored while typing in a field.
if (document.querySelector("[data-verify]")) {
    document.addEventListener("keydown", event => {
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
}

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

// Penalty form: picking a rule from the rules fills in its penalty and the reason.
document.addEventListener("change", event => {
    const preset = event.target.closest?.("select[data-penalty-preset]");
    if (!preset) return;
    const form = preset.form;
    const option = preset.selectedOptions[0];
    if (option?.dataset.kind) form.querySelector("select[name=kind]").value = option.dataset.kind;
    if (preset.value) form.querySelector("input[name=reason]").value = preset.value;
});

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
const sectionLinks = document.querySelector("[data-section-links]");
if (sectionLinks && "IntersectionObserver" in window) {
    const links = new Map([...sectionLinks.querySelectorAll("a")].map(a => [a.hash.slice(1), a]));
    const visible = new Set();
    const mark = () => {
        const first = [...links.keys()].find(id => visible.has(id));
        for (const [id, a] of links) a.classList.toggle("active", id === first);
    };
    const observer = new window.IntersectionObserver(entries => {
        for (const entry of entries) entry.isIntersecting ? visible.add(entry.target.id) : visible.delete(entry.target.id);
        mark();
    }, { rootMargin: "-130px 0px -55% 0px" });
    for (const id of links.keys()) {
        const section = document.getElementById(id);
        if (section) observer.observe(section);
    }
}
