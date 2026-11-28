const gallery = document.querySelector("#gallery");
async function load() {
  gallery.textContent = "Loading captures…";
  try {
    const response = await fetch("/api/admin/captures");
    if (response.status === 401) { location.href = "/admin/login"; return; }
    if (!response.ok) throw new Error("Could not load captures");
    const items = await response.json();
    if (!items.length) { gallery.textContent = "No captures have been uploaded yet."; return; }
    gallery.replaceChildren();
    for (const item of items) {
      const card = document.createElement("article"); card.className = "capture";
      const img = document.createElement("img"); img.alt = "Saved capture";
      img.src = `/api/admin/captures/${item.id}/image`;
      const meta = document.createElement("div"); meta.className = "meta";
      meta.textContent = `#${item.id} · ${new Date(item.created_at).toLocaleString()}`;
      const del = document.createElement("button"); del.className = "danger"; del.textContent = "Delete image";
      del.addEventListener("click", async () => {
        if (!confirm("Permanently delete this server image?")) return;
        const r = await fetch(`/api/admin/captures/${item.id}`, {method:"DELETE"});
        if (r.ok) load(); else alert("Delete failed.");
      });
      card.append(img, meta, del); gallery.append(card);
    }
  } catch (e) { gallery.textContent = e.message; }
}
document.querySelector("#refresh").addEventListener("click", load);
load();