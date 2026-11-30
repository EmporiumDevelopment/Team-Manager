/* global document, window */
// Panel behaviour (inline scripts are blocked by the page's security policy).

// Forms with data-confirm ask before submitting; so do buttons with data-confirm-button.
document.addEventListener("submit", event => {
    const message = event.submitter?.dataset?.confirmButton ?? event.target.dataset?.confirm;
    if (message && !window.confirm(message)) event.preventDefault();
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
